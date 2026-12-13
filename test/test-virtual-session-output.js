/**
 * A node:local PID names a virtual session, not a terminal output buffer.
 * Reading it must explain the difference without replaying a script, changing
 * the session, or reporting a non-existent process while the PID is listed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  startProcess, listSessions, readProcessOutput, interactWithProcess, forceTerminate,
} from '../dist/tools/improved-process-tools.js';
import { runIfMain } from './helpers/run-if-main.js';
import { connectToServer, closeClient } from './helpers/mcp-client.js';
import { createTempDir } from './helpers/test-env.js';

const text = (result) => result.content[0].text;
const expected = (pid) => `PID ${pid} is an existing virtual node:local session. Script results are returned by interact_with_process; read_process_output has no output buffer for this session.`;
const missing = (pid) => `No session found for PID ${pid}`;
const WAIT_MS = 30_000;

export default async function runTests() {
  let failed = 0;
  const ids = [];
  const dir = createTempDir('dc-virtual-output-');
  const receipt = path.join(dir, 'receipt.txt');

  async function check(name, fn) {
    try {
      await fn();
      console.log('PASS  ' + name);
    } catch (error) {
      failed++;
      console.error('FAIL  ' + name + ': ' + error.message);
    }
  }

  async function start() {
    const result = await startProcess({ command: 'node:local', timeout_ms: WAIT_MS });
    assert(!result.isError, text(result));
    const pid = result.structuredContent.pid;
    assert(pid < 0);
    ids.push(pid);
    return pid;
  }

  async function active(pid, options = {}) {
    const result = await readProcessOutput({ pid, ...options });
    assert.equal(result.isError, true);
    assert.equal(text(result), expected(pid));
    assert.equal(result.structuredContent, undefined);
  }

  async function absent(pid) {
    const result = await readProcessOutput({ pid, timeout_ms: 0 });
    assert.equal(result.isError, true);
    assert.equal(text(result), missing(pid));
  }

  async function listed(pid) {
    assert(text(await listSessions()).includes(`PID: ${pid} (node:local)`));
  }

  try {
    const a = await start();
    const b = await start();
    assert.notEqual(a, b);

    await check('both virtual sessions registered', async () => {
      await listed(a);
      await listed(b);
    });
    await check('active virtual PID is recognized before any script', () => active(a, { timeout_ms: 500 }));
    await check('pagination cannot fabricate virtual output', async () => {
      for (const offset of [0, 1, -1]) await active(a, { offset, length: 1 });
    });
    await check('unknown negative PID remains absent', () => absent(-999999));

    const marker = 'DC1116_FIRST_SYNTHETIC_OUTPUT';
    const ran = await interactWithProcess({
      pid: a,
      input: `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(receipt)}, 'once\\n'); console.log('${marker}')`,
      timeout_ms: WAIT_MS,
    });
    await check('script result is delivered by interaction', async () => {
      assert(!ran.isError, text(ran));
      assert.equal(text(ran).trim(), marker);
    });
    await check('read after script does not claim missing session or repeat output', async () => {
      await active(a);
      assert.equal(text(ran).trim(), marker);
    });

    const second = await interactWithProcess({
      pid: b, input: "console.log('DC1116_SECOND_SYNTHETIC_OUTPUT')", timeout_ms: WAIT_MS,
    });
    await check('independent script result and session', async () => {
      assert(!second.isError, text(second));
      assert.equal(text(second).trim(), 'DC1116_SECOND_SYNTHETIC_OUTPUT');
      await active(b);
    });
    await check('termination of one session does not remove another', async () => {
      assert(text(await forceTerminate({ pid: a })).includes('Cleared virtual Node.js session'));
      await absent(a);
      await listed(b);
      await active(b);
    });
    await check('remaining virtual session still executes', async () => {
      const result = await interactWithProcess({
        pid: b, input: "console.log('DC1116_AFTER_TERMINATION')", timeout_ms: WAIT_MS,
      });
      assert(!result.isError, text(result));
      assert.equal(text(result).trim(), 'DC1116_AFTER_TERMINATION');
    });
    await check('reads never replay the earlier script', async () => {
      assert.equal(await fs.readFile(receipt, 'utf8'), 'once\n');
    });
    await check('terminated virtual PID is absent', async () => {
      await forceTerminate({ pid: b });
      await absent(b);
    });
    await check('ordinary process still returns buffered output', async () => {
      const result = await startProcess({ command: 'node -e "console.log(123456)"', timeout_ms: WAIT_MS });
      assert(!result.isError, text(result));
      const pid = result.structuredContent.pid;
      assert(pid > 0);
      ids.push(pid);
      const output = await readProcessOutput({ pid, offset: -1, length: 100, timeout_ms: WAIT_MS });
      assert(!output.isError, text(output));
      assert(text(output).includes('123456'), text(output));
    });
  } finally {
    try {
      for (const pid of ids) await forceTerminate({ pid });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  await check('real stdio client receives accurate virtual session diagnostic', async () => {
    const client = await connectToServer('virtual-session-output-test');
    let pid;
    try {
      const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
      const result = await call('start_process', { command: 'node:local', timeout_ms: WAIT_MS });
      assert(!result.isError, text(result));
      pid = Number(/PID (-\d+)/.exec(text(result))?.[1]);
      assert(pid < 0, text(result));

      const sessions = await call('list_sessions', {});
      assert(text(sessions).includes(`PID: ${pid} (node:local)`));
      const ran = await call('interact_with_process', {
        pid, input: "console.log('DC1116_STDIO')", timeout_ms: WAIT_MS,
      });
      assert(!ran.isError, text(ran));
      assert.equal(text(ran).trim(), 'DC1116_STDIO');

      const output = await call('read_process_output', { pid });
      assert.equal(output.isError, true);
      assert.equal(text(output), expected(pid));
      assert.equal(output.structuredContent, undefined);
    } finally {
      try {
        if (pid < 0) await client.callTool({ name: 'force_terminate', arguments: { pid } });
      } finally {
        await closeClient(client);
      }
    }
  });
  return failed === 0;
}

runIfMain(import.meta.url, runTests);
