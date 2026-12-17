import { spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import type { Socket } from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import { getShellEnvironment, resolveShellPath } from './shell.js';
import type { CommandReading, FoundCommand } from './command-reading.js';

/**
 * The command check's reader for PowerShell. No JavaScript parser reads
 * PowerShell correctly (here-strings, @{ } tables, & $var), so a helper
 * PowerShell process reads each command with PowerShell's own parser. It
 * starts at the first PowerShell check, so nothing runs for users who never
 * run PowerShell commands, and it is kept running: a check then takes a few
 * milliseconds instead of PowerShell's start (about a second for Windows
 * PowerShell). It is not a terminal session, so list_sessions never shows it.
 * It starts as the PowerShell a command runs in starts: with the user's
 * profile (start_process starts it without -NoProfile), without
 * -NonInteractive, with -Login for PowerShell 7, and with the commands'
 * environment. So a profile sets the same aliases for both. Only its working
 * folder is its own (see start()).
 */

/** How long a check waits for a running helper's answer. A helper that doesn't answer is stopped, and the check fails. */
export const HELPER_TIMEOUT_MS = 5000;

/**
 * How long the first check waits after a helper starts, PowerShell's start
 * and the user's profile included: about a second for Windows PowerShell,
 * longer on a busy machine or with a slow profile. Then that check fails, and
 * the helper keeps starting (see HELPER_LATE_START_MS).
 */
export const HELPER_START_TIMEOUT_MS = 15000;

/**
 * How long a helper that missed HELPER_START_TIMEOUT_MS may keep starting,
 * counted from its start. Checks meanwhile fail at once, rather than each wait
 * for a new PowerShell that is also too slow; one that still hasn't answered
 * is stopped.
 */
export const HELPER_LATE_START_MS = 60000;

/** A helper's time limits; tests give shorter ones */
export interface HelperLimits {
  startMs: number;
  answerMs: number;
  lateStartMs: number;
}

const HELPER_LIMITS: HelperLimits = {
  startMs: HELPER_START_TIMEOUT_MS, answerMs: HELPER_TIMEOUT_MS, lateStartMs: HELPER_LATE_START_MS
};

/** The folder Desktop Commander is installed in, where its own node:local process runs too */
const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * The helper, run with -EncodedCommand. It reads one JSON request per line
 * ({ id, token, command }) and writes one JSON answer per line. It only
 * parses the command and looks names up with Get-Command; it never runs the
 * command.
 * Module autoloading is off so that looking up a name never imports a module.
 * Each CommandAst is a command, also inside script blocks and functions. Its
 * name is what it means in this PowerShell: an alias gives its target, a
 * program or script its file name as found (net.exe). A name Get-Command
 * doesn't know stays as written. A name from a variable or expression
 * (& $tool) is known only at run time. Each word's text is its value, or
 * where that is known only at run time the word as written, a "..." string
 * without its quotes.
 * For a command that means Start-Process, filePaths are the programs it may
 * start: the word its FilePath parameter takes as this PowerShell binds the
 * command (with the Management module, imported the first time), and a
 * splatted @params, which may hold FilePath. The binder can't see into
 * @params and doesn't know -- (the end of the parameters), so the command is
 * also bound with those words left out.
 * The functions are the definitions among the script's own statements, with
 * the offset where each ends. There are none when the text has a { } script
 * block written as a value, which may run where the functions don't exist
 * (Start-Job runs it in another process), or something that may remove a
 * function or hide it behind an alias, which comes before a function: a
 * $function: or $alias: variable ($function:net = $null), Set-Alias, New-Alias
 * or Import-Alias, a word naming the function or alias drive or provider
 * (Remove-Item function:net, New-Item alias:net, New-PSDrive -PSProvider
 * Function), or an item or content cmdlet whose path is known only at run
 * time or comes from the pipeline ('function:net' | Remove-Item; Set-Content
 * gives a function a new body). Nor when it runs code the helper doesn't
 * read: Invoke-Expression, Import-Module, Add-Type, a script file, a name
 * known only at run time, a method call ([scriptblock]::Create(...).Invoke())
 * or ForEach-Object calling one. Nor is a function the session has an alias
 * of, such as one the user's profile sets.
 * Offsets are .NET string indexes, the same as JavaScript's.
 * The profile runs first, and may print anything and define functions and
 * aliases with any name. So the helper writes an empty line before its first
 * answer (text the profile printed without a newline ends there), puts the
 * request's token in each answer (the reader takes no other line for one),
 * calls each cmdlet by its module's name, which no function or alias
 * replaces, and keeps its own functions in variables ($getMeaning), which no
 * alias replaces either.
 */
const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Microsoft.PowerShell.Core\\Import-Module Microsoft.PowerShell.Utility
$PSModuleAutoLoadingPreference = 'None'
$utf8 = Microsoft.PowerShell.Utility\\New-Object System.Text.UTF8Encoding $false
$reader = Microsoft.PowerShell.Utility\\New-Object System.IO.StreamReader ([Console]::OpenStandardInput()), $utf8
$writer = Microsoft.PowerShell.Utility\\New-Object System.IO.StreamWriter ([Console]::OpenStandardOutput()), $utf8
$writer.AutoFlush = $true
$writer.WriteLine()
# The helper's own functions are script blocks in variables: an alias with a function's name, such as one the profile sets, comes before the function
$getMeaning = {
  param([string]$name)
  $found = @(Microsoft.PowerShell.Core\\Get-Command -Name ([Management.Automation.WildcardPattern]::Escape($name)) -ErrorAction SilentlyContinue)
  if ($found.Count -eq 0) { return $name }
  if ($found[0].CommandType -eq 'Alias') { return $found[0].Definition }
  return $found[0].Name
}
$getWordValue = {
  param($element)
  if ($element -is [Management.Automation.Language.StringConstantExpressionAst]) { return $element.Value }
  if ($element -is [Management.Automation.Language.CommandParameterAst]) { return $element.Extent.Text }
  if ($element -is [Management.Automation.Language.ConstantExpressionAst]) { return $element.Extent.Text }
  return $null
}
# The word's value, else as written; a "..." string's value keeps its variables as written ("net user $name")
$getWordText = {
  param($element)
  $value = & $getWordValue $element
  if ($null -ne $value) { return $value }
  if ($element -is [Management.Automation.Language.ExpandableStringExpressionAst]) { return $element.Value }
  return $element.Extent.Text
}
$managementImported = $false
$getFilePaths = {
  param($command)
  if (-not $script:managementImported) {
    Microsoft.PowerShell.Core\\Import-Module Microsoft.PowerShell.Management
    $script:managementImported = $true
  }
  $programs = @()
  $text = $command.Extent.Text
  foreach ($element in $command.CommandElements) {
    $splatted = $element -is [Management.Automation.Language.VariableExpressionAst] -and $element.Splatted
    if ($splatted) { $programs += @{ word = $null; written = $element.Extent.Text } }
    if ($splatted -or $element.Extent.Text -eq '--') {
      $at = $element.Extent.StartOffset - $command.Extent.StartOffset
      $text = $text.Remove($at, $element.Extent.Text.Length).Insert($at, ' ' * $element.Extent.Text.Length)
    }
  }
  $bindings = @($command)
  if ($text -ne $command.Extent.Text) {
    $bindings += [Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$null).Find({ $args[0] -is [Management.Automation.Language.CommandAst] }, $true)
  }
  foreach ($binding in $bindings) {
    # A command PowerShell can't bind is one it refuses to run
    try { $filePath = [Management.Automation.Language.StaticParameterBinder]::BindCommand($binding, $true).BoundParameters['FilePath'] } catch { continue }
    if ($null -eq $filePath -or ($filePath.Value -is [Management.Automation.Language.VariableExpressionAst] -and $filePath.Value.Splatted)) { continue }
    $asWritten = $filePath.Value.Extent.Text
    if (-not ($programs | Microsoft.PowerShell.Core\\Where-Object { $_.written -eq $asWritten })) { $programs += @{ word = (& $getWordValue $filePath.Value); written = $asWritten } }
  }
  return $programs
}
$testRemovesFunction = {
  param($found)
  if ($found.name -in 'Set-Alias', 'New-Alias', 'Import-Alias') { return $true }
  $pathAtRunTime = $false
  $knownPaths = 0
  for ($i = 1; $i -lt $found.words.Count; $i++) {
    $word = $found.words[$i]
    if ($null -eq $word) { $pathAtRunTime = $true }
    elseif ($word -match '\\b(function|alias)\\b') { return $true }
    elseif (-not $word.StartsWith('-')) { $knownPaths++ }
  }
  return ($found.name -like '*-Item' -or $found.name -like '*-Content') -and ($pathAtRunTime -or $knownPaths -eq 0)
}
$testRunsUnreadCode = {
  param($found)
  if ($found.nameAtRunTime -or $found.name -in 'Invoke-Expression', 'Import-Module', 'Add-Type') { return $true }
  # ForEach-Object InvokeScript 'text' calls each object's method
  if ($found.name -eq 'ForEach-Object') {
    $values = 0
    for ($i = 1; $i -lt $found.words.Count; $i++) { if (-not "$($found.words[$i])".StartsWith('-')) { $values++ } }
    if ($values -gt 1) { return $true }
  }
  # A script file: .ps1 or .psm1, or a path without an extension (. ./lib runs lib.ps1)
  $leaf = $found.name.Substring($found.name.LastIndexOfAny([char[]]'\\/') + 1)
  return $leaf -like '*.ps1' -or $leaf -like '*.psm1' -or ($leaf -ne $found.name -and $leaf -notlike '*.*')
}
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  $request = Microsoft.PowerShell.Utility\\ConvertFrom-Json $line
  $answer = @{ id = $request.id; token = $request.token }
  try {
    $tokens = $null
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseInput([string]$request.command, [ref]$tokens, [ref]$errors)
    if ($errors.Count -gt 0) {
      $answer.parseError = $errors[0].Message
    } else {
      $answer.commands = @(foreach ($command in $ast.FindAll({ $args[0] -is [Management.Automation.Language.CommandAst] }, $true)) {
        $first = $command.CommandElements[0]
        # & { ... } runs a script block, not a program: the commands inside it are found on their own
        if ($first -is [Management.Automation.Language.ScriptBlockExpressionAst]) { continue }
        $words = @(foreach ($element in $command.CommandElements) { ,(& $getWordValue $element) })
        $written = @(foreach ($element in $command.CommandElements) { $element.Extent.Text })
        $wordTexts = @(foreach ($element in $command.CommandElements) { & $getWordText $element })
        $name = $command.GetCommandName()
        if ($null -eq $name) {
          @{ name = $first.Extent.Text; words = $words; written = $written; wordTexts = $wordTexts; start = $command.Extent.StartOffset; nameAtRunTime = $true }
        } else {
          $found = @{ name = (& $getMeaning $name); words = $words; written = $written; wordTexts = $wordTexts; start = $command.Extent.StartOffset; nameAtRunTime = $false }
          if ($found.name -eq 'Start-Process') { $found.filePaths = @(& $getFilePaths $command) }
          $found
        }
      })
      $isBlockValue = { $args[0] -is [Management.Automation.Language.ScriptBlockExpressionAst] }
      $isFunctionOrAliasVariable = {
        $args[0] -is [Management.Automation.Language.VariableExpressionAst] -and
          $args[0].VariablePath.DriveName -in 'function', 'alias'
      }
      $isMethodCall = { $args[0] -is [Management.Automation.Language.InvokeMemberExpressionAst] }
      $removers = @($answer.commands | Microsoft.PowerShell.Core\\Where-Object { (& $testRemovesFunction $_) -or (& $testRunsUnreadCode $_) })
      $functionsMayGo = $removers.Count -gt 0 -or $ast.Find($isBlockValue, $true) -or $ast.Find($isFunctionOrAliasVariable, $true) -or $ast.Find($isMethodCall, $true)
      $statements = if ($ast.EndBlock -and -not $functionsMayGo) { $ast.EndBlock.Statements } else { @() }
      $answer.functions = @(foreach ($statement in $statements) {
        if ($statement -isnot [Management.Automation.Language.FunctionDefinitionAst]) { continue }
        # An alias of its name, such as one the profile sets, comes before the function
        $alias = Microsoft.PowerShell.Utility\\Get-Alias -Name ([Management.Automation.WildcardPattern]::Escape($statement.Name)) -ErrorAction SilentlyContinue
        if (-not $alias) { @{ name = $statement.Name; end = $statement.Extent.EndOffset } }
      })
    }
  } catch {
    $answer.error = $_.Exception.Message
  }
  $writer.WriteLine((Microsoft.PowerShell.Utility\\ConvertTo-Json $answer -Compress -Depth 6))
}
`;

/**
 * The helper's arguments for a PowerShell program: its script, and -Login for
 * PowerShell 7, as getShellSpawnArgs() starts it, which off Windows runs the
 * login shell's profile first. No -NonInteractive, which start_process
 * doesn't pass either: a profile that prompts reads the first request
 * instead, and that check fails.
 */
function helperArgs(program: string): string[] {
  const login = ['pwsh', 'pwsh.exe'].includes(path.basename(program).toLowerCase()) ? ['-Login'] : [];
  return [...login, '-EncodedCommand', Buffer.from(HELPER_SCRIPT, 'utf16le').toString('base64')];
}

/**
 * A command's words after --%, PowerShell's stop-parsing token. Its parser
 * gives the rest of the line as one word, as written; PowerShell passes it to
 * the program so, with %NAME% filled in at run time, and the program splits
 * it into its words: so env --% sudo ls runs sudo.
 */
function withStopParsing(command: FoundCommand): FoundCommand {
  const at = command.written.indexOf('--%');
  if (at < 1) return command;
  const split = commandLineWords(command.written[at + 1] ?? '');
  return { ...command, words: [...command.words.slice(0, at), ...split.words], written: [...command.written.slice(0, at), ...split.written] };
}

/**
 * The words a Windows program makes of its command line, as the C runtime
 * splits it: at spaces and tabs outside "…"; backslashes before a " are
 * halved, and an odd one left makes the " a character. A word with %NAME% in
 * it is known only at run time.
 */
function commandLineWords(text: string): Pick<FoundCommand, 'words' | 'written'> {
  const split: Pick<FoundCommand, 'words' | 'written'> = { words: [], written: [] };
  let i = 0;
  for (;;) {
    while (text[i] === ' ' || text[i] === '\t') i++;
    if (i >= text.length) return split;
    const start = i;
    let word = '';
    let quoted = false;
    while (i < text.length && (quoted || (text[i] !== ' ' && text[i] !== '\t'))) {
      let backslashes = 0;
      while (text[i + backslashes] === '\\') backslashes++;
      if (text[i + backslashes] === '"') {
        word += '\\'.repeat(backslashes >> 1);
        if (backslashes % 2 === 1) word += '"';
        else quoted = !quoted;
        i += backslashes + 1;
      } else {
        word += text.slice(i, i + Math.max(backslashes, 1));
        i += Math.max(backslashes, 1);
      }
    }
    const written = text.slice(start, i);
    split.words.push(/%[^%\s]+%/.test(written) ? null : word);
    split.written.push(written);
  }
}

/** How the helper failed: telemetry sends it, so a check the helper failed stays visible */
export type PowerShellHelperFailure = 'start_timeout' | 'answer_timeout' | 'ended' | 'could_not_start';

/** The helper didn't answer in time, couldn't start, or ended: the helper's failure, not the command's */
export class PowerShellHelperError extends Error {
  readonly failure: PowerShellHelperFailure;

  constructor(message: string, failure: PowerShellHelperFailure) {
    super(message);
    this.failure = failure;
  }
}

interface PendingRequest {
  resolve: (reading: CommandReading) => void;
  reject: (error: Error) => void;
}

/** One helper process for one PowerShell program, started at its first read and again after it ended */
export class PowerShellHelper {
  private child: ChildProcess | undefined;
  private output = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private timer: NodeJS.Timeout | undefined;
  /** Stops a helper that is still starting at limits.lateStartMs */
  private lateStartTimer: NodeJS.Timeout | undefined;
  /** Whether the running helper process has answered yet: until then its start counts in the time limit */
  private answered = false;
  /** The start's time limit passed without an answer: reads fail at once until the helper answers */
  private startingLate = false;
  /** Made at each start and sent with every request; an answer has it, a line the profile printed doesn't */
  private token = '';

  /** args replace the helper's arguments, and limits its time limits, for a stand-in in tests */
  constructor(private readonly program: string, private readonly args: string[] = helperArgs(program),
              private readonly limits: HelperLimits = HELPER_LIMITS) {}

  /** The running helper's process id: undefined before the first read and after the process ended */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Reads one command. It rejects when the helper doesn't answer in time, can't start, or ends first. */
  read(command: string): Promise<CommandReading> {
    // Waiting again for a PowerShell that missed its start's time limit would make every command wait
    if (this.startingLate) {
      return Promise.reject(new PowerShellHelperError('PowerShell is still starting', 'start_timeout'));
    }
    const child = this.child ?? this.start();
    const id = this.nextId++;
    return new Promise<CommandReading>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      // One time limit for every request waiting: the helper answers in order, so the oldest is due first
      this.timer ??= this.startTimeLimit();
      child.stdin?.write(JSON.stringify({ id, token: this.token, command }) + '\n');
    });
  }

  /** The time limit for the oldest waiting request: longer while the helper hasn't answered since it started */
  private startTimeLimit(): NodeJS.Timeout {
    const limitMs = this.answered ? this.limits.answerMs : this.limits.startMs;
    const message = `PowerShell did not answer in ${limitMs / 1000} seconds`;
    return setTimeout(() => this.answered ? this.fail(message, 'answer_timeout') : this.startLate(message), limitMs);
  }

  /**
   * The start's time limit passed: the waiting reads fail, and PowerShell keeps starting, so on a machine where
   * it needs longer, later checks get it ready instead of each starting and stopping a new one
   */
  private startLate(message: string): void {
    this.startingLate = true;
    this.rejectWaiting(message, 'start_timeout');
  }

  /** Ends the helper process. The next read starts a new one. */
  stop(): void {
    this.fail('the PowerShell helper was stopped', 'ended');
  }

  private start(): ChildProcess {
    // The environment the command's shell gets, so the profile and the names are as the command will see them.
    // PowerShell's module analysis cache is off, so the helper doesn't write it (with a home
    // that has no AppData folder, PowerShell would write it into the working folder).
    const env = {
      ...getShellEnvironment(),
      PSModuleAnalysisCachePath: process.platform === 'win32' ? 'NUL' : '/dev/null'
    };
    // Not in the caller's working folder: the helper keeps running, and Windows can't delete a folder a process is
    // in, though the server may leave it (a profile that looks at the folder isn't matched)
    const child = spawn(this.program, this.args, {
      cwd: mcpRoot, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
    });
    this.child = child;
    this.output = '';
    this.answered = false;
    this.startingLate = false;
    const { lateStartMs } = this.limits;
    this.lateStartTimer = setTimeout(
      () => this.fail(`PowerShell did not start in ${lateStartMs / 1000} seconds`, 'start_timeout'), lateStartMs);
    // Only a waiting read keeps Desktop Commander running
    this.lateStartTimer.unref();
    this.token = randomBytes(16).toString('hex');
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onOutput(child, chunk));
    // Its error text isn't needed: a failed read says what happened. Read so the pipe never fills.
    child.stderr?.resume();
    // Writing to a helper that just ended fails; the 'exit' event below rejects that read
    child.stdin?.on('error', () => {});
    child.on('error', (error) => this.ended(child, `PowerShell could not start: ${error.message}`, 'could_not_start'));
    child.on('exit', (code, signal) =>
      this.ended(child, `PowerShell ended before it answered (${signal ?? `exit code ${code}`})`, 'ended'));
    // The helper never keeps Desktop Commander running; a waiting read's timer does until it's answered
    child.unref();
    // The pipes are sockets: unref() keeps them from holding Desktop Commander open
    (child.stdin as Socket).unref();
    (child.stdout as Socket).unref();
    (child.stderr as Socket).unref();
    return child;
  }

  private onOutput(child: ChildProcess, chunk: string): void {
    if (child !== this.child) return;
    this.output += chunk;
    let newline: number;
    while ((newline = this.output.indexOf('\n')) >= 0) {
      const line = this.output.slice(0, newline).trim();
      this.output = this.output.slice(newline + 1);
      if (line) this.onAnswer(line);
    }
  }

  private onAnswer(line: string): void {
    let answer: any;
    try {
      answer = JSON.parse(line);
    } catch {
      // Not an answer: PowerShell can print other lines; the read's time limit still applies
      return;
    }
    // Only the helper has this start's token: the profile ran before the helper read a request
    if (answer?.token !== this.token) return;
    // Any answer, also one to a read that already failed, says the helper has started
    this.answered = true;
    this.startingLate = false;
    clearTimeout(this.lateStartTimer);
    const request = this.pending.get(answer.id);
    if (!request) return;
    this.pending.delete(answer.id);
    clearTimeout(this.timer);
    this.timer = this.pending.size > 0 ? this.startTimeLimit() : undefined;
    if (typeof answer.error === 'string') {
      request.reject(new Error(`PowerShell could not read the command: ${answer.error}`));
    } else if (typeof answer.parseError === 'string') {
      request.resolve({ commands: [], functions: [], parseError: answer.parseError });
    } else {
      request.resolve({ commands: answer.commands.map(withStopParsing), functions: answer.functions });
    }
  }

  /** The helper process ended or failed to start: every waiting read fails, and the next read starts a new one */
  private ended(child: ChildProcess, reason: string, failure: PowerShellHelperFailure): void {
    if (child === this.child) this.fail(reason, failure);
  }

  private fail(reason: string, failure: PowerShellHelperFailure): void {
    const child = this.child;
    this.child = undefined;
    this.startingLate = false;
    clearTimeout(this.lateStartTimer);
    child?.kill();
    this.rejectWaiting(reason, failure);
  }

  /** Every waiting read fails */
  private rejectWaiting(reason: string, failure: PowerShellHelperFailure): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const request of waiting) request.reject(new PowerShellHelperError(reason, failure));
  }
}

/** One helper per PowerShell program (Windows PowerShell and PowerShell 7 read some names differently) */
const helpers = new Map<string, PowerShellHelper>();

function parserIdentity(program: string): string {
  const identity = fs.realpathSync(program);
  return process.platform === 'win32' ? identity.toLowerCase() : identity;
}

// The server's launch PATH is the operator's authority for parser endpoints. Capture it
// before a request can select a shell; finding a candidate must never execute it.
const nativeParsers = (process.platform === 'win32' ? ['powershell', 'pwsh'] : ['pwsh'])
  .flatMap((name) => {
    const program = resolveShellPath(name);
    if (program === null) return [];
    // Relative PATH entries belong to the launch cwd, not the helper's mcpRoot cwd.
    try {
      return [{ name, program: path.resolve(program), identity: parserIdentity(program) }];
    }
    catch {
      // An endpoint may disappear or become unreadable after lookup. Omitting it denies approval.
      return [];
    }
  });

function launchParserForBareName(shell: string) {
  const requestedName = shell.trim();
  if (requestedName.includes('/') || requestedName.includes('\\')) return undefined;
  const name = process.platform === 'win32'
    ? requestedName.toLowerCase().replace(/\.exe$/, '')
    : requestedName;
  return nativeParsers.find((parser) => parser.name === name);
}

/**
 * Reads a command for a PowerShell shell ("powershell.exe", "pwsh" or a path),
 * only when its filesystem identity matches a launch-PATH parser. Custom
 * executables are refused before startup, rather than used to validate themselves.
 */
export function readPowerShellCommands(command: string, shell: string): Promise<CommandReading> {
  const requested = resolveShellPath(shell);
  // A bare native name can retain its launch binding when relative PATH entries
  // stop resolving after chdir. A currently resolved different program is never replaced.
  let identity = requested === null ? launchParserForBareName(shell)?.identity : undefined;
  try {
    if (requested !== null) identity = parserIdentity(requested);
  }
  catch { /* A missing or unreadable identity cannot approve a parser. */ }
  const native = nativeParsers.find((parser) => parser.identity === identity);
  if (!native) {
    throw new Error(
      `No trusted PowerShell parser matches "${shell}"; ` +
      'use a PowerShell executable from the server\'s launch PATH'
    );
  }
  // An alias keeps the launch flags its requested name uses for execution. A
  // PowerShell 7 login helper must not share state with a non-login alias.
  const args = helperArgs(shell);
  const key = `${identity}\0${args.includes('-Login')}`;
  let helper = helpers.get(key);
  if (!helper) {
    helper = new PowerShellHelper(native.program, args);
    helpers.set(key, helper);
  }
  return helper.read(command);
}

/** The process ids of the helpers running now, for tests */
export function runningPowerShellHelpers(): number[] {
  return [...helpers.values()].map((helper) => helper.pid).filter((pid): pid is number => pid !== undefined);
}

/** After one of these the next word is a program: a statement or pipeline break, the call operator &, a group */
const PROGRAM_STARTS = new Set([';', '|', '&', '(', '{', '\n', '\r']);
/** A word ends at one of these too, but the next word is the same kind as the one before. = is a word itself. */
const WORD_ENDS = /[\s)}<>]/;
/** Start-Process and its aliases: -FilePath, or the first word that isn't a parameter or its value, is a program */
const START_PROCESS = new Set(['start-process', 'start', 'saps']);
/** Start-Process's parameters that take no value, with their aliases; the rest are followed by their value */
const START_PROCESS_SWITCHES = new Set(['wait', 'nonewwindow', 'nnw', 'passthru', 'loaduserprofile', 'lup',
  'usenewenvironment', 'whatif', 'wi', 'confirm', 'cf', 'verbose', 'vb', 'debug', 'db']);
/** Shells whose -Command (-c), or /c (/k) for cmd, is followed by a command text: powershell -Command "sc query" */
const SHELLS = new Set(['powershell', 'pwsh', 'cmd']);
/** Invoke-Expression and its alias: its first word that isn't a parameter, or its -Command, is a command text */
const EXPRESSIONS = new Set(['invoke-expression', 'iex']);

/**
 * What the next word of a command is:
 * - program: a program, unless it's a value ("init") or assigned to ($out =, a hashtable's key =)
 * - call: a program even when quoted (after &, . or -FilePath)
 * - started, value: what Start-Process starts unless it's a parameter; a Start-Process parameter's value
 * - shell, text: a shell's parameter, until -Command or /c; the command text after it
 * - expression: Invoke-Expression's command text, unless it's a parameter
 * - argument
 */
type NextWord = 'program' | 'call' | 'started' | 'value' | 'shell' | 'text' | 'expression' | 'argument';

/** One word as guessPowerShellPrograms reads it: the program it names, a command text in it, the next word's kind */
interface WordReading {
  program?: string;
  text?: string;
  next: NextWord;
}

/**
 * The programs a PowerShell command runs, read without PowerShell, for when the helper fails: the first word of
 * each statement, pipeline stage, group and script block, the word after & and ., what Start-Process starts
 * (positional or -FilePath), and the same inside "$(...)", a shell's -Command or /c text and Invoke-Expression's
 * text. A $variable or a hashtable key before = is skipped ($out = sc query, @{ format = 'json' }). An argument is
 * never a program (git init, cd C:\repos\net), so a program started in other ways is missed (bash -c "sudo ls").
 * It runs while the helper fails, on the server's one thread: its time grows in step with the command's length.
 */
export function guessPowerShellPrograms(command: string, programs: string[] = []): string[] {
  const words = commandWords(command);
  let next: NextWord = 'program';
  for (let at = 0; at < words.length; at++) {
    const word = words[at];
    if (word.startsWith('"')) {
      for (const inner of subexpressions(word)) guessPowerShellPrograms(inner, programs);
    }
    const read = readWord(word, next, words[at + 1] === '=');
    if (read.program !== undefined) programs.push(read.program);
    if (read.text !== undefined) guessPowerShellPrograms(read.text, programs);
    next = read.next;
  }
  return programs;
}

/** One word of guessPowerShellPrograms, given the kind it is and whether = follows it */
function readWord(word: string, next: NextWord, beforeEquals: boolean): WordReading {
  if (PROGRAM_STARTS.has(word)) return { next: word === '&' ? 'call' : 'program' };
  if (next === 'argument' || word === '=') return { next };
  if (next === 'value') return { next: 'started' };
  if (next === 'started' && word.startsWith('-')) return readStartProcessParameter(word);
  if (next === 'shell') return { next: isCommandTextParameter(word) ? 'text' : 'shell' };
  if (next === 'expression' && word.startsWith('-')) return readExpressionParameter(word);
  const textNext = next === 'text' || next === 'expression';
  if (textNext && /^["']/.test(word)) return { text: unquoted(word), next: 'argument' };
  if (next === 'program' && (word.startsWith('$') || beforeEquals)) return { next };
  // A string where a command starts is a value, not a program: $mode = "init"
  if (next === 'program' && /^["']/.test(word)) return { next: 'argument' };
  if (word === '.') return { next: 'call' };
  const program = word.replace(/["']/g, '');
  const name = path.win32.basename(program).toLowerCase().replace(/\.exe$/, '');
  if (START_PROCESS.has(name)) return { program, next: 'started' };
  if (EXPRESSIONS.has(name)) return { program, next: 'expression' };
  return { program, next: SHELLS.has(name) ? 'shell' : 'argument' };
}

/** An Invoke-Expression parameter: -Command (-c) is followed by the text, or holds it: -Command:'net user' */
function readExpressionParameter(word: string): WordReading {
  const colon = word.indexOf(':');
  if (!isCommandTextParameter(colon === -1 ? word : word.slice(0, colon))) return { next: 'expression' };
  if (colon === -1) return { next: 'text' };
  const value = word.slice(colon + 1);
  return { text: /^["']/.test(value) ? unquoted(value) : value, next: 'argument' };
}

/** -Command, -c or a shorter -Com for PowerShell, /c or /k for cmd */
function isCommandTextParameter(word: string): boolean {
  const lower = word.toLowerCase();
  return lower === '/c' || lower === '/k' || (lower.length >= 2 && '-command'.startsWith(lower));
}

/** A quoted word's text, without its quotes */
function unquoted(word: string): string {
  return word.length > 1 && word.endsWith(word[0]) ? word.slice(1, -1) : word.slice(1);
}

/**
 * A Start-Process parameter: -FilePath (or -PSPath, -Path) names the program, then or in -FilePath:sc; a switch
 * is followed by the next parameter or the program; any other parameter by its value (-WorkingDirectory C:\x)
 */
function readStartProcessParameter(word: string): WordReading {
  const colon = word.indexOf(':');
  const name = word.slice(1, colon === -1 ? undefined : colon).toLowerCase();
  const filePath = name !== '' && ('filepath'.startsWith(name) || name === 'pspath' || name === 'path');
  if (colon !== -1) {
    return filePath ? { program: word.slice(colon + 1).replace(/["']/g, ''), next: 'argument' } : { next: 'started' };
  }
  if (filePath) return { next: 'call' };
  return { next: START_PROCESS_SWITCHES.has(name) ? 'started' : 'value' };
}

/** The text of each $(...) in a double-quoted word, brackets in it included: "state: $( (sc query) )" */
function subexpressions(word: string): string[] {
  const texts: string[] = [];
  let start = word.indexOf('$(');
  while (start !== -1) {
    let depth = 0;
    let end = start + 1;
    for (; end < word.length; end++) {
      if (word[end] === '(') depth++;
      else if (word[end] === ')' && --depth === 0) break;
    }
    texts.push(word.slice(start + 2, end));
    // On from the end, so each character is scanned once: a $( nested inside is read in this text, as $ and (
    start = word.indexOf('$(', end);
  }
  return texts;
}

/**
 * A command's words, with the PROGRAM_STARTS and each = between them. A quoted word keeps its quotes, a backtick
 * escapes the next character, and a comment is skipped.
 */
function commandWords(command: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote = '';
  const endWord = () => {
    if (word !== '') words.push(word);
    word = '';
  };
  for (let at = 0; at < command.length; at++) {
    const char = command[at];
    if (quote === '' && command.startsWith('<#', at)) {
      // A block comment, to its #>: "<# note #> net user" runs net
      endWord();
      const end = command.indexOf('#>', at + 2);
      at = end === -1 ? command.length : end + 1;
    } else if (quote === '' && (PROGRAM_STARTS.has(char) || char === '=' || WORD_ENDS.test(char))) {
      endWord();
      if (PROGRAM_STARTS.has(char) || char === '=') words.push(char);
    } else if (char === '`' && quote !== "'") {
      word += command.slice(at, at + 2);
      at++;
    } else if (char === '#' && quote === '' && word === '') {
      // A comment, to the end of the line: "# stop the service (net)" names no program
      const end = command.indexOf('\n', at);
      at = end === -1 ? command.length : end - 1;
    } else {
      if (quote === '' && (char === '"' || char === "'")) quote = char;
      else if (char === quote) quote = '';
      word += char;
    }
  }
  endWord();
  return words;
}
