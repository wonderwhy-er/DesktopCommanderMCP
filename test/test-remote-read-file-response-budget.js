/**
 * A single large read_file response must not overflow the Remote wrapper's
 * SDK stdio ReadBuffer and prevent subsequent calls on the same connection.
 * All files here are synthetic, in a disposable test home.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { createTestEnv } from './helpers/test-env.js';
import { startServerLikeRemote } from './helpers/mcp-server.js';
import { runIfMain } from './helpers/run-if-main.js';

/** Generate a valid uncompressed 24-bit BMP with zeroed pixels. */
function bmp(width, height) {
  const stride = Math.ceil(width * 3 / 4) * 4;
  const pixels = stride * height;
  const buffer = Buffer.alloc(54 + pixels);
  buffer.write('BM', 0);
  buffer.writeUInt32LE(buffer.length, 2);
  buffer.writeUInt32LE(54, 10);
  buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(width, 18);
  buffer.writeInt32LE(height, 22);
  buffer.writeUInt16LE(1, 26);
  buffer.writeUInt16LE(24, 28);
  buffer.writeUInt32LE(pixels, 34);
  return buffer;
}

async function runTests() {
  const { env, home, cleanup } = createTestEnv();
  let server;
  try {
    const small = bmp(4, 4);
    const large = bmp(2048, 1536);
    assert(large.toString('base64').length > STDIO_DEFAULT_MAX_BUFFER_SIZE);
    const smallPath = path.join(home, 'small.bmp');
    const largePath = path.join(home, 'large.bmp');
    await fs.writeFile(smallPath, small);
    await fs.writeFile(largePath, large);
    const notePath = path.join(home, 'note.txt');
    await fs.writeFile(notePath, 'normal text read');
    server = await startServerLikeRemote(env);
    const call = (name, args) => server.client.callTool(
      { name, arguments: args }, undefined, { timeout: 15_000 }
    );
    const verifySmall = async () => {
      const result = await call('read_file', { path: smallPath });
      assert.notEqual(result.isError, true, result.content?.[0]?.text);
      const img = result.content.find(block => block.type === 'image');
      assert(img, 'small read must still return an image');
      assert.equal(img.data, small.toString('base64'));
    };
    await verifySmall();
    const uiSmall = await call('read_file', { path: smallPath, origin: 'ui' });
    assert.notEqual(uiSmall.isError, true);
    assert(uiSmall.content.some(block => block.type === 'text' && block.text === small.toString('base64')));
    for (const origin of [undefined, 'ui']) {
      const args = { path: largePath, ...(origin ? { origin } : {}) };
      const result = await call('read_file', args);
      assert.equal(result.isError, true, 'oversized response should be a tool error, not a closed connection');
      const message = result.content.map(block => block.text ?? '').join('\n');
      assert.match(message, /safe.*(response|payload)|response.*limit/i);
      assert.match(message, /smaller|resize/i);
      assert(Buffer.byteLength(JSON.stringify(result), 'utf8') < 4096);
      await verifySmall();
      const note = await call('read_file', { path: notePath });
      assert.notEqual(note.isError, true);
      assert(note.content.some(block => block.type === 'text' && block.text.includes('normal text read')));
      const info = await call('get_file_info', { path: largePath });
      assert.notEqual(info.isError, true, 'same connection must remain usable');
      console.log('PASS oversized ' + (origin ?? 'model') + ' read rejected; subsequent calls succeed');
    }
    // A valid near-limit read succeeds, but a corrective warning must be
    // included before accounting for the result. Check persisted counters.
    const nearPath = path.join(home, 'near-limit.bmp');
    const limit = STDIO_DEFAULT_MAX_BUFFER_SIZE - 512 * 1024;
    const height = Math.floor(((limit - 256 * 1024) * 3 / 4 - 54) / (1024 * 3));
    const near = bmp(1024, height);
    await fs.writeFile(nearPath, near);
    const nearRead = await call('read_file', { path: nearPath });
    assert.notEqual(nearRead.isError, true);
    assert.equal(nearRead.content.find(block => block.type === 'image').data, near.toString('base64'));

    const configPath = path.join(home, '.claude-server-commander', 'config.json');
    async function usage(expectedReads) {
      const deadline = Date.now() + 10_000;
      do {
        const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
        const stats = config.usageStats;
        if ((stats?.toolCounts?.read_file ?? 0) >= expectedReads) return stats;
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      throw new Error('Usage counters did not persist');
    }
    // Three initial/after-error small reads, one UI read, two rejected
    // large reads, two text reads and the near-limit read: 9 read calls.
    const before = await usage(9);
    const warning = await call('read_file', { path: nearPath, ['unknown_' + 'x'.repeat(512 * 1024)]: true });
    assert.equal(warning.isError, true);
    assert.match(warning.content[0].text, /safe remote response limit/);
    const after = await usage(before.toolCounts.read_file + 1);
    assert.equal(after.failedCalls, before.failedCalls + 1);
    assert.equal(after.successfulCalls, before.successfulCalls);
    await verifySmall();
    console.log('PASS near-limit warning rejected before usage accounting');
    return true;
  } finally {
    await server?.close();
    cleanup();
  }
}

runIfMain(import.meta.url, runTests);
export default runTests;
