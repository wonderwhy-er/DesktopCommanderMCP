/**
 * Each client session starts its own server. Edits that several servers make to
 * one file at the same moment must all be in the file: an edit that is reported
 * as done must not be dropped by another one.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { answerText, closeClient, connectToServer } from './helpers/mcp-client.js';
import { createTempDir } from './helpers/test-env.js';

const SERVERS = 3;
const ROUNDS = 10;

const folder = createTempDir('dc-concurrent-edit-');
let clients = [];

before(async () => {
  const attempts = await Promise.allSettled(
    Array.from({ length: SERVERS }, (_, i) => connectToServer(`concurrent-edit-${i}`)));
  clients = attempts.filter(({ status }) => status === 'fulfilled').map(({ value }) => value);
  const failed = attempts.find(({ status }) => status === 'rejected');
  if (failed) throw failed.reason;
});

after(async () => {
  await Promise.all(clients.map(closeClient));
  fs.rmSync(folder, { recursive: true, force: true });
});

async function callTool(client, name, toolArguments) {
  const answer = await client.callTool({ name, arguments: toolArguments });
  assert.ok(!answer.isError, answerText(answer));
}

function createFile(name) {
  const filePath = path.join(folder, name);
  const lines = Array.from({ length: ROUNDS * SERVERS }, (_, i) => `line ${i}: empty.\n`);
  fs.writeFileSync(filePath, lines.join(''));
  return filePath;
}

function markDone(client, filePath, line) {
  return callTool(client, 'edit_block', {
    file_path: filePath,
    old_string: `line ${line}: empty.`,
    new_string: `line ${line}: done.`,
  });
}

test('edits of different lines from several servers are all kept', async () => {
  const filePath = createFile('edited.txt');
  const expected = fs.readFileSync(filePath, 'utf8').replaceAll('empty', 'done');

  for (let round = 0; round < ROUNDS; round++) {
    await Promise.all(clients.map((client, i) => markDone(client, filePath, round * SERVERS + i)));
  }

  assert.equal(fs.readFileSync(filePath, 'utf8'), expected);
});

test('an edit does not undo a write_file of another server', async () => {
  const filePath = createFile('appended.txt');

  for (let round = 0; round < ROUNDS; round++) {
    await Promise.all([
      markDone(clients[0], filePath, round),
      callTool(clients[1], 'write_file', { path: filePath, content: `appended ${round}\n`, mode: 'append' }),
    ]);
  }

  const text = fs.readFileSync(filePath, 'utf8');
  for (let round = 0; round < ROUNDS; round++) {
    assert.ok(text.includes(`line ${round}: done.\n`), `edit ${round} is in the file`);
    assert.ok(text.includes(`appended ${round}\n`), `append ${round} is in the file`);
  }
});

test('a write_file without a mode does not replace what another server has just appended', async () => {
  for (let round = 0; round < ROUNDS; round++) {
    const filePath = path.join(folder, `new-${round}.txt`);
    await Promise.all([
      // Rejected when the append comes first
      clients[0].callTool({ name: 'write_file', arguments: { path: filePath, content: 'written\n' } }),
      callTool(clients[1], 'write_file', { path: filePath, content: 'appended\n', mode: 'append' }),
    ]);
    assert.match(fs.readFileSync(filePath, 'utf8'), /appended/, `round ${round}`);
  }
});

test('locking leaves nothing next to the edited file', async () => {
  const filePath = createFile('alone.txt');

  await markDone(clients[0], filePath, 0);

  assert.deepEqual(fs.readdirSync(folder).filter((name) => name.startsWith('alone')), ['alone.txt']);
});
