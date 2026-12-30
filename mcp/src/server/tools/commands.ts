import { executeGoapPlan, planGoap } from '../../brain/goap.js';
import { z } from 'zod';
import { commandsToToolSchemas } from '../../schemas/tools.js';
import { agentParam, err, ok, type ToolContext } from './context.js';

const DYNAMIC_DESCRIPTION_OVERRIDES: Record<string, string> = {
    say: 'Send a brief, natural Minecraft chat message (non-interrupting; prefer send_chat in core).',
    goTo: 'Walk to a target. Pass target as {"player":"Name"} (or "Name"), {"block_loc":[x,y,z]} (or [x,y,z]), {"block_type":"oak_log"}, or {"entity_type":"cow"}. Optional closeness, no_dig. For "come here" requests set precise: true with a player target: the bot tracks the moving player and ends on safe dry ground at closeness 0 (their spot, default) or within closeness 1. Other movement keeps its usual distance.',
    follow: 'Follow a player or entity. Pass target as {"player":"Name"} (or "Name") and seconds (e.g. 60 or -1 for continuous).',
    stop: 'Stop the current movement or action immediately.',
    moveAway: 'Step away from current position by distance blocks (default 4).',
    attack: 'Attack a nearby entity. Pass target as {"entity_type":"zombie"} or {"entity_id":123}.',
    givePlayer: 'Give items to a player. Pass player_name and items as {"oak_log": 16, "stone_axe": 1} (or item_name + num).',
    putInChest: 'Deposit items into a nearby chest. Pass items as {"dirt": 1} (or item_name + num).',
    takeFromChest: 'Take items from a nearby chest. Pass items as {"oak_log": 8} (or item_name + num).',
    craftRecipe: 'Craft a recipe and verify inventory increased (returns error if ingredients are missing or craft produced 0 items).',
    collectBlocks: 'Gather blocks of a type and pick up drops safely on dry ground. Pass type (e.g. "oak_log") and num. Automatically prefers a nearby generator. For a player-designated generator or location use at: {block_loc:[x,y,z]}; one call mines the whole count there. Skips bridges and placed blocks unless allow_built: true, which requires the explicit permission of the player.',
};

const batchItemSchema = z.object({
    agent: z.string().min(1).describe('Target bot name.'),
    command: z.string().min(1).optional().describe('Command or high-level action (e.g. send_chat, goTo, follow, collectBlocks, craftRecipe, givePlayer, execute_plan, get_state).'),
    tool: z.string().min(1).optional().describe('Alias for command.'),
    params: z.record(z.string(), z.unknown()).optional(),
    timeout_ms: z.number().int().nonnegative().optional(),
    background: z.boolean().optional(),
});

async function runBatchItem(bridge: any, item: any) {
    const cmd = item.command ?? item.tool;
    if (!cmd) return { agent: item.agent, command: '', ok: false, error: 'Missing command or tool name.' };
    const params = item.params ?? {};
    try {
        if (cmd === 'execute_plan') {
            const planId = String(params.id ?? params.plan_id ?? '');
            if (!planId) return { agent: item.agent, command: cmd, ok: false, error: 'execute_plan requires params.id.' };
            if (item.background !== false) {
                const job = bridge.startExecutePlanJob(item.agent, planId, { mode: params.mode, resume: params.resume });
                return job?.error ? { agent: item.agent, command: cmd, ok: false, error: job.error } : { agent: item.agent, command: cmd, ok: true, job };
            }
            const res = await bridge.executePlan(item.agent, planId, { mode: params.mode, resume: params.resume });
            return { agent: item.agent, command: cmd, ok: Boolean(res?.ok), result: res, ...(res?.error ? { error: res.error } : {}) };
        }
        if (cmd === 'save_plan') {
            const saved = bridge.savePlan(item.agent, params);
            if (!params.execute) return { agent: item.agent, command: cmd, ok: true, result: saved };
            if (item.background !== false) {
                const job = bridge.startExecutePlanJob(item.agent, saved.plan.id, { mode: params.mode });
                return job?.error ? { agent: item.agent, command: cmd, ok: false, error: job.error } : { agent: item.agent, command: cmd, ok: true, result: saved, job };
            }
            const res = await bridge.executePlan(item.agent, saved.plan.id, { mode: params.mode });
            return { agent: item.agent, command: cmd, ok: Boolean(res?.ok), result: { ...saved, execution: res }, ...(res?.error ? { error: res.error } : {}) };
        }
        if (cmd === 'get_state') {
            const st = await bridge.getState(item.agent, 2500, params);
            return st?.error ? { agent: item.agent, command: cmd, ok: false, error: st.error } : { agent: item.agent, command: cmd, ok: true, result: st };
        }
        if (cmd === 'equip_best_weapon') {
            const r = await bridge.equipBestWeapon(item.agent);
            return r?.error ? { agent: item.agent, command: cmd, ok: false, error: r.error } : { agent: item.agent, command: cmd, ok: true, result: r };
        }
        if (cmd === 'send_chat' || cmd === 'say') {
            const msg = String(params.message ?? params.text ?? '');
            if (!msg) return { agent: item.agent, command: cmd, ok: false, error: 'send_chat requires params.message.' };
            const r = await bridge.sendChat(item.agent, msg);
            return r?.error ? { agent: item.agent, command: cmd, ok: false, error: r.error } : { agent: item.agent, command: cmd, ok: true, result: r };
        }
        if (item.background) {
            const job = bridge.startJob(item.agent, cmd, params, item.timeout_ms === undefined ? {} : { timeout_ms: item.timeout_ms });
            return { agent: item.agent, command: cmd, ok: true, job };
        }
        const res = await bridge.runCommand(item.agent, cmd, params, item.timeout_ms === undefined ? {} : { timeout_ms: item.timeout_ms });
        return res.error
            ? { agent: item.agent, command: cmd, ok: false, error: res.error }
            : { agent: item.agent, command: cmd, ok: true, result: res.result };
    } catch (e: any) {
        return { agent: item.agent, command: cmd, ok: false, error: e?.message ?? String(e) };
    }
}

