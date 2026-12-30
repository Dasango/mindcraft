import { createRequire } from 'node:module';
import path from 'node:path';
import { installChatGuard } from './chat.js';

const root = process.env.MINDCRAFT_MCP_ROOT;
if (root) {
    const require = createRequire(path.join(root, 'package.json'));
    const chatPath = require.resolve('minecraft-protocol/src/client/chat.js');
    const original = require(chatPath);
    const cached = require.cache[chatPath];
    if (cached) {
        cached.exports = function (client: any, options: any) {
            const value = original(client, options);
            installChatGuard(client);
            return value;
        };
    }
}
