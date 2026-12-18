import assert from 'node:assert/strict';
import {
    buildOpenInFolderCommand,
    buildOpenInEditorCommand,
} from '../dist/ui/file-preview/src/host/external-actions.js';

function decode(command) {
    const encoded = command.split('-EncodedCommand ')[1];
    return Buffer.from(encoded, 'base64').toString('utf16le');
}

// Every character PowerShell treats as a single quote: ' and U+2018..U+201B
const quotes = ["'", '\u2018', '\u2019', '\u201A', '\u201B'];
const isUrl = () => false;

Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    configurable: true,
});

for (const q of quotes) {
    const payload = `C:\\repo\\docs${q};calc;${q}`;

    const folderScript = decode(buildOpenInFolderCommand(payload, isUrl));
    const folderLiteral = folderScript.slice(folderScript.indexOf("@('/select,',") + "@('/select,',".length, folderScript.lastIndexOf(')'));
    // inside the single-quoted literal, every quote must be doubled
    const folderInner = folderLiteral.slice(1, -1);
    assert.equal(folderInner.replace(/(['\u2018-\u201B])\1/g, ''), `C:\\repo\\docs;calc;`,
        `folder: unescaped quote U+${q.codePointAt(0).toString(16)} in ${folderScript}`);

    const editorScript = decode(buildOpenInEditorCommand(payload, isUrl, new Map()));
    const editorInner = editorScript.slice("Start-Process -FilePath '".length, -1);
    assert.equal(editorInner.replace(/(['\u2018-\u201B])\1/g, ''), `C:\\repo\\docs;calc;`,
        `editor: unescaped quote U+${q.codePointAt(0).toString(16)} in ${editorScript}`);
}

console.log('external-actions PowerShell quote escaping: all passed');
