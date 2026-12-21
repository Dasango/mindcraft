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
import { brainFromEnv } from './brain.js';
import { commandsToToolSchemas } from './schema.js';
import { resolveServerMode, describeServerCapabilities, IdleReflexLoop, resolveReflexConfig, MemoryManager } from './dist/index.js';
import { defaultMemoryKey } from './dist/brain/thinking.js';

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

export function createServer(bridge, { brain = null, reflex = null } = {}) {
    const server = new McpServer({ name: 'mindcraft-mcp', version: '0.1.0' });
    const registered = new Set();
    let dynamic_registered = false;
    const memories = new Map();
    const memoryFor = (agent) => {
        const name = agent ?? bridge.defaultAgentName() ?? 'default';
        const k = String(name).toLowerCase();
        let m = memories.get(k);
        if (!m) {
            const dataDir = bridge.store?.dir ? path.dirname(bridge.store.dir) : path.join(path.dirname(path.resolve(process.argv[1] ?? 'mcp/server.js')), 'data');
            m = new MemoryManager({ bot: name, dataDir });
            memories.set(k, m);
        }
        return { name, memory: m };
    };

    // (zero-LLM idle reflexes) every tool call tells the reflex loop the agent is driving the bot, so a
    // running idle wander yields and the idle clock restarts. Read-only/listening tools are ignored by the loop.
    const track = (name, handler) => async (args) => {
        if (!reflex) return handler(args);
        try { reflex.onToolStart(name, args ?? {}); } catch { /* reflexes never break a tool */ }
        try {
            return await handler(args);
        } finally {
            try { reflex.onToolEnd(name, args ?? {}); } catch { /* ignore */ }
        }
    };

    const register = (name, config, handler) => {
        if (registered.has(name)) return false;
        registered.add(name);
        server.registerTool(name, config, safe(track(name, handler)));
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
                // Typed tools must address a NON-default bot too, or a second bot is unreachable.
                const inputSchema = 'agent' in tool.inputSchema ? tool.inputSchema : { ...tool.inputSchema, agent: agentParam };
                const added_one = register(tool.name, {
                    description: tool.description,
                    inputSchema,
                    annotations: tool.annotations,
                }, async (args) => {
                    const { agent: target_agent, ...params } = args ?? {};
                    const target = target_agent ?? bridge.defaultAgentName() ?? agent;
                    const res = await bridge.runCommand(target, tool.name, params);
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

    register('get_bot_memory', {
        description: 'A bot\'s persistent memory: personality, current task with steps/done flags, notes, last command and events. Survives disconnects, death and restarts; start_bot hands it back as saved_profile.',
        inputSchema: { agent: agentParam },
        annotations: { readOnlyHint: true },
    }, async ({ agent }) => {
        const res = bridge.getBotMemory(agent);
        return res.error ? err(res.error) : ok(res);
    });

    register('set_bot_task', {
        description: 'Give a bot a persistent task (survives restarts): title/goal plus counted steps. clear:true removes it.',
        inputSchema: {
            agent: agentParam,
            title: z.string().optional(),
            goal: z.string().optional(),
            steps: z.array(z.union([z.string(), z.object({ label: z.string(), done: z.boolean().optional(), note: z.string().optional() })])).optional(),
            clear: z.boolean().optional(),
        },
        annotations: {},
    }, async ({ agent, title, goal, steps, clear }) => {
        const res = bridge.setBotTask(agent, { title, goal, steps, clear });
        return res.error ? err(res.error) : ok(res);
    });

    register('complete_bot_step', {
        description: 'Mark one step of a bot\'s persistent task done (0-based index or exact label), with an optional note of what actually happened.',
        inputSchema: {
            agent: agentParam,
            step_index: z.number().int().nonnegative().optional(),
            step_label: z.string().optional(),
            note: z.string().optional(),
        },
        annotations: {},
    }, async ({ agent, step_index, step_label, note }) => {
        const res = bridge.completeBotStep(agent, step_index ?? step_label, note);
        return res.error ? err(res.error) : ok(res);
    });

    register('set_bot_profile', {
        description: 'Set a bot\'s persistent personality and/or append a memory note.',
        inputSchema: {
            agent: agentParam,
            personality: z.union([z.string(), z.object({ summary: z.string().optional(), traits: z.array(z.string()).optional() })]).optional(),
            note: z.string().optional(),
        },
        annotations: {},
    }, async ({ agent, personality, note }) => {
        const res = bridge.setBotProfile(agent, personality, note);
        return res.error ? err(res.error) : ok(res);
    });

    register('inbox', {
        description: 'Attributed per-bot inbox: player chat from the game log tail, bot-to-bot messages, bot speech. Noise excluded unless include_noise. Reading marks read. '
            + 'Player chat entries carry channel ("public" | "whisper"), routed_to (whisper: the recipient; public: the bots it names, or every bot in game when it names none), heard_by and addressed. Filtering by agent uses routed_to.',
        inputSchema: { agent: agentParam, unread_only: z.boolean().optional(), include_noise: z.boolean().optional() },
        annotations: { readOnlyHint: true },
    }, async ({ agent, unread_only, include_noise }) => ok(bridge.getInbox(agent, { unread_only, include_noise })));

    register('bot_events', {
        description: 'Recent bot events: bot_died, bot_damaged (with possible_sources), bot_disconnected (decoded reason), player_chat (a player message arrived; see wait_for_chat / inbox).',
        inputSchema: { agent: agentParam, limit: z.number().int().positive().optional() },
        annotations: { readOnlyHint: true },
    }, async ({ agent, limit }) => ok(bridge.getEvents(agent, limit ?? 50)));

    register('wait_for_chat', {
        description: 'Wait for the next player chat from Minecraft (public or whisper) and return it — the way to listen to players without polling. '
            + 'Returns as soon as there is unread player chat (for one bot when agent is given, routed by name/whisper), or {timed_out:true} after timeout_ms. '
            + 'Chat is never auto-acted on by this server: you read it here and decide what the bots do.',
        inputSchema: {
            agent: agentParam,
            timeout_ms: z.number().int().nonnegative().max(55000).optional().describe('Max wait in ms (default 50000, under typical MCP host request timeouts).'),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, timeout_ms }) => ok(await bridge.waitForChat(agent, timeout_ms ?? 50000)));

    if (brain) {
        register('brain_status', {
            description: 'The built-in brain loop (T21): every player chat message goes to a fast model that fires the first action at once and replies in chat, then a planner refines multi-step work while the bot acts. Shows models, cost, current plans and recent reflex timings.',
            inputSchema: {},
            annotations: { readOnlyHint: true },
        }, async () => ok(brain.status()));
        register('set_brain', {
            description: 'Turn the built-in brain loop on/off or change its models (OpenAI-compatible ids, e.g. OpenRouter "google/gemini-3.1-flash-lite"). Turn it off if you (the host) want to drive the bots yourself.',
            inputSchema: { on: z.boolean().optional(), reflex_model: z.string().optional(), planner_model: z.string().optional() },
            annotations: { openWorldHint: true },
        }, async (args) => ok(brain.configure(args ?? {})));
    }

    register('set_chat_watch', {
        description: 'Toggle the MCP-side in-game reflexes (currently only: a bot hit by a human steps away from them). Player chat is NOT acted on automatically any more — read it with wait_for_chat / inbox and decide.',
        inputSchema: { on: z.boolean() },
        annotations: { openWorldHint: true },
    }, async ({ on }) => ok(bridge.setChatWatch(on)));

    register('run_async', {
        description: 'Start a bot command WITHOUT waiting: returns job_id immediately; poll job_status. outcome="unreached" when the bot never arrived.',
        inputSchema: {
            agent: agentParam,
            name: z.string().min(1),
            params: z.record(z.string(), z.unknown()).optional(),
            timeout_ms: z.number().int().nonnegative().optional(),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, name, params, timeout_ms }) => ok(bridge.startJob(agent, name, params ?? {}, timeout_ms === undefined ? {} : { timeout_ms })));

    register('job_status', {
        description: 'Poll an async job: status + outcome + result/error.',
        inputSchema: { id: z.string().min(1) },
        annotations: { readOnlyHint: true },
    }, async ({ id }) => {
        const job = bridge.jobStatus(id);
        return job.error && !job.name ? err(job.error) : ok(job);
    });

    register('list_jobs', {
        description: 'All async jobs this bridge started, optionally for one bot.',
        inputSchema: { agent: agentParam },
        annotations: { readOnlyHint: true },
    }, async ({ agent }) => ok(bridge.listJobs(agent)));

    register('run_parallel', {
        description: 'Launch several commands on several bots TRULY at once: every command emitted before any awaited; each returns its own job_id.',
        inputSchema: {
            items: z.array(z.object({
                agent: z.string().optional(),
                name: z.string().min(1),
                params: z.record(z.string(), z.unknown()).optional(),
                timeout_ms: z.number().int().nonnegative().optional(),
            })).min(1),
        },
        annotations: { openWorldHint: true },
    }, async ({ items }) => ok(bridge.runParallel(items)));

    register('message_bot', {
        description: 'Bot-to-bot message through the sending bot\'s own !messageBot (recipient "*" = all other bots). Recorded in both inboxes.',
        inputSchema: {
            from_agent: agentParam.describe('The sending bot.'),
            recipient: z.string().min(1),
            message: z.string().min(1),
            interrupt: z.boolean().optional(),
        },
        annotations: { openWorldHint: true },
    }, async ({ from_agent, recipient, message, interrupt }) => {
        const res = await bridge.messageBot(from_agent, recipient, message, interrupt ?? false);
        return res.error ? err(res.error) : ok(res);
    });

    register('build_house', {
        description: 'Build a small wooden house (5x5, door, crafting table, furnace) BLOCK BY BLOCK like a player: gathers wood, crafts, places each block by hand and reads it back. No cheats, no /fill. Pass background:true to run asynchronously so wait_for_chat can stay responsive and cancel_job can interrupt it.',
        inputSchema: {
            agent: agentParam,
            player: z.string().optional().describe('Build next to this player (3 blocks east). Default: next to the bot.'),
            wood: z.enum(['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry']).optional(),
            furnace: z.boolean().optional(),
            background: z.boolean().optional().describe('Run in background and return job id immediately so chat remains interruptible.'),
        },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async (args) => {
        const { agent, background, ...opts } = args ?? {};
        if (background) {
            const job = bridge.startBuildHouseJob(agent, opts);
            return job.error ? err(job.error) : ok(job);
        }
        const res = await bridge.buildHouse(agent, opts);
        return res.error ? err(res.error) : ok(res);
    });

    register('cancel_job', {
        description: 'Cancel a running background job by id or for an agent, and send stop to the bot.',
        inputSchema: {
            id: z.string().optional(),
            agent: agentParam,
        },
        annotations: { destructiveHint: true },
    }, async ({ id, agent }) => ok(await bridge.cancelJob({ id, agent })));

    register('break_block', {
        description: 'Break the exact block at integer coordinates (x, y, z) using the best tool in inventory, then verify the block actually broke.',
        inputSchema: {
            agent: agentParam,
            x: z.number().int(),
            y: z.number().int(),
            z: z.number().int(),
            timeout_ms: z.number().int().positive().optional(),
        },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async ({ agent, x, y, z, timeout_ms }) => {
        const res = await bridge.breakBlock(agent, x, y, z, timeout_ms ?? 30000);
        return res.error && !res.broken ? ok(res) : ok(res);
    });

    register('enter_building', {
        description: 'Walk through doors to an interior coordinate (x, y, z) with closeness 0 and verify indoors status and final distance honestly.',
        inputSchema: {
            agent: agentParam,
            x: z.number().int(),
            y: z.number().int(),
            z: z.number().int(),
            timeout_ms: z.number().int().positive().optional(),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, x, y, z, timeout_ms }) => {
        const res = await bridge.enterBuilding(agent, x, y, z, timeout_ms ?? 30000);
        return res.error && !res.entered ? err(res.error) : ok(res);
    });

    register('remember', {
        description: 'Persist a durable memory (place, rule, player fact, goal, completed_deed) for a bot across sessions and harnesses.',
        inputSchema: {
            agent: agentParam,
            category: z.enum(['player', 'place', 'rule', 'goal', 'completed_deed']),
            fact: z.string().min(1),
            key: z.string().optional(),
            coords: z.tuple([z.number(), z.number(), z.number()]).optional(),
            importance: z.enum(['core', 'minor']).optional(),
        },
        annotations: {},
    }, async ({ agent, category, fact, key, coords, importance }) => {
        const { name, memory } = memoryFor(agent);
        const coordText = coords ? ' [' + coords.map(v => Math.round(v)).join(',') + ']' : '';
        const textVal = (String(fact).trim() + coordText).slice(0, 200);
        const k = (key && key.trim()) ? key.trim() : defaultMemoryKey(category, textVal);
        const res = memory.semantic.write(category, k, textVal, { importance: importance ?? 'core' });
        return res.ok ? ok({ agent: name, saved: res.fact }) : err(res.error ?? 'failed to save memory');
    });

    register('recall_memory', {
        description: 'Retrieve persisted durable memories for a bot by optional query and/or category.',
        inputSchema: {
            agent: agentParam,
            query: z.string().optional(),
            category: z.enum(['player', 'place', 'rule', 'goal', 'completed_deed']).optional(),
            limit: z.number().int().positive().max(25).optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, query, category, limit }) => {
        const { name, memory } = memoryFor(agent);
        const k = limit ?? 8;
        const cats = category ? [category] : undefined;
        const facts = query && query.trim()
            ? memory.semantic.retrieveTopK(query.trim(), { k, ...(cats ? { categories: cats } : {}) })
            : memory.semantic.all().filter(f => !category || f.category === category).slice(-k);
        return ok({ agent: name, facts });
    });

    register('forget_memory', {
        description: 'Delete a persisted memory entry by key or id.',
        inputSchema: {
            agent: agentParam,
            key: z.string().optional(),
            id: z.string().optional(),
        },
        annotations: { destructiveHint: true },
    }, async ({ agent, key, id }) => {
        if (!key && !id) return err('Provide key or id to forget.');
        const { name, memory } = memoryFor(agent);
        const res = memory.semantic.apply({ op: 'forget', ...(key ? { key } : {}), ...(id ? { id } : {}) });
        return res.ok ? ok({ agent: name, forgotten: true, key: key ?? null, id: id ?? null }) : err(res.error ?? 'memory not found');
    });

    register('fill_blocks_safe', {
        description: 'fillBlocks that refuses any box containing a bot (that disconnected it before: /fill under its feet). move_out:true walks bots out and re-checks first.',
        inputSchema: {
            agent: agentParam,
            type: z.string().min(1),
            x1: z.number().int(), y1: z.number().int(), z1: z.number().int(),
            x2: z.number().int(), y2: z.number().int(), z2: z.number().int(),
            move_out: z.boolean().optional(),
        },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async (args) => {
        const { agent, move_out, ...params } = args ?? {};
        const res = await bridge.fillBlocksSafe(agent, params, { move_out: !!move_out });
        return res.error ? err(res.error) : ok(res);
    });

    register('get_vision', {
        description: 'Real surface profile: heights grid + verdict (flat/sloped/mountain/cliff) from scanBlocks bands, plus block under feet verified two ways.',
        inputSchema: {
            agent: agentParam,
            radius: z.number().int().min(2).max(12).optional(),
            half_height: z.number().int().min(4).max(32).optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, radius, half_height }) => {
        const res = await bridge.getVision(agent, { radius, half_height });
        return res.error ? err(res.error) : ok(res);
    });

    register('collect_verified', {
        description: 'Collect N and report the REAL inventory delta (before/after). exact=true only if exactly N gained.',
        inputSchema: { agent: agentParam, type: z.string().min(1), num: z.number().int().positive() },
        annotations: { openWorldHint: true },
    }, async ({ agent, type, num }) => {
        const res = await bridge.collectVerified(agent, type, num);
        return res.error && res.gained === undefined ? err(res.error) : ok(res);
    });

    register('build_plan', {
        description: 'Build by verified steps: each step runs then is checked (block_at/scan_count); first failed check ABORTS. Unchecked steps are "unverified", never done.',
        inputSchema: {
            agent: agentParam,
            title: z.string().optional(),
            goal: z.string().optional(),
            steps: z.array(z.object({
                label: z.string(),
                run: z.object({ name: z.string().min(1), params: z.record(z.string(), z.unknown()).optional() }),
                timeout_ms: z.number().int().nonnegative().optional(),
                check: z.union([
                    z.object({ type: z.literal('block_at'), x: z.number().int(), y: z.number().int(), z: z.number().int(), expect: z.string() }),
                    z.object({ type: z.literal('scan_count'), box: z.object({ x1: z.number().int(), y1: z.number().int(), z1: z.number().int(), x2: z.number().int(), y2: z.number().int(), z2: z.number().int() }), expect_block: z.string(), min: z.number().int().nonnegative().optional() }),
                ]).optional(),
            })).min(1),
        },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async ({ agent, title, goal, steps }) => {
        const res = await bridge.runBuildPlan(agent, { title, goal, steps });
        return res.error ? err(res.error) : ok(res);
    });

    register('equip_best_weapon', {
        description: 'Equip the best weapon carried (swords > axes > bow), or report fists-only honestly.',
        inputSchema: { agent: agentParam },
        annotations: { openWorldHint: true },
    }, async ({ agent }) => {
        const res = await bridge.equipBestWeapon(agent);
        return res.error ? err(res.error) : ok(res);
    });

    register('guard_player', {
        description: 'Guard a player: best weapon, combat modes on, follow (async job).',
        inputSchema: { agent: agentParam, player: z.string().min(1) },
        annotations: { openWorldHint: true },
    }, async ({ agent, player }) => ok(await bridge.guardPlayer(agent, player)));

    register('harden_bot', {
        description: 'Switch self_preservation + self_defense ON for a bot.',
        inputSchema: { agent: agentParam },
        annotations: { openWorldHint: true },
    }, async ({ agent }) => ok(await bridge.hardenBot(agent)));

    register('flee_from', {
        description: 'Flee AWAY from a threat {x,y,z} or {player}: destination computed opposite the threat.',
        inputSchema: { agent: agentParam, x: z.number().optional(), y: z.number().optional(), z: z.number().optional(), player: z.string().optional() },
        annotations: { openWorldHint: true },
    }, async ({ agent, x, y, z, player }) => {
        const res = await bridge.fleeFrom(agent, player ? { player } : { x, y, z });
        return res.error ? err(res.error) : ok(res);
    });

    register('wander', {
        description: 'Wander job (bot command !wander): casual walking to pass the time — strolls, circles and curves, look-arounds, an occasional jump or crouch; stays in the radius and never breaks or places blocks.',
        inputSchema: { agent: agentParam, radius: z.number().int().positive().optional(), seconds: z.number().int().positive().optional() },
        annotations: { openWorldHint: true },
    }, async ({ agent, radius, seconds }) => ok(bridge.startWander(agent, { radius, seconds })));

    register('dance', {
        description: 'Dance job (bot command !dance): what a player does to dance: crouch spam ("shifting") + clicks at the air, hops around, spins, facing the nearest player. style: mix (default) | shift (perreo) | jump | spin.',
        inputSchema: { agent: agentParam, seconds: z.number().int().positive().optional(), style: z.enum(['mix', 'shift', 'jump', 'spin']).optional() },
        annotations: { openWorldHint: true },
    }, async ({ agent, seconds, style }) => ok(bridge.startDance(agent, { seconds, style })));

    register('stop_wander', {
        description: 'Stop wander/dance for a bot and stop its current action.',
        inputSchema: { agent: agentParam },
        annotations: { openWorldHint: true },
    }, async ({ agent }) => ok(await bridge.stopWander(agent)));

    register('set_idle_wander', {
        description: 'Persistently: when idle with no task, wander on its own instead of standing frozen.',
        inputSchema: { agent: agentParam, on: z.boolean() },
        annotations: { openWorldHint: true },
    }, async ({ agent, on }) => {
        const res = bridge.setIdleWander(agent, on);
        return res.error ? err(res.error) : ok(res);
    });

    register('fight_match', {
        description: 'Two bots fight for real: approach, both attack(player) in the SAME tick, health+positions sampled over time. Reports both_damaged/concurrent honestly.',
        inputSchema: { agent_a: z.string().min(1), agent_b: z.string().min(1), timeout_ms: z.number().int().positive().optional() },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async ({ agent_a, agent_b, timeout_ms }) => {
        const res = await bridge.fightMatch(agent_a, agent_b, { timeout_ms });
        return res.error ? err(res.error) : ok(res);
    });

    register('stop_agent', {
        description: 'Stop ONE bot by name; other bots keep playing.',
        inputSchema: { agent: agentParam },
        annotations: { destructiveHint: true },
    }, async ({ agent }) => {
        const res = await bridge.stopAgent(agent);
        return res.error ? err(res.error) : ok(res);
    });

    register('run_command', {
        description: 'Run any bot command by name with structured params (the generic fallback; prefer the per-command tools like stats or collectBlocks when they are listed). '
            + 'Wait for this to return: actions such as collecting or crafting take as long as they take in game.',
        inputSchema: {
            agent: agentParam,
            name: z.string().min(1).describe('Command name without "!", e.g. "collectBlocks".'),
            params: z.record(z.string(), z.unknown()).optional().describe('Command params by name, e.g. {"type": "oak_log", "num": 10} for collectBlocks.'),
            timeout_ms: z.number().int().nonnegative().optional().describe('Max wait in ms (default 55000, under typical MCP host request timeouts; 0 waits indefinitely and the host may time out first). The action keeps running in game after a timeout — follow up with bot_status/get_state.'),
            background: z.boolean().optional().describe('Run asynchronously and return job id immediately so chat remains interruptible.'),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, name, params, timeout_ms, background }) => {
        if (background) {
            return ok(bridge.startJob(agent, name, params ?? {}, timeout_ms === undefined ? {} : { timeout_ms }));
        }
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
        storeDir: process.env.MINDCRAFT_BOT_STORE_DIR
            ?? path.join(path.dirname(path.resolve(process.argv[1])), 'data', 'bots'),
    });
    // (T47) MINDCRAFT_BRAIN=0/false/off/no: agent-agnostic mode. The built-in Brain is never
    // instantiated (no listeners, no lease, no autonomous chat); MCP tools stay fully available.
    const mode = resolveServerMode(process.env);
    const brain = mode.brainEnabled
        ? brainFromEnv(bridge, path.resolve(path.dirname(path.resolve(process.argv[1])), '..'), process.env)
        : null;
    if (!brain) console.error(`mindcraft-mcp mode: ${mode.mode} - ${describeServerCapabilities(mode)}`);
    console.error(brain ? `mindcraft-mcp brain: ${brain.enabled ? 'on' : 'off'} (reflex ${brain.reflex_model}, planner ${brain.planner_model}${brain.api_key ? '' : ', no API key found'})` : 'mindcraft-mcp brain: off (not instantiated)');
    if (brain?.enabled) bridge.setChatWatch(false); // the brain decides how to react to hits; no blind flee reflex
    // (T19) bots already running (started by another MCP instance, or before a restart): attach at once, and
    // keep looking every 5 s while not connected, so chat and game events reach this instance without a tool call
    const attach = () => { if (!bridge.socket?.connected) bridge._ensureConnected(1500).catch(() => {}); };
    attach();
    setInterval(attach, 5000).unref?.();
    if (brain?.enabled) brain.holdsLease(); // first instance up takes the brain lease; later ones only observe
    // Zero-LLM idle wander + anti-drowning for agent-agnostic mode (MINDCRAFT_BRAIN=0). MCP_IDLE_WANDER=0 opts out
    // of the wander; MCP_ANTI_DROWN=0 opts out of the drowning rescue; MCP_IDLE_REFLEX=1 forces it on with the brain.
    const reflexCfg = resolveReflexConfig(process.env, mode.brainEnabled);
    const reflex = reflexCfg.enabled ? new IdleReflexLoop(bridge, reflexCfg) : null;
    if (reflex?.start()) console.error('mindcraft-mcp reflexes: on (zero LLM) - idle wander ' + (reflexCfg.wanderEnabled ? 'on' : 'off') + ', anti-drowning ' + (reflexCfg.drownEnabled ? 'on' : 'off'));
    const { server } = createServer(bridge, { brain, reflex });
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error('mindcraft-mcp running on stdio (no API keys needed)');

    let closing = false;
    const shutdown = async () => {
        if (closing) return;
        closing = true;
        try { reflex?.stop(); } catch { /* already stopped */ }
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
