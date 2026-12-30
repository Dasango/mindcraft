import { z } from 'zod';
import { LOAD_SKILL_DESCRIPTION } from '../scenarios.js';
import { agentParam, err, ok, text, type ToolContext } from './context.js';

const skillEnum = z.enum(['combat', 'building', 'gathering', 'inventory', 'exploration']);
const loadSkillTargetEnum = z.enum(['combat', 'building', 'gathering', 'inventory', 'exploration', 'all', 'core']);

export function registerLifecycleTools(ctx: ToolContext): void {
    const { bridge, brain, scenarios, register, registerDynamicTools } = ctx;

    register('start_bot', {
        description: 'Start or reuse the Minecraft bot and join a LAN world ("Open to LAN" host:port). Call with no args if address is unknown. Returns ui_url, the MindServer web UI link to share with the user.',
        inputSchema: {
            lan_address: z.string().optional().describe('LAN host:port from Open to LAN.'),
            host: z.string().optional().describe('Server host (needs port).'),
            port: z.number().int().optional().describe('Server port.'),
            username: z.string().optional().describe('Bot username (default "andy").'),
            agent: z.string().optional().describe('Alias for username.'),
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
        return ok({ ...res, ui_url: bridge.uiUrl() });
    }, 'core');

    register('bot_status', {
        description: 'Bot process and in-game status, MindServer web UI link (ui_url), plus compact log tail (pass full_log:true for full buffer).',
        inputSchema: {
            full_log: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ full_log }: any = {}) => {
        let agents = [];
        try {
            agents = await bridge.listAgents();
        } catch { }
        const st = bridge.status({ full_log: Boolean(full_log) });
        return ok({ ...st, ui_url: bridge.uiUrl(), agents: st.agents?.length ? st.agents : agents });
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
    }, 'exploration');

    register('list_agents', {
        description: 'List known bots and in-game status.',
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async () => ok({ agents: await bridge.listAgents(), default_agent: bridge.defaultAgentName() }), 'core');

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
    }, ['combat', 'exploration']);

    register('load_skill', {
        description: LOAD_SKILL_DESCRIPTION,
        inputSchema: {
            skill: loadSkillTargetEnum.optional().describe('Single skill pack to load (combat|building|gathering|inventory|exploration|all|core).'),
            skills: z.array(skillEnum).optional().describe('Multiple skill packs to load together.'),
            mode: z.enum(['replace', 'add', 'unload']).optional().describe('add (default) stacks on top, replace swaps active skills, unload removes them.'),
        },
        annotations: {},
    }, async ({ skill, skills, mode }: any) => {
        return ok(scenarios.loadSkill({ skill, skills, mode }, true));
    }, 'core');

    if (brain) {
        register('brain_status', {
            description: 'Built-in brain status, models, cost, and timings.',
            inputSchema: {},
            annotations: { readOnlyHint: true },
        }, async () => ok(brain.status()), 'core');

        register('set_brain', {
            description: 'Toggle built-in brain loop or update its models.',
            inputSchema: {
                enabled: z.boolean().optional(),
                fast_model: z.string().optional(),
                deep_model: z.string().optional(),
                think_interval_ms: z.number().int().positive().optional(),
            },
            annotations: {},
        }, async (args: any) => ok(brain.configure(args)), 'core');
    }

    register('job_status', {
        description: 'Poll an async job status and result.',
        inputSchema: {
            id: z.string().optional(),
            agent: agentParam,
        },
        annotations: { readOnlyHint: true },
    }, async ({ id, agent }: any) => ok(bridge.getJob(id, agent)), ['building', 'gathering']);

    register('cancel_job', {
        description: 'Cancel a background job by id or agent and stop the bot.',
        inputSchema: {
            id: z.string().optional(),
            agent: agentParam,
        },
        annotations: { destructiveHint: true },
    }, async ({ id, agent }: any) => {
        const res = await bridge.cancelJob({ id, agent });
        return res.error ? err(res.error) : ok(res);
    }, ['building', 'gathering']);
}
