/**
 * #1117: append writes at EOF, not necessarily at the start of a new line.
 * Text metadata must distinguish a final LF, CRLF or lone CR from no break.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runIfMain } from './helpers/run-if-main.js';
import { connectToServer, closeClient } from './helpers/mcp-client.js';

const LIMIT = 10 * 1024 * 1024;
const utf16 = text => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

async function fileInfo(client, target) {
    const result = await client.callTool({ name: 'get_file_info', arguments: { path: target } });
    const text = result.content?.[0]?.text ?? '';
    assert(!result.isError, text);
    return Object.fromEntries(text.split(/\r?\n/).filter(line => line.includes(': ')).map(line => {
        const colon = line.indexOf(': ');
        return [line.slice(0, colon), line.slice(colon + 2)];
    }));
}

export default async function runTests() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-append-position-'));
    const failures = [];
    let client;
    const cases = [
        ['empty', '', 0, false],
        ['single', 'x', 1, false],
        ['single-lf', 'x\n', 1, true],
        ['lf-no-eol', 'x\ny\nz', 3, false],
        ['lf-eol', 'x\ny\nz\n', 3, true],
        ['crlf-no-eol', 'x\r\ny\r\nz', 3, false],
        ['crlf-eol', 'x\r\ny\r\nz\r\n', 3, true],
        ['cr-no-eol', 'x\ry\rz', 3, false],
        ['cr-eol', 'x\ry\rz\r', 3, true],
        ['unicode', '\u00e1\ud83d\ude42\n\u7d42', 2, false],
        ['unicode-eol', '\u00e1\ud83d\ude42\n\u7d42\n', 2, true],
        ['unicode-separator', 'x\u2028', 1, false],
        ['two-final-lf', 'x\n\n', 2, true],
        ['utf16-no-eol', utf16('x\r\ny\r\nz'), 3, false],
        ['utf16-eol', utf16('x\r\ny\r\nz\r\n'), 3, true],
        ['utf16-bom-only', utf16(''), 0, false],
        ['below-limit', Buffer.alloc(LIMIT - 1, 120), 1, false],
        ['at-limit', Buffer.alloc(LIMIT, 120), undefined, undefined],
        ['above-limit', Buffer.alloc(LIMIT + 1, 120), undefined, undefined],
    ];
    try {
        client = await connectToServer('append-position-test');
        for (const [name, content, count, ends] of cases) {
            const file = path.join(dir, name + '.txt');
            fs.writeFileSync(file, content);
            try {
                const info = await fileInfo(client, file);
                assert.equal(info.lineCount, count === undefined ? undefined : String(count), name + ': lineCount');
                assert.equal(info.lastLine, count === undefined ? undefined : String(count - 1), name + ': lastLine');
                assert.equal(info.appendPosition, count === undefined ? undefined : String(count), name + ': appendPosition');
                // Check raw append semantics even on the unpatched server.
                if (typeof content === 'string') {
                    const result = await client.callTool({ name: 'write_file', arguments: { path: file, mode: 'append', content: 'W' } });
                    assert(!result.isError, name + ': append failed');
                    assert.deepEqual(fs.readFileSync(file), Buffer.from(content + 'W'), name + ': append bytes changed');
                }
                assert.equal(info.endsWithNewline, ends === undefined ? undefined : String(ends), name + ': endsWithNewline');
                console.log('PASS ' + name);
            } catch (error) {
                failures.push(error.message);
                console.error('FAIL ' + name + ': ' + error.message);
            }
        }
        const binary = path.join(dir, 'binary.bin');
        fs.writeFileSync(binary, Buffer.alloc(512));
        for (const target of [dir, binary]) {
            try {
                const info = await fileInfo(client, target);
                assert.equal(info.endsWithNewline, undefined, 'non-text metadata');
                console.log('PASS non-text ' + path.basename(target));
            } catch (error) {
                failures.push(error.message);
                console.error('FAIL non-text: ' + error.message);
            }
        }
    } finally {
        await closeClient(client);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    assert.deepEqual(failures, [], failures.length + ' check(s) failed');
    return true;
}

runIfMain(import.meta.url, runTests);
