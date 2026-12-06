import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { resolveShellPath } from '../dist/utils/shell.js';

async function withWindowsPath(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-test-windows-shell-'));
  const aliasPath = path.join(dir, 'pwsh.EXE');
  const saved = {
    path: process.env.PATH,
    platform: os.platform,
    statSync: fs.statSync,
    lstatSync: fs.lstatSync,
  };

  try {
    fs.writeFileSync(aliasPath, 'fixture; never executed');
    process.env.PATH = dir;
    os.platform = () => 'win32';
    await run(aliasPath, saved);
  } finally {
    fs.statSync = saved.statSync;
    fs.lstatSync = saved.lstatSync;
    os.platform = saved.platform;
    if (saved.path === undefined) delete process.env.PATH;
    else process.env.PATH = saved.path;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function accessDenied() {
  const error = new Error('fixture access denied');
  error.code = 'EACCES';
  return error;
}

describe('Windows app execution alias shell resolution', { concurrency: false }, () => {
  test('accepts a PATH alias when statSync returns EACCES and lstatSync identifies a symlink', async () => {
    await withWindowsPath((aliasPath, original) => {
      let lstatCalls = 0;
      fs.statSync = (filePath, ...args) => {
        if (filePath === aliasPath) throw accessDenied();
        return original.statSync.call(fs, filePath, ...args);
      };
      fs.lstatSync = (filePath, ...args) => {
        if (filePath === aliasPath) {
          lstatCalls++;
          return { isSymbolicLink: () => true };
        }
        return original.lstatSync.call(fs, filePath, ...args);
      };

      assert.equal(resolveShellPath('pwsh'), aliasPath);
      assert.equal(lstatCalls, 1, 'EACCES should trigger one symbolic-link check');
    });
  });

  test('does not accept an ordinary inaccessible file', async () => {
    await withWindowsPath((aliasPath, original) => {
      fs.statSync = (filePath, ...args) => {
        if (filePath === aliasPath) throw accessDenied();
        return original.statSync.call(fs, filePath, ...args);
      };
      fs.lstatSync = (filePath, ...args) => {
        if (filePath === aliasPath) return { isSymbolicLink: () => false };
        return original.lstatSync.call(fs, filePath, ...args);
      };

      assert.equal(resolveShellPath('pwsh'), null);
    });
  });

  test('does not use the alias fallback for errors other than EACCES', async () => {
    await withWindowsPath((aliasPath, original) => {
      let lstatCalls = 0;
      fs.statSync = (filePath, ...args) => {
        if (filePath === aliasPath) {
          const error = new Error('fixture operation not permitted');
          error.code = 'EPERM';
          throw error;
        }
        return original.statSync.call(fs, filePath, ...args);
      };
      fs.lstatSync = (filePath, ...args) => {
        if (filePath === aliasPath) {
          lstatCalls++;
          return { isSymbolicLink: () => true };
        }
        return original.lstatSync.call(fs, filePath, ...args);
      };

      assert.equal(resolveShellPath('pwsh'), null);
      assert.equal(lstatCalls, 0, 'Only EACCES should trigger the fallback');
    });
  });

  test('continues to resolve ordinary executable files', async () => {
    await withWindowsPath((aliasPath) => {
      assert.equal(resolveShellPath('pwsh'), aliasPath);
    });
  });
});
