import { z } from 'zod';
import type { MemoryManager } from '../../memory/index.js';
import type { ScenarioManager, ToolGroup } from '../scenarios.js';

export const text = (value: any) => ({
    type: 'text' as const,
    text: typeof value === 'string' ? value : JSON.stringify(value),
});

export const ok = (data: any) => (
    data && typeof data === 'object'
        ? { content: [text(data)], structuredContent: data }
        : { content: [text(data)] }
);

export const err = (message: any) => ({
    content: [text(String(message))],
    isError: true,
});

export const safe = (fn: any) => async (args: any) => {
    try {
        return await fn(args ?? {});
    } catch (e: any) {
        return err(e?.message ?? String(e));
    }
};

export const agentParam = z.string().optional().describe('Bot name (optional if one bot).');

export type ToolRegistrar = (name: string, config: any, handler: any, group?: ToolGroup) => boolean;

export interface ToolContext {
    bridge: any;
    brain: any;
    reflex: any;
    scenarios: ScenarioManager;
    register: ToolRegistrar;
    memoryFor: (agent: any) => { name: string; memory: MemoryManager };
    registerDynamicTools: () => Promise<boolean>;
}
