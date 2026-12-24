import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import path from 'node:path';
import { commandsToToolSchemas } from '../schemas/tools.js';
import { MemoryManager } from '../memory/index.js';
import { defaultMemoryKey } from '../brain/thinking.js';

type ScenarioName = 'general' | 'combat' | 'building';
type ToolGroup = 'core' | 'combat' | 'building' | 'vision' | 'dynamic';

const text = (value: any) => ({ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) });
const ok = (data: any) => (data && typeof data === 'object' ? { content: [text(data)], structuredContent: data } : { content: [text(data)] });
const err = (message: any) => ({ content: [text(String(message))], isError: true });
const safe = (fn: any) => async (args: any) => {
    try {
        return await fn(args ?? {});
    }
    catch (e: any) {
        return err(e?.message ?? String(e));
    }
};

const agentParam = z.string().optional().describe('Bot name (optional if one bot).');

const COMBAT_HIDDEN_DYNAMIC = new Set([
    'placeBlockAt', 'fillBlocks', 'scanBlocks', 'craftRecipe', 'smeltItem',
    'putInChest', 'takeFromChest', 'viewChest', 'discard', 'sow', 'till',
]);

export function createServer(bridge: any, { brain = null, reflex = null }: any = {}) {
    const server = new McpServer({ name: 'mindcraft-mcp', version: '0.1.0' });
    const registered = new Set<string>();
    const handles = new Map<string, { group: ToolGroup; tool: any }>();
    let dynamic_registered = false;
    let activeScenario: ScenarioName = 'general';
    const visionEnabled = () => (bridge?.env?.MCP_VISION ?? process.env.MCP_VISION) !== '0';

    const memories = new Map<string, MemoryManager>();
    const memoryFor = (agent: any) => {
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

    const track = (name: any, handler: any) => async (args: any) => {
        if (!reflex)
            return handler(args);
        try {
            reflex.onToolStart(name, args ?? {});
        }
        catch { }
        try {
            return await handler(args);
        }
        finally {
            try {
                reflex.onToolEnd(name, args ?? {});
            }
            catch { }
        }
    };

    const wantEnabled = (name: string, group: ToolGroup, scenario: ScenarioName): boolean => {
        if (group === 'core') return true;
        if (group === 'combat') return scenario === 'combat' || scenario === 'general';
        if (group === 'building') return scenario === 'building' || scenario === 'general';
        if (group === 'vision') return visionEnabled() && scenario !== 'combat';
        if (group === 'dynamic') return scenario !== 'combat' || !COMBAT_HIDDEN_DYNAMIC.has(name);
        return true;
    };

    const applyScenario = (scenario: ScenarioName, notify = true) => {
        activeScenario = scenario;
        let changed = false;
        const enabledTools: string[] = [];
        const disabledTools: string[] = [];
        for (const [name, entry] of handles.entries()) {
            const want = wantEnabled(name, entry.group, scenario);
            const cur = entry.tool?.enabled !== false;
            if (want !== cur) {
                try {
                    if (want) entry.tool?.enable?.();
                    else entry.tool?.disable?.();
                    changed = true;
                }
                catch { }
            }
            if (want) enabledTools.push(name);
            else disabledTools.push(name);
        }
        if (notify && changed) {
            try {
                server.sendToolListChanged();
            }
            catch { }
        }
        return { scenario: activeScenario, changed, enabled_count: enabledTools.length, disabled_count: disabledTools.length, enabled_tools: enabledTools };
    };

    const register = (name: string, config: any, handler: any, group: ToolGroup = 'core') => {
        if (registered.has(name))
            return false;
        registered.add(name);
        const tool = server.registerTool(name, config, safe(track(name, handler)));
        handles.set(name, { group, tool });
        if (!wantEnabled(name, group, activeScenario)) {
            try { tool?.disable?.(); } catch { }
        }
        return true;
    };

    if (typeof bridge?.onScenarioChange === 'function') {
        bridge.onScenarioChange((scenario: string) => {
            if (scenario === 'combat' || scenario === 'building' || scenario === 'general') {
                applyScenario(scenario, true);
            }
        });
    }

    async function registerDynamicTools() {
        if (dynamic_registered)
            return false;
        try {
            const agent = bridge.defaultAgentName() ?? (await bridge.listAgents()).find((a: any) => a.in_game)?.name;
            if (!agent)
                return false;
            const spec = await bridge.getCommands(agent);
            if (!Array.isArray(spec))
                return false;
            let added = false;
            for (const tool of commandsToToolSchemas(spec)) {
                const inputSchema = 'agent' in tool.inputSchema ? tool.inputSchema : { ...tool.inputSchema, agent: agentParam };
                const added_one = register(tool.name, {
                    description: tool.description,
                    inputSchema,
                    annotations: tool.annotations,
                }, async (args: any) => {
                    const { agent: target_agent, ...params } = args ?? {};
                    const target = target_agent ?? bridge.defaultAgentName() ?? agent;
                    const res = await bridge.runCommand(target, tool.name, params);
                    return res.error ? err(res.error) : ok({ result: res.result });
                }, 'dynamic');
                added = added || added_one;
            }
            dynamic_registered = added;
            if (added) {
                try {
                    server.sendToolListChanged();
                }
                catch { }
            }
            return added;
        }
        catch {
            return false;
        }
    }

    register('start_bot', {
        description: 'Start or reuse the Minecraft bot and join a LAN world ("Open to LAN" host:port). Call with no args if address is unknown.',
        inputSchema: {
            lan_address: z.string().optional().describe('LAN host:port from Open to LAN.'),
            host: z.string().optional().describe('Server host (needs port).'),
            port: z.number().int().optional().describe('Server port.'),
            username: z.string().optional().describe('Bot username (default "andy").'),
            auth: z.enum(['offline', 'microsoft']).optional(),
            minecraft_version: z.string().optional(),
            include_profile: z.boolean().optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    }, async (args: any) => {
        const res = await bridge.startBot(args);
        if (res.status === 'needs_input')
            return { content: [text(res.needs_input.question)], structuredContent: res };
        if (res.status === 'error')
            return err(res.error);
        await registerDynamicTools();
        return ok(res);
    }, 'core');

    register('bot_status', {
        description: 'Bot process and in-game status plus compact log tail (pass full_log:true for full buffer).',
        inputSchema: {
            full_log: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ full_log }: any = {}) => {
        let agents = [];
        try {
            agents = await bridge.listAgents();
        }
        catch { }
        const st = bridge.status({ full_log: Boolean(full_log) });
        return ok({ ...st, agents: st.agents?.length ? st.agents : agents });
    }, 'core');

    register('stop_bot', {
        description: 'Stop the bot and any spawned process.',
        inputSchema: {},
        annotations: { destructiveHint: true, openWorldHint: false },
    }, async () => ok(await bridge.stopBot()), 'core');

    register('stop_agent', {
        description: 'Stop one bot by name; others keep playing.',
        inputSchema: { agent: agentParam },
        annotations: { destructiveHint: true },
    }, async ({ agent }: any) => {
        const res = await bridge.stopAgent(agent);
        return res.error ? err(res.error) : ok(res);
    }, 'core');

    register('list_agents', {
        description: 'List known bots and in-game status.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async () => ok({ agents: await bridge.listAgents(), default_agent: bridge.defaultAgentName() }), 'core');

    register('get_state', {
        description: 'Bot position, health, hunger, inventory, nearby entities/blocks, nearest_place, and current action.',
        inputSchema: {
            agent: agentParam,
            include_modes: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ agent, include_modes }: any) => {
        const state = await bridge.getState(agent, 2500, { include_modes: Boolean(include_modes) });
        return state?.error ? err(state.error) : ok(state);
    }, 'core');

    register('get_history', {
        description: 'Bot recent turns and history (debug).',
        inputSchema: { agent: agentParam },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ agent }: any) => {
        const res = await bridge.getHistory(agent);
        return res?.error ? err(res.error) : ok(res);
    }, 'core');

    register('send_chat', {
        description: 'Send a player chat message to the bot.',
        inputSchema: {
            agent: agentParam,
            message: z.string().min(1),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, message }: any) => {
        const res = await bridge.sendChat(agent, message);
        return res.error ? err(res.error) : ok(res);
    }, 'core');

    register('set_mode', {
        description: 'Toggle a bot behavior mode (e.g. self_preservation, self_defense, item_collecting).',
        inputSchema: {
            agent: agentParam,
            mode_name: z.string().min(1),
            on: z.boolean(),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, mode_name, on }: any) => {
        const res = await bridge.setMode(agent, mode_name, on);
        return res?.error ? err(res.error) : ok(res);
    }, 'core');

    register('get_bot_memory', {
        description: 'Bot persistent profile, task, notes, and events (compact by default; full:true for complete dump).',
        inputSchema: {
            agent: agentParam,
            full: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, full }: any) => {
        const res = bridge.getBotMemory(agent, { full: Boolean(full) });
        return res.error ? err(res.error) : ok(res);
    }, 'core');

    register('wait_for_chat', {
        description: 'Wait for player chat or urgent lifecycle/combat event (wakes immediately on hurt/death with compact payload).',
        inputSchema: {
            agent: agentParam,
            timeout_ms: z.number().int().nonnegative().max(55000).optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, timeout_ms }: any) => {
        const res = await bridge.waitForChat(agent, timeout_ms ?? 50000);
        if (!res?.woken_by_event && activeScenario === 'combat') {
            applyScenario('general', true);
        }
        return ok(res);
    }, 'core');

    register('set_scenario', {
        description: 'Switch active tool scenario (general | combat | building) to trim tool schemas for the current situation.',
        inputSchema: {
            scenario: z.enum(['general', 'combat', 'building']),
        },
        annotations: {},
    }, async ({ scenario }: any) => ok(applyScenario(scenario, true)), 'core');

    if (brain) {
        register('brain_status', {
            description: 'Built-in brain status, models, cost, and timings.',
            inputSchema: {},
            annotations: { readOnlyHint: true },
        }, async () => ok(brain.status()), 'core');

        register('set_brain', {
            description: 'Toggle built-in brain loop or update its models.',
            inputSchema: { on: z.boolean().optional(), reflex_model: z.string().optional(), planner_model: z.string().optional() },
            annotations: { openWorldHint: true },
        }, async (args: any) => ok(brain.configure(args ?? {})), 'core');
    }

    register('job_status', {
        description: 'Poll an async job status and result.',
        inputSchema: { id: z.string().min(1) },
        annotations: { readOnlyHint: true },
    }, async ({ id }: any) => {
        const job = bridge.jobStatus(id);
        return job.error && !job.name ? err(job.error) : ok(job);
    }, 'core');

    register('cancel_job', {
        description: 'Cancel a background job by id or agent and stop the bot.',
        inputSchema: {
            id: z.string().optional(),
            agent: agentParam,
        },
        annotations: { destructiveHint: true },
    }, async ({ id, agent }: any) => ok(await bridge.cancelJob({ id, agent })), 'core');

    register('remember', {
        description: 'Save a tiered memory (permanent|month|day|hour|minute|ephemeral) for a bot.',
        inputSchema: {
            agent: agentParam,
            category: z.enum(['player', 'place', 'rule', 'goal', 'completed_deed']),
            fact: z.string().min(1),
            key: z.string().optional(),
            id: z.string().optional(),
            coords: z.tuple([z.number(), z.number(), z.number()]).optional(),
            importance: z.enum(['core', 'minor']).optional(),
            tier: z.enum(['permanent', 'month', 'day', 'hour', 'minute', 'ephemeral']).optional(),
            ttl_ms: z.number().int().positive().optional(),
            resolved: z.boolean().optional(),
        },
        annotations: {},
    }, async ({ agent, category, fact, key, id, coords, importance, tier, ttl_ms, resolved }: any) => {
        const { name, memory } = memoryFor(agent);
        const coordText = coords ? ' [' + coords.map((v: any) => Math.round(v)).join(',') + ']' : '';
        const textVal = (String(fact).trim() + coordText).slice(0, 200);
        const k = (key && key.trim()) ? key.trim() : defaultMemoryKey(category, textVal);
        const res = memory.semantic.write(category, k, textVal, {
            ...(id ? { id } : {}),
            importance: importance ?? (tier && tier !== 'permanent' ? 'minor' : 'core'),
            ...(tier ? { tier } : {}),
            ...(ttl_ms !== undefined ? { ttl_ms } : {}),
            ...(resolved !== undefined ? { resolved } : {}),
        });
        return res.ok ? ok({ agent: name, saved: res.fact, ...(res.removed ? { removed: res.removed } : {}) }) : err(res.error ?? 'failed to save memory');
    }, 'core');

    register('recall_memory', {
        description: 'Recall persisted bot memories by query, category, or tier.',
        inputSchema: {
            agent: agentParam,
            query: z.string().optional(),
            category: z.enum(['player', 'place', 'rule', 'goal', 'completed_deed']).optional(),
            tiers: z.array(z.enum(['permanent', 'month', 'day', 'hour', 'minute', 'ephemeral'])).optional(),
            min_tier: z.enum(['permanent', 'month', 'day', 'hour', 'minute', 'ephemeral']).optional(),
            limit: z.number().int().positive().max(25).optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, query, category, tiers, min_tier, limit }: any) => {
        const { name, memory } = memoryFor(agent);
        const facts = memory.recall({
            ...(query ? { query } : {}),
            ...(category ? { categories: [category] } : {}),
            ...(tiers ? { tiers } : {}),
            ...(min_tier ? { minTier: min_tier } : {}),
            limit: limit ?? 8,
        });
        return ok({ agent: name, facts });
    }, 'core');

    register('forget_memory', {
        description: 'Delete a bot memory by key or id.',
        inputSchema: {
            agent: agentParam,
            key: z.string().optional(),
            id: z.string().optional(),
        },
        annotations: { destructiveHint: true },
    }, async ({ agent, key, id }: any) => {
        if (!key && !id)
            return err('Provide key or id to forget.');
        const { name, memory } = memoryFor(agent);
        const res = memory.semantic.apply({ op: 'forget', ...(key ? { key } : {}), ...(id ? { id } : {}) });
        return res.ok ? ok({ agent: name, forgotten: true, key: key ?? null, id: id ?? null }) : err(res.error ?? 'memory not found');
    }, 'core');

    register('run_command', {
        description: 'Run any bot command by name with structured params (pass background:true for async job).',
        inputSchema: {
            agent: agentParam,
            name: z.string().min(1),
            params: z.record(z.string(), z.unknown()).optional(),
            timeout_ms: z.number().int().nonnegative().optional(),
            background: z.boolean().optional(),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, name, params, timeout_ms, background }: any) => {
        if (background) {
            return ok(bridge.startJob(agent, name, params ?? {}, timeout_ms === undefined ? {} : { timeout_ms }));
        }
        const res = await bridge.runCommand(agent, name, params ?? {}, timeout_ms === undefined ? {} : { timeout_ms });
        return res.error ? err(res.error) : ok({ result: res.result });
    }, 'core');

    register('equip_best_weapon', {
        description: 'Equip best weapon carried (swords > axes > bow).',
        inputSchema: { agent: agentParam },
        annotations: { openWorldHint: true },
    }, async ({ agent }: any) => {
        const res = await bridge.equipBestWeapon(agent);
        return res.error ? err(res.error) : ok(res);
    }, 'combat');

    register('guard_player', {
        description: 'Guard a player with best weapon and combat modes on.',
        inputSchema: { agent: agentParam, player: z.string().min(1) },
        annotations: { openWorldHint: true },
    }, async ({ agent, player }: any) => ok(await bridge.guardPlayer(agent, player)), 'combat');

    register('flee_from', {
        description: 'Evade away from threat {x,y,z} or {player} onto dry ground without digging.',
        inputSchema: { agent: agentParam, x: z.number().optional(), y: z.number().optional(), z: z.number().optional(), player: z.string().optional() },
        annotations: { openWorldHint: true },
    }, async ({ agent, x, y, z, player }: any) => {
        const res = await bridge.fleeFrom(agent, player ? { player } : { x, y, z });
        return res.error ? err(res.error) : ok(res);
    }, 'combat');

    const vec3Schema = z.tuple([z.number().int(), z.number().int(), z.number().int()]);
    const planOpSchema = z.discriminatedUnion('op', [
        z.object({ op: z.literal('fill'), from: vec3Schema, to: vec3Schema, block: z.string().min(1), hollow: z.boolean().optional() }),
        z.object({ op: z.literal('clear'), from: vec3Schema, to: vec3Schema }),
        z.object({ op: z.literal('excavate'), from: vec3Schema, to: vec3Schema }),
        z.object({
            op: z.literal('box'),
            from: vec3Schema,
            to: vec3Schema,
            wall: z.string().min(1),
            floor: z.string().min(1).optional(),
            roof: z.string().min(1).optional(),
            doorway: z.object({
                side: z.enum(['north', 'south', 'east', 'west']),
                offset: z.number().int().optional(),
                width: z.number().int().positive().optional(),
                height: z.number().int().positive().optional(),
            }).optional(),
        }),
        z.object({
            op: z.literal('blocks'),
            blocks: z.array(z.object({ x: z.number().int(), y: z.number().int(), z: z.number().int(), block: z.string().min(1) })).min(1),
        }),
    ]);

    register('save_plan', {
        description: 'Save a building/excavation blueprint on disk for 0-token local execution via execute_plan.',
        inputSchema: {
            agent: agentParam,
            id: z.string().optional(),
            name: z.string().min(1),
            ops: z.array(planOpSchema).min(1),
            execute: z.boolean().optional(),
            background: z.boolean().optional(),
            mode: z.enum(['auto', 'creative', 'survival']).optional(),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, id, name, ops, execute, background, mode }: any) => {
        const saved = bridge.savePlan(agent, { id, name, ops });
        if (!execute) return ok(saved);
        if (background !== false) {
            const job = bridge.startExecutePlanJob(agent, saved.plan.id, { mode });
            return job.error ? err(job.error) : ok({ ...saved, job });
        }
        const execRes = await bridge.executePlan(agent, saved.plan.id, { mode });
        return execRes.error && !execRes.ok ? err(execRes.error) : ok({ ...saved, execution: execRes });
    }, 'building');

    register('execute_plan', {
        description: 'Execute a saved blueprint locally with 0 LLM tokens (interruptible via cancel_job).',
        inputSchema: {
            agent: agentParam,
            id: z.string().min(1),
            mode: z.enum(['auto', 'creative', 'survival']).optional(),
            resume: z.boolean().optional(),
            background: z.boolean().optional(),
        },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async ({ agent, id, mode, resume, background }: any) => {
        if (background !== false) {
            const job = bridge.startExecutePlanJob(agent, id, { mode, resume });
            return job.error ? err(job.error) : ok(job);
        }
        const res = await bridge.executePlan(agent, id, { mode, resume });
        return res.error && !res.ok ? err(res.error) : ok(res);
    }, 'building');

    register('list_plans', {
        description: 'List saved blueprints and progress.',
        inputSchema: {
            agent: agentParam,
            include_ops: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, include_ops }: any) => ok(bridge.listPlans(agent, { include_ops })), 'building');

    register('inspect_shelter', {
        description: 'Shape-agnostic 3D flood-fill from interior air (0 LLM tokens): returns enclosed, roof_holes, wall_openings, doors, and lighting.',
        inputSchema: {
            agent: agentParam,
            seed: vec3Schema.optional(),
            center: vec3Schema.optional(),
            radius: z.number().int().min(2).max(12).optional(),
            height: z.number().int().min(3).max(10).optional(),
            max_samples: z.number().int().min(1).max(50).optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, seed, center, radius, height, max_samples }: any) => {
        const res = await bridge.inspectShelter(agent, { seed, center, radius, height, max_samples });
        return res?.error ? err(res.error) : ok(res);
    }, 'building');

    register('break_block', {
        description: 'Break block at integer (x,y,z) with best tool and verify.',
        inputSchema: {
            agent: agentParam,
            x: z.number().int(),
            y: z.number().int(),
            z: z.number().int(),
            timeout_ms: z.number().int().positive().optional(),
        },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async ({ agent, x, y, z, timeout_ms }: any) => {
        const res = await bridge.breakBlock(agent, x, y, z, timeout_ms ?? 30000);
        return ok(res);
    }, 'building');

    register('enter_building', {
        description: 'Walk through doors to a walkable air spot near (x,y,z) without digging.',
        inputSchema: {
            agent: agentParam,
            x: z.number().int(),
            y: z.number().int(),
            z: z.number().int(),
            timeout_ms: z.number().int().positive().optional(),
            no_dig: z.boolean().optional(),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, x, y, z, timeout_ms, no_dig }: any) => {
        const res = await bridge.enterBuilding(agent, x, y, z, timeout_ms ?? 30000, { no_dig });
        return res.error && !res.entered ? err(res.error) : ok(res);
    }, 'building');

    register('take_screenshot', {
        description: 'On-demand compact first-person JPEG screenshot (vision-capable harnesses; disabled when MCP_VISION=0 or during combat).',
        inputSchema: {
            agent: agentParam,
            look_at: z.tuple([z.number(), z.number(), z.number()]).optional(),
            yaw: z.number().optional(),
            pitch: z.number().optional(),
            quality: z.number().min(0.2).max(0.95).optional(),
            include_image: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, look_at, yaw, pitch, quality, include_image }: any) => {
        const res = await bridge.takeScreenshot(agent, { look_at, yaw, pitch, quality });
        const attachImage = visionEnabled() && include_image !== false && Boolean(res?.ok && res?.base64);
        const meta: any = {
            ok: Boolean(res?.ok),
            agent: res?.agent ?? agent ?? null,
            pos: res?.pos ?? null,
            yaw: res?.yaw ?? null,
            pitch: res?.pitch ?? null,
            looking_at: res?.looking_at ?? null,
            indoors: res?.indoors,
            image_path: res?.image_path ?? null,
            image_bytes: res?.image_bytes ?? 0,
            vision_included: attachImage,
        };
        if (res?.error) meta.error = res.error;
        const content: any[] = [text(meta)];
        if (attachImage) {
            content.push({ type: 'image', data: res.base64, mimeType: res.mime_type ?? 'image/jpeg' });
        }
        return { content, structuredContent: meta };
    }, 'vision');

    registerDynamicTools().catch(() => { });
    return { server, registerDynamicTools, setScenario: (s: ScenarioName) => applyScenario(s, true), getScenario: () => activeScenario };
}