export function registerCommandTools(ctx: ToolContext): void {
    const { bridge, register } = ctx;

    register('run_command', {
        description: 'Run any MindCraft bot command by name with structured params (pass background:true for async job). Covers all rare commands not shown in the active scenario.',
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

    register('batch_actions', {
        description: 'Execute multiple actions concurrently in one call (supports send_chat plus any command, execute_plan, save_plan, get_state, equip_best_weapon) so a bot can chat and act in parallel with zero extra turns.',
        inputSchema: {
            actions: z.array(batchItemSchema).min(1).max(16),
        },
        annotations: { openWorldHint: true },
    }, async ({ actions }: any) => {
        const results = await Promise.all(actions.map((item: any) => runBatchItem(bridge, item)));
        const succeeded = results.filter((r: any) => r.ok).length;
        const failed = results.length - succeeded;
        return ok({ ok: failed === 0, count: results.length, succeeded, failed, results });
    }, 'core');

    register('solve_goal', {
        description: 'System 1 zero-token GOAP prerequisite solver and BT status (mode: plan | execute | status).',
        inputSchema: {
            agent: agentParam,
            mode: z.enum(['plan', 'execute', 'status']).optional().describe('plan: compute prerequisite chain; execute: run chain; status: System 1 BT digest.'),
            item: z.string().optional().describe('Target Minecraft item ID for GOAP (e.g. stone_pickaxe, oak_fence, furnace).'),
            count: z.number().int().min(1).max(256).optional().describe('Desired item count (default 1).'),
            equip: z.boolean().optional().describe('Equip target item after crafting/obtaining.'),
        },
        annotations: { readOnlyHint: false, openWorldHint: true },
    }, async ({ agent, mode = 'plan', item, count = 1, equip }: any) => {
        const target = agent ?? bridge.defaultAgentName();
        if (mode === 'status') {
            const digest = ctx.reflex?.getSystem1Status ? ctx.reflex.getSystem1Status(agent) : null;
            return ok({ system1_active: Boolean(ctx.reflex), status: digest });
        }
        if (!item) return err('solve_goal requires item when mode is plan or execute.');
        if (!target) return err('No active bot found.');
        if (mode === 'execute') {
            const res = await executeGoapPlan(bridge, target, { item, count, equip: Boolean(equip) });
            return res.ok ? ok(res) : ok(res);
        }
        const st = await bridge.getState(target, 2500);
        if (st?.error) return err(st.error);
        const nearbyBlocks: string[] = Array.isArray(st?.surroundings?.blocks) ? st.surroundings.blocks : [];
        const plan = planGoap({ item, count, equip: Boolean(equip) }, st?.inventory?.counts ?? {}, {
            hasNearbyTable: nearbyBlocks.includes('crafting_table'),
            hasNearbyFurnace: nearbyBlocks.includes('furnace'),
        });
        return ok(plan);
    }, 'core');
}

export function createDynamicToolsRegistrar(
    bridge: any,
    scenarios: ToolContext['scenarios'],
    register: ToolContext['register'],
): () => Promise<boolean> {
    let dynamicRegistered = false;

    return async function registerDynamicTools(): Promise<boolean> {
        if (dynamicRegistered) return false;
        try {
            const agent = bridge.defaultAgentName() ?? (await bridge.listAgents()).find((a: any) => a.in_game)?.name;
            if (!agent) return false;
            const spec = await bridge.getCommands(agent);
            if (!Array.isArray(spec)) return false;
            let added = false;
            for (const tool of commandsToToolSchemas(spec)) {
                const inputSchema = 'agent' in tool.inputSchema ? tool.inputSchema : { ...tool.inputSchema, agent: agentParam };
                const description = DYNAMIC_DESCRIPTION_OVERRIDES[tool.name] ?? tool.description;
                const addedOne = register(tool.name, {
                    description,
                    inputSchema,
                    annotations: tool.annotations,
                }, async (args: any) => {
                    const { agent: targetAgent, ...params } = args ?? {};
                    const target = targetAgent ?? bridge.defaultAgentName() ?? agent;
                    const res = await bridge.runCommand(target, tool.name, params);
                    return res.error ? err(res.error) : ok({ result: res.result });
                }, 'dynamic');
                added = added || addedOne;
            }
            dynamicRegistered = added;
            if (added) {
                scenarios.apply(scenarios.getScenario(), false);
                scenarios.notifyListChanged();
            }
            return added;
        } catch {
            return false;
        }
    };
}
