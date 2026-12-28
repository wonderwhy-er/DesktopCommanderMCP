import { AsyncLocalStorage } from 'async_hooks';
import { createHash } from 'crypto';
import { statSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import lockfile from 'proper-lockfile';
import { FILE_LOCK_DIR } from '../config.js';
import { logger } from './logger.js';

const STALE_MS = 30_000;
const UPDATE_MS = 10_000;
const TICK_MS = 1_000;

/** Tells whether the lock of the running `fn` was lost; not set outside withFileLock */
const lockLost = new AsyncLocalStorage<() => boolean>();

/** The file was not changed: another edit kept it locked, or took the lock over before the write */
export class FileLockedError extends Error {
  constructor(reason: string) {
    super(`${reason} Nothing was changed. Read the file and try again.`);
  }
}

/**
 * Call right before writing a file that was read under withFileLock. Throws if
 * the lock was lost meanwhile: the content to write may miss another edit.
 * Does nothing outside withFileLock.
 */
export function assertFileLockHeld(): void {
  if (lockLost.getStore()?.()) {
    throw new FileLockedError('This edit was interrupted, and another one may have changed the file.');
  }
}

/**
 * Runs `fn` while no other call, in this process or in another Desktop
 * Commander server of the same user, is changing `filePath`.
 *
 * Each client session starts its own server, so two of them can edit one file
 * at the same moment. An edit reads the file, changes the text and writes all
 * of it back: without a lock around those steps both edits report success and
 * the second write drops the first one.
 *
 * - `filePath` must be the path validatePath() returned: symbolic links are
 *   resolved there, so they share the lock of their target. Hard links of one
 *   file don't share a lock.
 * - The lock lives in the config folder, not next to the file, so nothing
 *   appears in the user's folders. It doesn't cover other programs.
 * - A lock that stays taken is an error, and `fn` doesn't run. If the lock
 *   can't be made at all (a read-only home), `fn` runs without it: editing
 *   worked there before.
 * - A process that can't run for STALE_MS (machine sleep, a suspended process)
 *   loses the lock to the next edit: `fn` must call assertFileLockHeld() right
 *   before it writes.
 * - Not reentrant: `fn` must not lock the same file again.
 */
export async function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const lockfilePath = path.join(FILE_LOCK_DIR, `${createHash('sha256').update(filePath).digest('hex')}.lock`);
  let release: (() => Promise<void>) | undefined;
  let lost = false;
  try {
    await fs.mkdir(FILE_LOCK_DIR, { recursive: true });
    // lock() retries every error, not only a taken lock: find out here that it can't work
    await fs.access(FILE_LOCK_DIR, fs.constants.W_OK);
    release = await lockfile.lock(filePath, {
      lockfilePath,
      realpath: false, // the file may not exist yet
      stale: STALE_MS,
      update: UPDATE_MS,
      retries: { retries: 100, factor: 1.2, minTimeout: 10, maxTimeout: 100, randomize: true },
      // The default throws from a timer, which ends the server
      onCompromised: (error) => {
        lost = true;
        logger.error(`The lock of an edited file was lost while held: ${error.message}`);
      },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new FileLockedError('Another edit of this file is still running.');
    }
    logger.error(`Could not lock a file for editing: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!release) return fn();

  // onCompromised comes with the next refresh, but after a pause `fn` can go on
  // before that. So after a pause in which the lock could go stale, look whether
  // it is still the one refreshed before the pause.
  let lastRun = Date.now();
  const isLost = () => {
    const now = Date.now();
    if (now - lastRun >= STALE_MS - UPDATE_MS - TICK_MS) lost ||= !refreshedLastBefore(lockfilePath, lastRun);
    lastRun = now;
    return lost;
  };
  const ticks = setInterval(isLost, TICK_MS);
  ticks.unref();

  try {
    return await lockLost.run(isLost, fn);
  } finally {
    clearInterval(ticks);
    // The change is already on disk: a failed release must not report it as failed
    await release().catch((error) => logger.error(`Could not release the lock of an edited file: ${error.message}`));
  }
}

/** False if the lock is gone or newer: another edit took it over (and may have released it) */
function refreshedLastBefore(lockfilePath: string, time: number): boolean {
  try {
    // proper-lockfile rounds the time of a lock up to a second where the disk keeps no more
    return statSync(lockfilePath).mtimeMs <= time + 2_000;
  } catch {
    return false;
  }
}
