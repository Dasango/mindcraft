import { createRequire } from 'node:module';
import path from 'node:path';
import { installChatGuard } from './chat.js';
import { installUi } from './ui.js';
import { isMainThread } from 'node:worker_threads';

const root = process.env.MINDCRAFT_MCP_ROOT;
if (root && isMainThread && process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(root, 'main.js').toLowerCase()) {
    installUi(createRequire(path.join(root, 'package.json')), root);
}
if (root) {
    const require = createRequire(path.join(root, 'package.json'));
    const chatPath = require.resolve('minecraft-protocol/src/client/chat.js');
    const original = require(chatPath);
    const cached = require.cache[chatPath];
    if (cached) {
        cached.exports = function (client: any, options: any) {
            const value = original(client, options);
            installChatGuard(client, version => {
                try {
                    const type = require('minecraft-data')(version)?.protocol?.play?.toServer?.types?.packet_chat_command_signed;
                    return type?.[1]?.some((field: any) => field.name === 'checksum' && field.type === 'i8') ?? false;
                } catch {
                    return false;
                }
            });
            return value;
        };
    }
}
