import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MindServerBridge } from '../bridge/mindserver.js';
import { resolveServerMode, describeServerCapabilities } from './mode.js';
import { IdleReflexLoop, resolveReflexConfig } from '../bridge/reflex_loop.js';
import { createServer } from './create.js';

export { createServer } from './create.js';

const repo_root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const mcp_root = path.join(repo_root, 'mcp');

export async function runStdioServer() {
    const bridge = new MindServerBridge({
        mindserverPort: Number(process.env.MINDSERVER_PORT ?? process.env.MINDCRAFT_MINDSERVER_PORT ?? 8080),
        env: process.env,
        storeDir: process.env.MINDCRAFT_BOT_STORE_DIR ?? path.join(mcp_root, 'data', 'bots'),
    });
    const mode = resolveServerMode(process.env);
    const brain = null;
    console.error(`mindcraft-mcp mode: ${mode.mode} - ${describeServerCapabilities(mode)}`);
    console.error('mindcraft-mcp brain: off (not instantiated)');
    const attach = () => { if (!bridge.socket?.connected) bridge._ensureConnected(1500).catch(() => {}); };
    attach();
    setInterval(attach, 5000).unref?.();
    const reflexCfg = resolveReflexConfig(process.env, false);
    const reflex = reflexCfg.enabled ? new IdleReflexLoop(bridge, reflexCfg) : null;
    if (reflex?.start())
        console.error('mindcraft-mcp reflexes: on (zero LLM) - idle wander ' + (reflexCfg.wanderEnabled ? 'on' : 'off') + ', anti-drowning ' + (reflexCfg.drownEnabled ? 'on' : 'off'));
    const { server } = createServer(bridge, { brain, reflex });
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('mindcraft-mcp running on stdio');
    let closing = false;
    const shutdown = async () => {
        if (closing) return;
        closing = true;
        try { reflex?.stop(); } catch {}
        try { await bridge.close(); } catch {}
        process.exit(0);
    };
    process.stdin.on('end', shutdown);
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}
