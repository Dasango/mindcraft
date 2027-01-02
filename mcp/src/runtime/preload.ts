import { createRequire, register, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { installChatGuard } from './chat.js';
import { installUi } from './ui.js';
import { isMainThread } from 'node:worker_threads';

const root = process.env.MINDCRAFT_MCP_ROOT;
if (root && isMainThread && process.argv[1]) {
    const entry = path.resolve(process.argv[1]).toLowerCase();
    if (entry === path.resolve(root, 'main.js').toLowerCase()) {
        const req = createRequire(path.join(root, 'package.json'));
        installUi(req, root);
        const cp = req('node:child_process');
        const origSpawn = cp.spawn;
        cp.spawn = function (command: any, args?: any, options?: any) {
            if (Array.isArray(args)) {
                const merged = options && typeof options === 'object' ? { windowsHide: true, ...options } : { windowsHide: true };
                return origSpawn.call(this, command, args, merged);
            }
            const merged = args && typeof args === 'object' ? { windowsHide: true, ...args } : { windowsHide: true };
            return origSpawn.call(this, command, merged);
        };
        syncBuiltinESMExports();
    } else if (entry === path.resolve(root, 'src/process/init_agent.js').toLowerCase()) {
        register(new URL('./camera_loader.js', import.meta.url));
        let last = Date.now();
        const timer = setInterval(() => {
            const now = Date.now();
            const lag = now - last - 1000;
            last = now;
            if (lag > 3000) console.log(`[mcp-diag] event loop stalled ${lag}ms`);
        }, 1000);
        timer.unref?.();
    }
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
