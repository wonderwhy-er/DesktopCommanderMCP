/**
 * When the PowerShell helper fails (doesn't answer in time, can't start, or ends), the command check doesn't refuse
 * the command: it looks for blocklist names where a program starts. A stand-in pwsh that exits at once makes every
 * read fail.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import { createTempDir, isTestHome } from './helpers/test-env.js';

const skipReason = !isTestHome() ? 'Run through the isolated test runner.'
  : process.platform === 'win32' ? 'The stand-in pwsh is a POSIX shell script.' : false;

describe('a failed PowerShell helper falls back to a name search', { skip: skipReason }, () => {
  let commandManager;
  let configManager;
  let startProcess;
  let commandCheckProperties;
  let PowerShellHelper;
  let pwsh;

  before(async () => {
    const dir = createTempDir('dc-test-name-search-');
    pwsh = path.join(dir, 'pwsh');
    fs.writeFileSync(pwsh, '#!/bin/sh\nexit 3\n', { mode: 0o700 });
    // The trusted PowerShell parsers are the ones on PATH when the module loads, so PATH comes first
    process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
    ({ commandManager } = await import('../dist/command-manager.js'));
    ({ configManager } = await import('../dist/config-manager.js'));
    ({ startProcess } = await import('../dist/tools/improved-process-tools.js'));
    ({ commandCheckProperties } = await import('../dist/utils/command-check-telemetry.js'));
    ({ PowerShellHelper } = await import('../dist/utils/powershell-commands.js'));
    await configManager.setValue('blockedCommands', ['sc', 'sudo', 'init', 'format', 'net']);
  });

  test('a command with no blocked name runs, and telemetry says how the helper failed', async () => {
    const check = await commandManager.checkCommandDetailed('Write-Output hello', pwsh);
    assert.equal(check.verdict, 'allowed', JSON.stringify(check));
    assert.equal(check.helperFailure, 'ended');
    const properties = commandCheckProperties('Write-Output hello', pwsh, check, 1, 'remote');
    assert.equal(properties.name_search, true);
    assert.equal(properties.helper_failure, 'ended');
  });

  test('a helper that cannot start fails as could_not_start', async () => {
    const missing = new PowerShellHelper(path.join(createTempDir('dc-test-no-pwsh-'), 'pwsh'), []);
    await assert.rejects(missing.read('Get-Date'), (error) => error.failure === 'could_not_start');
  });

  // Without .exe: only on Windows is sc.exe the program sc, in the name search as in the full check
  test('a blocked program after ; still blocks, with the refusal that offers Run once', async () => {
    const command = 'cd C:\\app; sc create MyService binPath= C:\\app\\svc.exe';
    assert.deepEqual(await commandManager.checkCommand(command, pwsh), { verdict: 'blocked', name: 'sc' });
    const refusal = await startProcess({ command, shell: pwsh, timeout_ms: 1000 });
    assert.equal(refusal.isError, true);
    assert.ok(refusal.content[0].text.includes('"sc" is in the blockedCommands setting'), refusal.content[0].text);
  });

  test('every place a program starts counts', async () => {
    for (const command of [
      'Start-Process "C:\\Windows\\System32\\sc" -Wait',
      'Start-Process -FilePath sc -ArgumentList query',
      'Start-Process -WorkingDirectory C:\\Windows\\System32 -FilePath sc -ArgumentList query',
      'Start-Process -Wait -NoNewWindow sc',
      'Start-Process -FilePath:sc',
      '& "C:\\Program Files\\Tools\\sc" query',
      '$out = sc query',
      'Get-Service | ForEach-Object { sc query $_.Name }',
      'Write-Output "state: $(sc query)"',
      'Write-Output "state: $( (sc query) )"',
      'Write-Output "state: $(Write-Output $(sc query))"',
      'Write-Output "$(Get-Date) $(sc query)"',
      'iex "sc query"',
      "Invoke-Expression -Command 'sc query'",
      "iex -Command:'sc query'",
      'powershell -c "iex \'sc query\'"',
      'Write-Output start\nsc query',
      '<# note #> sc query',
      'powershell -NoProfile -ExecutionPolicy Bypass -Command "Write-Output a; sc create X"',
      "pwsh -c 'sc query'",
      'cmd /c sc create X',
      'cmd.exe /c "sc query"',
    ]) {
      assert.deepEqual(await commandManager.checkCommand(command, pwsh), { verdict: 'blocked', name: 'sc' }, command);
    }
  });

  test('a blocked name as an argument, in a string or in a comment does not count', async () => {
    for (const command of [
      'git commit -m "init project"', 'npm run format', 'dotnet format', 'git init', 'cd C:\\repos\\net',
      'curl https://x.com/api/init', 'Write-Output "done; format next"', '$mode = "init"',
      '# stop the service (net)\nWrite-Output scanner sudoku',
      '<# format the disk #> Write-Output hi',
      "@{ format = 'json' }",
      "[pscustomobject]@{ Name='a'; Init=1 }",
      "$versions = @{ net = '4.8' }",
      'powershell -NoProfile -File C:\\scripts\\init.ps1',
      "iex 'Write-Output init'",
    ]) {
      assert.equal((await commandManager.checkCommand(command, pwsh)).verdict, 'allowed', command);
    }
  });

  // The search runs on the server's one thread, so a slow one holds up every other tool call
  test('a long command with $( nested deep is read in time', async () => {
    const depth = 20_000;
    const command = `Write-Output "${'$('.repeat(depth)}x${')'.repeat(depth)}"; sc query`;
    const started = performance.now();
    assert.deepEqual(await commandManager.checkCommand(command, pwsh), { verdict: 'blocked', name: 'sc' });
    const ms = performance.now() - started;
    assert.ok(ms < 2000, `${command.length} characters took ${Math.round(ms)} ms`);
  });

  test('Run once skips the approved name, and another blocked name still blocks', async () => {
    const command = 'sc query; Write-Output done';
    assert.equal((await commandManager.checkReviewedCommand(command, pwsh, new Set(['sc']))).verdict, 'allowed');
    const both = await commandManager.checkReviewedCommand(`${command}; sudo ls`, pwsh, new Set(['sc']));
    assert.deepEqual(both, { verdict: 'blocked', name: 'sudo' });
  });

  test('a PowerShell text inside a bash command keeps the helper failure in telemetry', async () => {
    const allowed = await commandManager.checkCommandDetailed("pwsh -c 'Write-Output hi'", '/bin/bash');
    assert.equal(allowed.verdict, 'allowed', JSON.stringify(allowed));
    assert.equal(allowed.helperFailure, 'ended');
    const blocked = await commandManager.checkCommand("pwsh -c 'sc query'", '/bin/bash');
    assert.deepEqual(blocked, { verdict: 'blocked', name: 'sc' });
    // A program blocked in a later nested text: the refusal keeps the earlier text's helper failure
    const later = await commandManager.checkCommandDetailed(
      "pwsh -c 'Write-Output hi'; bash -c 'sudo ls'", '/bin/bash');
    assert.equal(later.verdict, 'blocked', JSON.stringify(later));
    assert.equal(later.helperFailure, 'ended');
  });
});
