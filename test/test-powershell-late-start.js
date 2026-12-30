/**
 * A PowerShell helper that misses its start's time limit keeps starting: the waiting check fails, and the next
 * check waits for the same process and gets its answer. One that still hasn't answered at the late-start limit is
 * stopped, also with no check waiting, and before the process that started it ends. Stand-in helpers with short
 * limits keep this fast.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { after, before, describe, test } from 'node:test';
import { isRunning } from './helpers/process-tree.js';
import { waitUntil } from './helpers/wait.js';

const LIMITS = { startMs: 1500, answerMs: 2000, lateStartMs: 4000 };
const START_TIMEOUT = { message: 'PowerShell did not answer in 1.5 seconds' };

/** A stand-in helper that starts reading requests only after `delayMs`, then answers each with an empty reading */
function startsAfter(delayMs) {
  return `
let input = '';
setTimeout(() => process.stdin.on('data', (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\\n')) >= 0) {
    const { id, token } = JSON.parse(input.slice(0, newline));
    input = input.slice(newline + 1);
    process.stdout.write(JSON.stringify({ id, token, commands: [], functions: [] }) + '\\n');
  }
}), ${delayMs});
setInterval(() => {}, 1 << 30);`;
}

describe('a PowerShell helper that starts late', () => {
  let PowerShellHelper;
  const helpers = [];

  before(async () => {
    ({ PowerShellHelper } = await import('../dist/utils/powershell-commands.js'));
  });

  after(() => {
    for (const helper of helpers) helper.stop();
  });

  function helper(script) {
    const made = new PowerShellHelper(process.execPath, ['-e', script], LIMITS);
    helpers.push(made);
    return made;
  }

  // It starts answering at 1.8 s: after the first check's limit (1.5 s), well before the second's (3 s)
  test("fails the waiting check, then the next check gets the same process's answer", async () => {
    const slow = helper(startsAfter(1800));
    await assert.rejects(slow.read('Get-Date'), START_TIMEOUT);
    const pid = slow.pid;
    assert.notEqual(pid, undefined, 'it keeps starting');
    assert.deepEqual(await slow.read('Get-Date'), { commands: [], functions: [] });
    assert.equal(slow.pid, pid, 'the process that started late answers, not a new one');
  });

  test('one still not answering at the late-start limit is stopped with no check waiting', async () => {
    const never = helper('setInterval(() => {}, 1 << 30)');
    await assert.rejects(never.read('Get-Date'), START_TIMEOUT);
    const pid = never.pid;
    assert.notEqual(pid, undefined, 'kept after the check failed at 1.5 s');
    assert.ok(isRunning(pid));
    await waitUntil(() => never.pid === undefined, LIMITS.lateStartMs + 2000, 'the helper is stopped at 4 s');
    await waitUntil(() => !isRunning(pid), 5000, 'its process ended');
    await assert.rejects(never.read('Get-Date'), START_TIMEOUT);
    assert.ok(never.pid !== undefined && never.pid !== pid, 'the next check started a new helper');
  });

  // A stuck helper never reads its input, so it can't see Desktop Commander end; Desktop Commander has no exit
  // handler and ends when nothing holds it. Left running, the helper would keep the install folder in use.
  test('a stuck helper does not outlive the process that started it', async () => {
    const moduleUrl = new URL('../dist/utils/powershell-commands.js', import.meta.url).href;
    const script = `
      const { PowerShellHelper } = await import(${JSON.stringify(moduleUrl)});
      const stuck = ['-e', 'setInterval(() => {}, 1 << 30)'];
      const helper = new PowerShellHelper(process.execPath, stuck, ${JSON.stringify(LIMITS)});
      await helper.read('Get-Date').catch(() => {});
      console.log(helper.pid);`;
    const server = spawn(process.execPath, ['--input-type=module', '-e', script],
      { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    server.stdout.on('data', (chunk) => { output += chunk; });
    await once(server, 'exit', { signal: AbortSignal.timeout(LIMITS.lateStartMs + 10000) }).catch((error) => {
      server.kill();
      throw error;
    });
    const pid = Number(output.trim());
    assert.ok(pid > 0, `the stand-in server printed its helper's pid: ${output}`);
    try {
      await waitUntil(() => !isRunning(pid), 2000, 'the helper was stopped before the server ended');
    } finally {
      if (isRunning(pid)) process.kill(pid);
    }
  });
});
