/** edit_block and read_file report the same number of lines for the same file. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createTempDir } from './helpers/test-env.js';
import { handleEditBlock } from '../dist/handlers/edit-search-handlers.js';
import { handleReadFile } from '../dist/handlers/filesystem-handlers.js';

const dir = createTempDir('dc-edit-line-count-');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const statusLine = (answer) => answer.content[0].text.split('\n')[0];

/** Replaces "two" with `newText` in a new file, then reads the whole file */
async function editThenRead(content, newText = 'TWO') {
  const file = path.join(dir, 'lines.txt');
  fs.writeFileSync(file, content);
  const edited = await handleEditBlock({ file_path: file, old_string: 'two', new_string: newText });
  const read = await handleReadFile({ path: file });
  return { edited, read };
}

const FILES = {
  'a line break at the end does not add a line': 'one\ntwo\nthree\n',
  'a last line without a line break is counted': 'one\ntwo\nthree',
  'CRLF line breaks are counted once': 'one\r\ntwo\r\nthree\r\n',
};
for (const [name, content] of Object.entries(FILES)) {
  test(name, async () => {
    const { edited, read } = await editThenRead(content);
    assert.equal(statusLine(edited), '[Reading 3 lines from start (total: 3 lines, 0 remaining)]');
    assert.equal(statusLine(edited), statusLine(read));
  });
}

test('a file the edit leaves empty has 0 lines', async () => {
  const { edited } = await editThenRead('two', '');
  assert.equal(statusLine(edited), '[Reading 0 lines from start (total: 0 lines, 0 remaining)]');
});

test('the preview of a long file is centred on the edited line', async () => {
  const before = Array.from({ length: 30 }, (_, i) => `before ${i}\n`).join('');
  const after = Array.from({ length: 30 }, (_, i) => `after ${i}\n`).join('');
  const { edited } = await editThenRead(`${before}two\n${after}`);
  assert.equal(statusLine(edited), '[Reading 21 lines from line 20 (total: 61 lines, 20 remaining)]');
});
