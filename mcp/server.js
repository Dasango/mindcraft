import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, runStdioServer } from './dist/server/main.js';

export { createServer, runStdioServer };

export function isMainEntry(moduleUrl, argv1) {
    if (!argv1) return false;
    const normalize = (p) => {
        let resolved = path.resolve(p);
        try {
            resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
        } catch {
            try {
                resolved = fs.realpathSync(resolved);
            } catch {
            }
        }
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return normalize(fileURLToPath(moduleUrl)) === normalize(argv1);
}

if (isMainEntry(import.meta.url, process.argv[1])) {
    runStdioServer().catch((err) => {
        console.error('mindcraft-mcp failed to start:', err);
        process.exit(1);
    });
}