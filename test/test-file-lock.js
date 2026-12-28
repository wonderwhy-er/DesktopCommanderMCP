/**
 * The lock around an edit when it is lost, or can't be made at all.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { createTestEnv } from './helpers/test-env.js';

// The lock folder is in the home directory, which config.js reads when it is imported
const { home, cleanup } = createTestEnv();
process.env.HOME = process.env.USERPROFILE = home;
const { FILE_LOCK_DIR } = await import('../dist/config.js');
const { assertFileLockHeld, FileLockedError, withFileLock } = await import('../dist/utils/file-lock.js');
assert.ok(FILE_LOCK_DIR.startsWith(home), 'the test must not use the real home directory');

const filePath = path.join(home, 'edited.txt');
const realNow = Date.now;

after(() => {
  Date.now = realNow;
  cleanup();
});

test('a write goes on while the lock is held, and without a lock', async () => {
  assertFileLockHeld();
  await withFileLock(filePath, async () => assertFileLockHeld());
});

/** Goes on as after 31 s of machine sleep; with `takenOver`, another server got the stale lock meanwhile */
async function editAfterPause({ takenOver, wait = 0 }) {
  try {
    await withFileLock(filePath, async () => {
      Date.now = () => realNow() + 31_000;
      if (takenOver) {
        const [name] = fs.readdirSync(FILE_LOCK_DIR);
        const lock = path.join(FILE_LOCK_DIR, name);
        fs.rmdirSync(lock);
        fs.mkdirSync(lock);
        fs.utimesSync(lock, new Date(Date.now()), new Date(Date.now()));
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      assertFileLockHeld();
    });
  } finally {
    Date.now = realNow;
    fs.rmSync(FILE_LOCK_DIR, { recursive: true, force: true });
  }
}

test('an edit does not write after another one took its lock over', async () => {
  await assert.rejects(editAfterPause({ takenOver: true }), FileLockedError);
});

test('the lost lock is remembered when the process has run again before the write', async () => {
  await assert.rejects(editAfterPause({ takenOver: true, wait: 2_500 }), FileLockedError);
});

test('an edit writes after a pause in which nobody took the lock', async () => {
  await editAfterPause({ takenOver: false });
});

test('an edit does not wait for a lock folder it can not write to', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async () => {
  fs.mkdirSync(FILE_LOCK_DIR, { recursive: true });
  fs.chmodSync(FILE_LOCK_DIR, 0o500);
  try {
    const start = performance.now();
    assert.equal(await withFileLock(filePath, async () => 'edited'), 'edited');
    assert.ok(performance.now() - start < 2_000, `took ${Math.round(performance.now() - start)} ms`);
  } finally {
    fs.chmodSync(FILE_LOCK_DIR, 0o700);
  }
});
