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

async function testCasePreservedOnValidatePath() {
  // Create a temp dir with mixed case
  const base = path.join(os.tmpdir(), 'DCMTest_CaseSensitive');
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(path.join(base, 'README.txt'), 'test');

  const original = await configManager.getConfig();

  try {
    // Allow the mixed-case directory
    await configManager.setValue('allowedDirectories', [base]);

    // validatePath should return a path whose basename casing matches the
    // input, not an unconditionally lowercased variant.
    const validated = await validatePath(path.join(base, 'README.txt'));

    if (!isWindows) {
      // On case-sensitive systems the validated path must keep its case.
      assert.ok(
        validated.includes('DCMTest_CaseSensitive'),
        `Expected case-sensitive path, got: ${validated}`
      );
    }
    // On Windows lowercasing is correct — just verify it resolved at all.
    assert.ok(validated, 'validatePath returned a truthy result');

    console.log('✓ normalizePath preserves case on this platform');
  } finally {
    await configManager.setValue(
      'allowedDirectories',
      original.allowedDirectories ?? []
    );
    await fs.rm(base, { recursive: true, force: true });
  }
}

async function main() {
  await testCasePreservedOnValidatePath();
  console.log('\nAll normalize-path case tests passed.');
}

runIfMain(import.meta.url, main);
export { main as default };
