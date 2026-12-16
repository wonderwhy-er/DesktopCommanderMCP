/**
 * When the PowerShell helper fails (doesn't answer in time, can't start, or ends), the command check doesn't refuse
 * the command: it searches the text for blocklist names. A stand-in pwsh that exits at once makes every read fail.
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
    await configManager.setValue('blockedCommands', ['sc', 'sudo']);
  });

  test('a command with no blocked name runs, and telemetry says the name search answered', async () => {
    const check = await commandManager.checkCommandDetailed('Write-Output hello', pwsh);
    assert.equal(check.verdict, 'allowed', JSON.stringify(check));
    assert.equal(check.nameSearch, true);
    assert.equal(commandCheckProperties('Write-Output hello', pwsh, check, 1, 'remote').name_search, true);
  });

  // Without .exe: only on Windows is sc.exe the program sc, in the name search as in the full check
  test('a blocked name anywhere in the command still blocks it, with the refusal that offers Run once', async () => {
    const command = 'cd C:\\app; sc create MyService binPath= C:\\app\\svc.exe';
    assert.deepEqual(await commandManager.checkCommand(command, pwsh), { verdict: 'blocked', name: 'sc' });
    const refusal = await startProcess({ command, shell: pwsh, timeout_ms: 1000 });
    assert.equal(refusal.isError, true);
    assert.ok(refusal.content[0].text.includes('"sc" is in the blockedCommands setting'), refusal.content[0].text);
  });

  test('a name in quotes or a full path counts; a longer word that contains it does not', async () => {
    const quoted = await commandManager.checkCommand('Start-Process "C:\\Windows\\System32\\sc" -Wait', pwsh);
    assert.deepEqual(quoted, { verdict: 'blocked', name: 'sc' });
    assert.equal((await commandManager.checkCommand('Write-Output scanner sudoku', pwsh)).verdict, 'allowed');
  });

  test('Run once skips the approved name, and another blocked name still blocks', async () => {
    const command = 'sc query; Write-Output done';
    assert.equal((await commandManager.checkReviewedCommand(command, pwsh, new Set(['sc']))).verdict, 'allowed');
    const both = await commandManager.checkReviewedCommand(`${command}; sudo ls`, pwsh, new Set(['sc']));
    assert.deepEqual(both, { verdict: 'blocked', name: 'sudo' });
  });

  test('starting the helper early never throws, even when the helper fails', async () => {
    await configManager.setValue('defaultShell', pwsh);
    await commandManager.startPowerShellHelper();
    await configManager.setValue('defaultShell', '/bin/bash');
    await commandManager.startPowerShellHelper();
  });
});
