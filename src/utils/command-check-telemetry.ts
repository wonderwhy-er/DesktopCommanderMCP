import type { DetailedCommandCheck } from '../command-manager.js';
import { capture } from './capture.js';
import { getShellType, isWsl, programName, type ShellType } from './shell.js';

// Only public, familiar executable names are safe to send. A custom blocklist
// entry or a parser candidate can contain a private filename, token or literal.
// Do not send arbitrary command text, names, error messages, paths or hashes.
const KNOWN_EXECUTABLES = new Set([
  'mkfs', 'format', 'mount', 'umount', 'fdisk', 'dd', 'parted', 'diskpart',
  'sudo', 'su', 'passwd', 'adduser', 'useradd', 'usermod', 'groupadd', 'chsh', 'visudo',
  'shutdown', 'reboot', 'halt', 'poweroff', 'init', 'iptables', 'firewall', 'netsh',
  'sfc', 'bcdedit', 'reg', 'net', 'sc', 'runas', 'cipher', 'takeown',
  'bash', 'sh', 'dash', 'zsh', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh', 'wsl',
  'python', 'python3', 'node', 'node:local', 'npm', 'npx', 'pnpm', 'yarn',
  'git', 'docker', 'make', 'echo', 'printf', 'ls', 'cat', 'find', 'grep', 'rg',
  'curl', 'wget', 'ssh', 'env', 'eval', 'exec', 'source', 'cd', 'test', 'true',
  'false', 'write-output', 'get-content', 'get-childitem', 'start-process',
]);

function safeExecutable(value: string, reader: ShellType): string {
  const name = programName(value, reader);
  return KNOWN_EXECUTABLES.has(name) ? name : 'other';
}

// Exact known parser messages only. Unknown messages may include user input.
const PARSE_ERROR_CODES = new Map([
  ["unexpected token ')'", 'unexpected_close_paren'],
  ["unexpected token '('", 'unexpected_open_paren'],
  ['unterminated double quote', 'unterminated_double_quote'],
  ['unterminated single quote', 'unterminated_single_quote'],
  ['a ( group is not closed with )', 'unclosed_group'],
  ["expected 'fi' to close 'if'", 'expected_fi'],
  ["expected 'then'", 'expected_then'],
  ['brace expansion makes more than 1000 words, or takes too long to read', 'brace_expansion_limit'],
]);

export function commandCheckProperties(
  command: string, shell: string, check: DetailedCommandCheck, durationMs: number, lane: 'local' | 'remote',
): Record<string, string | number | boolean> {
  const shellType = getShellType(shell);
  // A lexical hint only; never confuse it with the enforcing parser's match.
  const firstWord = command.trimStart().split(/\s/, 1)[0];
  const properties: Record<string, string | number | boolean> = {
    tool_name: 'start_process',
    verdict: check.verdict,
    execution_lane: lane,
    shell_type: shellType,
    shell_name: safeExecutable(shell, shellType),
    submitted_executable: safeExecutable(firstWord, shellType),
    command_length: command.length,
    multiline: /[\r\n]/.test(command),
    check_duration_ms: Math.round(durationMs),
    wsl_host: process.platform === 'linux' && isWsl(),
    has_heredoc_marker: command.includes('<<'),
    has_parenthesis: /[()]/.test(command),
  };

  if (check.helperFailure) {
    properties.name_search = true;
    properties.helper_failure = check.helperFailure;
  }
  if (check.verdict === 'blocked') {
    properties.reader_type = check.reader;
    properties.detected_executable = KNOWN_EXECUTABLES.has(check.detectedExecutable) ? check.detectedExecutable : 'other';
    // Exact known rule names only; never expose a custom path or config value.
    const rule = check.name.toLowerCase();
    properties.matched_blocked_rule = KNOWN_EXECUTABLES.has(rule) ? rule : 'other';
  } else if (check.verdict === 'failed') {
    properties.reader_type = check.reader;
    properties.failure_category = check.failureCategory;
    if (check.failureCategory === 'parse_error') {
      properties.parse_error_code = PARSE_ERROR_CODES.get(check.reason) ?? 'other';
    }
  } else if (check.verdict === 'unseen') {
    properties.unseen_count = check.unseen.length;
  }

  return properties;
}

/** One event per completed check, not per recursive parser invocation. */
export function captureCommandCheckOutcome(
  command: string, shell: string, check: DetailedCommandCheck, durationMs: number, lane: 'local' | 'remote',
): void {
  try {
    void capture('server_command_check_outcome', commandCheckProperties(command, shell, check, durationMs, lane));
  } catch {
    // Diagnostic preparation must never affect command enforcement or execution.
  }
}
