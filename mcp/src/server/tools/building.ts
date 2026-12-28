import { expandPlanOpsToBlocks, verifyStructureLive } from '../../perception/structural_verifier.js';
import { compileArchitecture } from '../../builder/dsl.js';
import { groundArchitectureToTerrain, sampleTerrainHeightmap } from '../../builder/grounding.js';
import { EphemeralScaffoldLedger, teardownScaffolds } from '../../builder/scaffolding.js';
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

    register('place_blocks', {
        description: 'Place a batch of blocks in one continuous Mineflayer loop (skips matching blocks, optionally breaks non-matching solid blocks when replace=true).',
        inputSchema: {
            agent: agentParam,
            blocks: z.array(z.object({
                x: z.number().int(),
                y: z.number().int(),
                z: z.number().int(),
                block: z.string().min(1),
                facing: z.enum(['north', 'south', 'east', 'west']).optional(),
            })).min(1).max(256),
            replace: z.boolean().optional(),
            timeout_ms: z.number().int().positive().optional(),
        },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async ({ agent, blocks, replace, timeout_ms }: any) => {
        const res = await bridge.placeBlocks(agent, blocks, Boolean(replace), timeout_ms);
        return res.error && !res.ok ? err(res.error) : ok(res);
    }, 'building');

    register('break_blocks', {
        description: 'Break a batch of blocks at integer (x,y,z) coordinates in one continuous Mineflayer loop (skips air, auto-equips best tool).',
        inputSchema: {
            agent: agentParam,
            blocks: z.array(z.object({
                x: z.number().int(),
                y: z.number().int(),
                z: z.number().int(),
            })).min(1).max(256),
            timeout_ms: z.number().int().positive().optional(),
        },
        annotations: { openWorldHint: true, destructiveHint: true },
    }, async ({ agent, blocks, timeout_ms }: any) => {
        const res = await bridge.breakBlocks(agent, blocks, timeout_ms);
        return res.error && !res.ok ? err(res.error) : ok(res);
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

    const scaffoldLedgers = new Map<string, EphemeralScaffoldLedger>();

    register('build_architecture', {
        description: 'Compile a parametric 3D architectural DSL spec into strict bottom-up layers with optional terrain grounding, BOM, support validation, save/execute, and ephemeral scaffold teardown.',
        inputSchema: {
            agent: agentParam,
            spec: z.object({
                name: z.string().min(1),
                origin: z.tuple([z.number(), z.number(), z.number()]).optional(),
                parts: z.array(z.record(z.string(), z.any())).min(1),
            }).describe('Parametric DSL spec with named parts (foundation, wall, floor_slab, gable_roof, staircase, terrace, pillar, box, opening, decor).'),
            ground_to_terrain: z.boolean().optional().describe('Sample live terrain heightmap and add solid foundation skirts on slopes.'),
            foundation_material: z.string().optional().describe('Material for auto-generated terrain skirt (default cobblestone).'),
            compile_only: z.boolean().optional().describe('Dry-run compilation returning BOM, layers, and validation issues without saving/executing.'),
            execute: z.boolean().optional().describe('Save and execute compiled plan immediately.'),
            background: z.boolean().optional().describe('Run execution as a background job (default true when execute:true).'),
            mode: z.enum(['auto', 'survival', 'creative']).optional(),
            teardown_scaffolds: z.boolean().optional().describe('Tear down any tracked ephemeral scaffolds for this agent in reverse y order.'),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, spec, ground_to_terrain, foundation_material, compile_only, execute, background = true, mode, teardown_scaffolds }: any) => {
        const target = agent ?? bridge.defaultAgentName() ?? 'andy';
        if (teardown_scaffolds) {
            const ledger = scaffoldLedgers.get(target) ?? new EphemeralScaffoldLedger();
            const td = await teardownScaffolds(bridge, target, ledger);
            return ok({ agent: target, teardown: td });
        }
        const initial = compileArchitecture(spec);
        let grounding: any = null;
        let compiled = initial;
        if (ground_to_terrain && initial.total_blocks > 0) {
            const hm = await sampleTerrainHeightmap(bridge, target, {
                minX: initial.bounds.minX,
                maxX: initial.bounds.maxX,
                minZ: initial.bounds.minZ,
                maxZ: initial.bounds.maxZ,
                startY: initial.bounds.minY,
            });
            grounding = groundArchitectureToTerrain(spec, hm, {
                foundationMaterial: foundation_material ?? 'cobblestone',
            });
            if (grounding.skirt_blocks.length > 0) {
                compiled = compileArchitecture(spec, grounding.skirt_blocks);
            }
        }
        const summary = {
            ok: compiled.ok,
            name: compiled.name,
            bounds: compiled.bounds,
            total_blocks: compiled.total_blocks,
            layer_count: compiled.layer_count,
            bom: compiled.bom,
            issues: compiled.issues.slice(0, 32),
            issue_count: compiled.issues.length,
            ...(grounding ? { grounding: { base_y: grounding.base_y, slope_delta: grounding.slope_delta, skirt_blocks_added: grounding.skirt_blocks_added, clearance_columns: grounding.clearance_columns } } : {}),
        };
        if (compile_only || compiled.total_blocks === 0) {
            return ok(summary);
        }
        const saved = bridge.savePlan(target, { name: compiled.name, ops: compiled.ops });
        if (!execute) return ok({ ...summary, plan: saved.plan });
        if (background) {
            const job = bridge.startExecutePlanJob(target, saved.plan.id, { mode });
            return job?.error ? err(job.error) : ok({ ...summary, plan: saved.plan, job });
        }
        const execRes = await bridge.executePlan(target, saved.plan.id, { mode });
        return ok({ ...summary, plan: saved.plan, execution: execRes });
    }, 'building');

    register('verify_structure', {
        description: 'Deterministic 3D structural verifier comparing a saved plan_id or DSL spec against live world blocks (per-y completion, missing/stray/floating blocks, enclosure, passability).',
        inputSchema: {
            agent: agentParam,
            plan_id: z.string().optional().describe('Saved plan ID to audit against live world blocks.'),
            spec: z.object({
                name: z.string().min(1),
                origin: z.tuple([z.number(), z.number(), z.number()]).optional(),
                parts: z.array(z.record(z.string(), z.any())).min(1),
            }).optional().describe('Parametric DSL spec to audit against live world blocks.'),
            openings: z.array(z.tuple([z.number(), z.number(), z.number()])).optional().describe('Doorway/staircase coordinates to check for passability.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ agent, plan_id, spec, openings }: any) => {
        const target = agent ?? bridge.defaultAgentName() ?? 'andy';
        let expected: any[] = [];
        if (spec) {
            expected = compileArchitecture(spec).blocks;
        } else if (plan_id) {
            const listed = bridge.listPlans(target, { include_ops: true });
            const found = (listed?.plans ?? []).find((p: any) => p.id === plan_id);
            if (!found) return err('Plan not found: ' + plan_id);
            expected = expandPlanOpsToBlocks(found.ops ?? []);
        } else {
            return err('verify_structure requires plan_id or spec.');
        }
        const report = await verifyStructureLive(bridge, target, expected, { openings });
        return ok(report);
    }, 'building');
}
