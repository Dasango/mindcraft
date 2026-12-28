import { z } from 'zod';
import { defaultMemoryKey } from '../../brain/thinking.js';
import { agentParam, err, ok, type ToolContext } from './context.js';

const memoryCategorySchema = z.enum(['player', 'place', 'rule', 'goal', 'completed_deed']);
const memoryTierSchema = z.enum(['permanent', 'month', 'day', 'hour', 'minute', 'ephemeral']);

export function registerMemoryTools(ctx: ToolContext): void {
    const { register, memoryFor } = ctx;

    register('remember', {
        description: 'Save a tiered memory (permanent|month|day|hour|minute|ephemeral) for a bot.',
        inputSchema: {
            agent: agentParam,
            category: memoryCategorySchema,
            fact: z.string().min(1),
            key: z.string().optional(),
            id: z.string().optional(),
            coords: z.tuple([z.number(), z.number(), z.number()]).optional(),
            importance: z.enum(['core', 'minor']).optional(),
            tier: memoryTierSchema.optional(),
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
    }, 'exploration');

    register('recall_memory', {
        description: 'Recall persisted bot memories by query, category, or tier.',
        inputSchema: {
            agent: agentParam,
            query: z.string().optional(),
            category: memoryCategorySchema.optional(),
            tiers: z.array(memoryTierSchema).optional(),
            min_tier: memoryTierSchema.optional(),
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
    }, 'exploration');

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
    }, 'exploration');
}
