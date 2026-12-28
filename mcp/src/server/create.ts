import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import path from 'node:path';
import { formatPersonalityInstructions } from '../bridge/profile_personality.js';
import { MemoryManager } from '../memory/index.js';
import { ScenarioManager, type ScenarioName, type ToolGroup } from './scenarios.js';
import {
    createDynamicToolsRegistrar,
    registerBuildingTools,
    registerCombatTools,
    registerCommandTools,
    registerLifecycleTools,
    registerMemoryTools,
    registerPerceptionTools,
    safe,
    type ToolContext,
} from './tools/index.js';

export function createServer(bridge: any, { brain = null, reflex = null }: any = {}) {
    const defaultPersonality = typeof bridge?.getProfilePersonality === 'function'
        ? bridge.getProfilePersonality()
        : null;
    const instructions = formatPersonalityInstructions(defaultPersonality);
    const server = new McpServer(
        { name: 'mindcraft-mcp', version: '0.1.0' },
        { instructions },
    );
    const visionEnabled = () => (bridge?.env?.MCP_VISION ?? process.env.MCP_VISION) !== '0';
    const scenarios = new ScenarioManager(server, visionEnabled);

    const memories = new Map<string, MemoryManager>();
    const memoryFor = (agent: any) => {
        const name = agent ?? bridge.defaultAgentName() ?? 'default';
        const k = String(name).toLowerCase();
        let m = memories.get(k);
        if (!m) {
            const dataDir = bridge.store?.dir
                ? path.dirname(bridge.store.dir)
                : path.join(path.dirname(path.resolve(process.argv[1] ?? 'mcp/server.js')), 'data');
            m = new MemoryManager({ bot: name, dataDir });
            memories.set(k, m);
        }
        return { name, memory: m };
    };

    const track = (name: string, handler: any) => async (args: any) => {
        if (!reflex) return handler(args);
        try { reflex.onToolStart(name, args ?? {}); } catch { }
        let outcome: { ok: boolean; error?: string | null } = { ok: true };
        try {
            const res = await handler(args);
            const sc = res?.structuredContent;
            if (res?.isError === true || sc?.ok === false || (typeof sc?.error === 'string' && sc.error.length > 0)) {
                outcome = { ok: false, error: String(sc?.error ?? res?.content?.[0]?.text ?? 'tool_failed') };
            }
            return res;
        } catch (err: any) {
            outcome = { ok: false, error: err?.message ?? String(err) };
            throw err;
        } finally {
            try { reflex.onToolEnd(name, args ?? {}, outcome); } catch { }
        }
    };

    const register = (name: string, config: any, handler: any, group: ToolGroup = 'core') =>
        scenarios.register(name, config, safe(track(name, handler)), group);

    if (typeof bridge?.onScenarioChange === 'function') {
        bridge.onScenarioChange((scenario: string) => {
            if (scenario === 'combat' || scenario === 'building' || scenario === 'general') {
                scenarios.apply(scenario, true);
            }
        });
    }

    const registerDynamicTools = createDynamicToolsRegistrar(bridge, scenarios, register);
    const ctx: ToolContext = {
        bridge,
        brain,
        reflex,
        scenarios,
        register,
        memoryFor,
        registerDynamicTools,
    };

    registerLifecycleTools(ctx);
    registerPerceptionTools(ctx);
    registerMemoryTools(ctx);
    registerCommandTools(ctx);
    registerCombatTools(ctx);
    registerBuildingTools(ctx);

    registerDynamicTools().catch(() => { });

    return {
        server,
        registerDynamicTools,
        setScenario: (s: ScenarioName) => scenarios.apply(s, true),
        getScenario: () => scenarios.getScenario(),
        loadSkill: (input: Parameters<ScenarioManager['loadSkill']>[0]) => scenarios.loadSkill(input, true),
        getActiveSkills: () => scenarios.getActiveSkills(),
    };
}
