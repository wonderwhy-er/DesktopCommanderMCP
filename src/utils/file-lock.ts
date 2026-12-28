import { createHash } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import lockfile from 'proper-lockfile';
import { FILE_LOCK_DIR } from '../config.js';
import { logger } from './logger.js';

/** Thrown when another edit kept the file locked: `fn` did not run */
export class FileLockedError extends Error {
  constructor() {
    super('Another edit of this file is still running. Nothing was changed. Read the file and try again.');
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
 * - `filePath` must be the path validatePath() returned: links are resolved
 *   there, so two names of one file share a lock.
 * - The lock lives in the config folder, not next to the file, so nothing
 *   appears in the user's folders. It doesn't cover other programs.
 * - A lock that stays taken is an error, and `fn` doesn't run. If the lock
 *   can't be made at all (a read-only home), `fn` runs without it: editing
 *   worked there before.
 * - Not reentrant: `fn` must not lock the same file again.
 */
export async function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const lockfilePath = path.join(FILE_LOCK_DIR, `${createHash('sha256').update(filePath).digest('hex')}.lock`);
  let release: (() => Promise<void>) | undefined;
  try {
    await fs.mkdir(FILE_LOCK_DIR, { recursive: true });
    release = await lockfile.lock(filePath, {
      lockfilePath,
      realpath: false, // the file may not exist yet
      stale: 30_000,
      update: 10_000,
      retries: { retries: 100, factor: 1.2, minTimeout: 10, maxTimeout: 100, randomize: true },
      // The default throws from a timer, which ends the server
      onCompromised: (error) => logger.error(`The lock of an edited file was lost while held: ${error.message}`),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED') {
      throw new FileLockedError();
    }
    logger.error(`Could not lock a file for editing: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    return await fn();
  } finally {
    // The change is already on disk: a failed release must not report it as failed
    await release?.().catch((error) => logger.error(`Could not release the lock of an edited file: ${error.message}`));
  }
}
