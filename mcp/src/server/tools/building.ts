import { z } from 'zod';
import { agentParam, err, ok, type ToolContext } from './context.js';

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

export function registerBuildingTools(ctx: ToolContext): void {
    const { bridge, register } = ctx;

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
        description: 'Execute a saved blueprint bottom-up with 0 LLM tokens. Stops before upper layers if a layer fails; always check status (completed/partial/failed), stopped_at_y, and missing_materials before claiming completion.',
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
}
