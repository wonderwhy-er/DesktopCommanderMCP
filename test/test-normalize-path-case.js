/**
 * Verify that normalizePath preserves case on case-sensitive platforms.
 *
 * normalizePath is not exported, so we exercise it through validatePath
 * which calls it internally.  On Linux/macOS the filesystem is
 * case-sensitive: lowercasing every path silently merges distinct entries
 * and can let an isPathAllowed check pass for the wrong target.
 */

import assert from 'assert';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { validatePath } from '../dist/tools/filesystem.js';
import { configManager } from '../dist/config-manager.js';
import { runIfMain } from './helpers/run-if-main.js';

const isWindows = process.platform === 'win32';

async function testExactCasePathIsAllowed() {
  const base = path.join(os.tmpdir(), 'DCMTest_CaseSensitive');
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(path.join(base, 'README.txt'), 'test');

  const original = await configManager.getConfig();

  try {
    await configManager.setValue('allowedDirectories', [base]);

    const validated = await validatePath(path.join(base, 'README.txt'));
    assert.ok(validated, 'validatePath returned a truthy result for the allowed directory');

    console.log('✓ exact-case path is allowed');
  } finally {
    await configManager.setValue(
      'allowedDirectories',
      original.allowedDirectories ?? []
    );
    await fs.rm(base, { recursive: true, force: true });
  }
}

async function testCaseDifferentPathIsRejected() {
  if (isWindows) {
    console.log('⊘ skipping case-sensitivity rejection test on Windows');
    return;
  }

  // Create two sibling directories that differ only by case.
  const allowed = path.join(os.tmpdir(), 'DCMTest_Allowed');
  const impostor = path.join(os.tmpdir(), 'DCMTest_allowed');

  await fs.mkdir(allowed, { recursive: true });
  await fs.mkdir(impostor, { recursive: true });
  await fs.writeFile(path.join(allowed, 'ok.txt'), 'test');
  await fs.writeFile(path.join(impostor, 'secret.txt'), 'test');

  const original = await configManager.getConfig();

  try {
    // Only the exact-case directory is allowed.
    await configManager.setValue('allowedDirectories', [allowed]);

    // Control: exact-case path must succeed.
    const validated = await validatePath(path.join(allowed, 'ok.txt'));
    assert.ok(validated, 'exact-case path was allowed');

    // The case-different directory must be rejected.
    await assert.rejects(
      () => validatePath(path.join(impostor, 'secret.txt')),
      /Path not allowed/,
      'case-different sibling should be rejected on case-sensitive filesystem'
    );

    console.log('✓ case-different sibling directory is rejected');
  } finally {
    await configManager.setValue(
      'allowedDirectories',
      original.allowedDirectories ?? []
    );
    await fs.rm(allowed, { recursive: true, force: true });
    await fs.rm(impostor, { recursive: true, force: true });
  }
}

async function main() {
  await testExactCasePathIsAllowed();
  await testCaseDifferentPathIsRejected();
  console.log('\nAll normalize-path case tests passed.');
}

runIfMain(import.meta.url, main);
export { main as default };
