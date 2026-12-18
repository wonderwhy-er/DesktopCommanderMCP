/**
 * Under Bun on Windows a child's stdin pipe has no unref() (issue #1152). Starting the PowerShell helper must
 * not depend on it: with unref() missing from the pipes, a read still gets its answer.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, describe, test } from 'node:test';

// Stand-in for Bun's pipes: sockets without unref()
const originalUnref = net.Socket.prototype.unref;
net.Socket.prototype.unref = undefined;

const REPLY = `
let input = '';
process.stdin.on('data', (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\\n')) >= 0) {
    const { id, token } = JSON.parse(input.slice(0, newline));
    input = input.slice(newline + 1);
    process.stdout.write(JSON.stringify({ id, token, commands: [], functions: [] }) + '\\n');
  }
});
setInterval(() => {}, 1 << 30);`;

describe('the PowerShell helper when pipes have no unref()', () => {
  let helper;
  after(() => {
    net.Socket.prototype.unref = originalUnref;
    helper?.stop?.();
  });

  test('starts and answers a read', async () => {
    const { PowerShellHelper } = await import('../dist/utils/powershell-commands.js');
    helper = new PowerShellHelper(process.execPath, ['-e', REPLY],
      { startMs: 5000, answerMs: 5000, lateStartMs: 10000 });
    const reading = await helper.read('Get-Date');
    assert.ok(reading, 'the read was answered');
  });
});
