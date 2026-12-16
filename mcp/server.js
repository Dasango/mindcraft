// MindCraft MCP server: lets any MCP host agent (Claude Code, OpenCode, ...) drive a
// Minecraft bot with native, schema-validated tool calls — no model API keys anywhere.
//
// Run it (usually the MCP host spawns it for you):
//
//   node mcp/server.js
//
// stdout is the MCP JSON-RPC channel: nothing but MCP messages may go there.
// All diagnostics go to stderr. The bot process this server spawns (node main.js with
// the keyless mock model) inherits that rule through its log file, never stdout.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import path from 'path';
import { pathToFileURL } from 'url';
import { MindServerBridge } from './bridge.js';
import { commandsToToolSchemas } from './schema.js';

const text = (value) => ({ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) });
const ok = (data) => (data && typeof data === 'object' ? { content: [text(data)], structuredContent: data } : { content: [text(data)] });
const err = (message) => ({ content: [text(String(message))], isError: true });
const safe = (fn) => async (args) => {
    try {
        return await fn(args ?? {});
    } catch (e) {
        return err(e?.message ?? String(e));
    }
};

const agentParam = z.string().optional()
    .describe('Bot name. Leave out to use the only bot in game.');

export function createServer(bridge) {
    const server = new McpServer({ name: 'mindcraft-mcp', version: '0.1.0' });
    const registered = new Set();
    let dynamic_registered = false;

    const register = (name, config, handler) => {
        if (registered.has(name)) return false;
        registered.add(name);
        server.registerTool(name, config, safe(handler));
        return true;
    };

    // One typed MCP tool per bot command, generated from the running bot's own command
    // spec. The host model calls these natively; params travel as structured data all
    // the way into buildCommand — no command strings are parsed anywhere on this path.
    async function registerDynamicTools() {
        if (dynamic_registered) return false;
        try {
            const agent = bridge.defaultAgentName() ?? (await bridge.listAgents()).find(a => a.in_game)?.name;
            if (!agent) return false;
            const spec = await bridge.getCommands(agent);
            if (!Array.isArray(spec)) return false;
            let added = false;
            for (const tool of commandsToToolSchemas(spec)) {
                const added_one = register(tool.name, {
                    description: tool.description,
                    inputSchema: tool.inputSchema,
                    annotations: tool.annotations,
                }, async (args) => {
                    const target = bridge.defaultAgentName() ?? agent;
                    const res = await bridge.runCommand(target, tool.name, args ?? {});
                    return res.error ? err(res.error) : ok({ result: res.result });
                });
                added = added || added_one;
            }
            dynamic_registered = added;
            if (added) {
                try { await server.server.sendToolListChanged(); } catch { /* older clients poll tools/list */ }
            }
            return added;
        } catch {
            return false;
        }
    }

    register('start_bot', {
        description: 'Start the Minecraft bot (or reuse the one already running) and join the world at a LAN address. '
            + 'The address is the host:port shown on the Minecraft "Open to LAN" screen — if you do not have it, call this tool without arguments: '
            + 'it returns a question to ask the user. Never guess an address or a port. The username defaults to "andy" on offline/LAN auth; '
            + 'with Microsoft auth the exact account name must be given. No API keys are needed: this server drives the bot itself.',
        inputSchema: {
            lan_address: z.string().optional().describe('LAN address from the Minecraft "Open to LAN" screen, as host:port, e.g. "192.168.1.42:55916". Prefer this over host/port.'),
            host: z.string().optional().describe('Minecraft server host instead of lan_address. Needs port too.'),
            port: z.number().int().optional().describe('Minecraft server port. Needs host (or lan_address) too.'),
            username: z.string().optional().describe('Bot in-game name (3-16 letters, digits, underscores). Defaults to "andy" unless Microsoft auth is used.'),
            auth: z.enum(['offline', 'microsoft']).optional().describe('offline (default) for LAN worlds; microsoft for online servers.'),
            minecraft_version: z.string().optional().describe('Minecraft version like "1.21.6", or leave out to auto-detect.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    }, async (args) => {
        const res = await bridge.startBot(args);
        if (res.status === 'needs_input')
            return { content: [text(res.needs_input.question)], structuredContent: res };
        if (res.status === 'error') return err(res.error);
        await registerDynamicTools();
        return ok(res);
    });

    register('bot_status', {
        description: 'Whether a bot is running: who started it, its in-game status and current action, whether this server spawned it, and recent_bot_output (what the bot said/printed in game — in-game player chat lands here).',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async () => {
        let agents = [];
        try { agents = await bridge.listAgents(); } catch { /* status() alone is still useful */ }
        const st = bridge.status();
        return ok({ ...st, agents: st.agents?.length ? st.agents : agents });
    });

    register('stop_bot', {
        description: 'Stop the bot. If this MCP server started it, its process is stopped too; if it was started separately with node main.js, only the agent stops.',
        inputSchema: {},
        annotations: { destructiveHint: true, openWorldHint: false },
    }, async () => ok(await bridge.stopBot()));

    register('list_agents', {
        description: 'List the bots the MindServer knows, whether each is in game, and what it is doing.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async () => ok({ agents: await bridge.listAgents(), default_agent: bridge.defaultAgentName() }));

    register('get_state', {
        description: 'The bot\'s current full state: position, health, hunger, inventory, nearby entities/blocks, and its current action.',
        inputSchema: { agent: agentParam },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ agent }) => {
        const state = await bridge.getState(agent);
        return state?.error ? err(state.error) : ok(state);
    });

    register('get_history', {
        description: 'The bot\'s conversation as its (mock) model sees it: recent turns and memory. Mostly for debugging.',
        inputSchema: { agent: agentParam },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ agent }) => {
        const res = await bridge.getHistory(agent);
        return res?.error ? err(res.error) : ok(res);
    });

    register('send_chat', {
        description: 'Send a chat message to the bot as if you were a player talking to it. With the keyless mock model the bot does not answer by itself — use the command tools to act.',
        inputSchema: {
            agent: agentParam,
            message: z.string().min(1).describe('What to say to the bot in chat.'),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, message }) => {
        const res = await bridge.sendChat(agent, message);
        return res.error ? err(res.error) : ok(res);
    });

    register('set_mode', {
        description: 'Switch one of the bot\'s behavior modes on or off (for example self_preservation, item_collecting, aggression). Modes make the bot react on its own between your tool calls.',
        inputSchema: {
            agent: agentParam,
            mode_name: z.string().min(1).describe('Mode name, e.g. "item_collecting".'),
            on: z.boolean().describe('true to switch it on, false to switch it off.'),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, mode_name, on }) => {
        const res = await bridge.setMode(agent, mode_name, on);
        return res?.error ? err(res.error) : ok(res);
    });

    register('run_command', {
        description: 'Run any bot command by name with structured params (the generic fallback; prefer the per-command tools like stats or collectBlocks when they are listed). '
            + 'Wait for this to return: actions such as collecting or crafting take as long as they take in game.',
        inputSchema: {
            agent: agentParam,
            name: z.string().min(1).describe('Command name without "!", e.g. "collectBlocks".'),
            params: z.record(z.string(), z.unknown()).optional().describe('Command params by name, e.g. {"type": "oak_log", "num": 10} for collectBlocks.'),
            timeout_ms: z.number().int().nonnegative().optional().describe('Max wait in ms (default 55000, under typical MCP host request timeouts; 0 waits indefinitely and the host may time out first). The action keeps running in game after a timeout — follow up with bot_status/get_state.'),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, name, params, timeout_ms }) => {
        const res = await bridge.runCommand(agent, name, params ?? {}, timeout_ms === undefined ? {} : { timeout_ms });
        return res.error ? err(res.error) : ok({ result: res.result });
    });

    // If a bot is already running when this server starts, offer its command tools right away.
    registerDynamicTools().catch(() => {});

    return { server, registerDynamicTools };
}

async function main() {
    const bridge = new MindServerBridge({
        mindserverPort: Number(process.env.MINDSERVER_PORT ?? process.env.MINDCRAFT_MINDSERVER_PORT ?? 8080),
        env: process.env,
    });
    const { server } = createServer(bridge);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('mindcraft-mcp running on stdio (no API keys needed)');

    let closing = false;
    const shutdown = async () => {
        if (closing) return;
        closing = true;
        try { await bridge.close(); } catch { /* already gone */ }
        process.exit(0);
    };
    process.stdin.on('end', shutdown);
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

const is_main = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (is_main) {
    main().catch(async (err) => {
        console.error('mindcraft-mcp failed to start:', err);
        process.exit(1);
    });
}
