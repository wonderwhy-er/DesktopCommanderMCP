/**
 * A PowerShell helper that misses its start's time limit keeps starting: the waiting check fails, a check while
 * it is still starting fails at once, and once it answers, the same process answers the next checks. One that
 * still hasn't answered at the late-start limit is stopped. Stand-in helpers with short limits keep this fast.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { waitUntil } from './helpers/wait.js';

const LIMITS = { startMs: 300, answerMs: 2000, lateStartMs: 3000 };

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

  test('fails the waiting check, then the same process answers once it has started', async () => {
    const slow = helper(startsAfter(1000));
    await assert.rejects(slow.read('Get-Date'),
      { message: 'PowerShell did not answer in 0.3 seconds', failure: 'start_timeout' });
    const pid = slow.pid;
    assert.notEqual(pid, undefined, 'it keeps starting');
    const started = Date.now();
    await assert.rejects(slow.read('Get-Date'), { message: 'PowerShell is still starting', failure: 'start_timeout' });
    assert.ok(Date.now() - started < LIMITS.startMs, 'a check while it is still starting fails without waiting');
    let reading;
    await waitUntil(async () => (reading = await slow.read('Get-Date').catch(() => undefined)) !== undefined,
      5000, 'the helper answers');
    assert.deepEqual(reading, { commands: [], functions: [] });
    assert.equal(slow.pid, pid, 'the process that started late answers, not a new one');
  });

  test('a helper still not answering at the late-start limit is stopped', async () => {
    const never = helper('setInterval(() => {}, 1 << 30)');
    await assert.rejects(never.read('Get-Date'), { failure: 'start_timeout' });
    assert.notEqual(never.pid, undefined);
    await waitUntil(() => never.pid === undefined, LIMITS.lateStartMs + 2000, 'the helper is stopped');
    await assert.rejects(never.read('Get-Date'), { message: 'PowerShell did not answer in 0.3 seconds' },
      'the next check starts a new helper and waits for it again');
  });
});
