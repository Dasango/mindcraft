import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer, runStdioServer } from './dist/server/main.js';

export { createServer, runStdioServer };

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    runStdioServer().catch((err) => {
        console.error('mindcraft-mcp failed to start:', err);
        process.exit(1);
    });
}
