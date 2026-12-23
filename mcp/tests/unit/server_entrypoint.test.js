import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainEntry } from '../../server.js';

test('isMainEntry matches realpath and symlinked/junctioned entrypoint paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-entry-'));
    try {
        const realDir = path.join(tmp, 'real');
        fs.mkdirSync(realDir);
        const realFile = path.join(realDir, 'server.js');
        fs.writeFileSync(realFile, '');
        const linkDir = path.join(tmp, 'link');
        fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
        const linkFile = path.join(linkDir, 'server.js');

        const moduleUrl = pathToFileURL(realFile).href;
        assert.equal(isMainEntry(moduleUrl, realFile), true);
        assert.equal(isMainEntry(moduleUrl, linkFile), true);
        if (process.platform === 'win32') {
            assert.equal(isMainEntry(moduleUrl, linkFile.toUpperCase()), true);
        }
        assert.equal(isMainEntry(moduleUrl, path.join(tmp, 'other.js')), false);
        assert.equal(isMainEntry(moduleUrl, undefined), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});