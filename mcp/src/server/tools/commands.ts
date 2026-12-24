import { z } from 'zod';
import { commandsToToolSchemas } from '../../schemas/tools.js';
import { agentParam, err, ok, type ToolContext } from './context.js';

export function registerCommandTools(ctx: ToolContext): void {
    const { bridge, register } = ctx;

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
                const addedOne = register(tool.name, {
                    description: tool.description,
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
            if (added) scenarios.notifyListChanged();
            return added;
        } catch {
            return false;
        }
    };
}
