import { z } from 'zod';
import { SwarmCoordinator } from '../../swarm/index.js';
import { err, ok, type ToolContext } from './context.js';

export function registerSwarmTools(ctx: ToolContext): void {
    const { register } = ctx;
    const swarm = new SwarmCoordinator();

    register('swarm_orchestrate', {
        description: 'Non-chat multi-agent coordinator: Blackboard spatial locks, bot roles/telemetry, and DAG task scheduler (actions: state | set_goal | register_bots | load_dag | claim_next | complete_node | fail_node | claim_zone | release_zone).',
        inputSchema: {
            action: z.enum(['state', 'set_goal', 'register_bots', 'load_dag', 'claim_next', 'complete_node', 'fail_node', 'claim_zone', 'release_zone']),
            bot: z.string().optional(),
            goal_id: z.string().optional(),
            description: z.string().optional(),
            bots: z.array(z.object({
                bot: z.string().min(1),
                role: z.enum(['builder', 'gatherer', 'crafter', 'scout', 'general']).optional(),
                capabilities: z.array(z.string()).optional(),
            })).optional(),
            nodes: z.array(z.object({
                id: z.string().min(1),
                label: z.string().min(1),
                role: z.enum(['builder', 'gatherer', 'crafter', 'scout', 'general']).optional(),
                capabilities: z.array(z.string()).optional(),
                depends_on: z.array(z.string()).optional(),
                zone: z.object({
                    min: z.tuple([z.number(), z.number(), z.number()]),
                    max: z.tuple([z.number(), z.number(), z.number()]),
                }).optional(),
                payload: z.record(z.string(), z.any()).optional(),
                maxRetries: z.number().int().min(0).max(5).optional(),
            })).optional(),
            replace: z.boolean().optional(),
            node_id: z.string().optional(),
            error_message: z.string().optional(),
            zone: z.object({
                min: z.tuple([z.number(), z.number(), z.number()]),
                max: z.tuple([z.number(), z.number(), z.number()]),
            }).optional(),
            purpose: z.string().optional(),
            ttl_ms: z.number().int().min(1000).max(600000).optional(),
            lock_id: z.string().optional(),
        },
        annotations: { openWorldHint: false },
    }, async (args: any) => {
        const { action } = args;
        if (action === 'state') return ok(swarm.state());
        if (action === 'set_goal') {
            if (!args.goal_id || !args.description) return err('set_goal requires goal_id and description.');
            return ok({ goal: swarm.blackboard.setGoal(args.goal_id, args.description) });
        }
        if (action === 'register_bots') {
            const list = (args.bots ?? []).map((b: any) => swarm.blackboard.registerBot(b.bot, { role: b.role, capabilities: b.capabilities }));
            return ok({ registered: list.length, bots: list });
        }
        if (action === 'load_dag') {
            if (!Array.isArray(args.nodes)) return err('load_dag requires nodes.');
            const res = swarm.dag.loadNodes(args.nodes, args.replace !== false);
            return res.ok ? ok(res) : err(res.error ?? 'Failed to load DAG.');
        }
        if (action === 'claim_next') {
            if (!args.bot) return err('claim_next requires bot.');
            return ok(swarm.dag.claimNext(args.bot, swarm.blackboard, args.ttl_ms ?? 45000));
        }
        if (action === 'complete_node') {
            if (!args.node_id) return err('complete_node requires node_id.');
            const res = swarm.dag.completeNode(args.node_id, swarm.blackboard);
            return res.ok ? ok(res) : err(res.error ?? 'Failed to complete node.');
        }
        if (action === 'fail_node') {
            if (!args.node_id) return err('fail_node requires node_id.');
            const res = swarm.dag.failNode(args.node_id, args.error_message ?? 'failed', swarm.blackboard);
            return res.ok ? ok(res) : err(res.error ?? 'Failed to fail node.');
        }
        if (action === 'claim_zone') {
            if (!args.bot || !args.zone) return err('claim_zone requires bot and zone.');
            return ok(swarm.blackboard.claimZone(args.bot, args.zone, args.purpose ?? 'work', args.ttl_ms ?? 45000));
        }
        if (action === 'release_zone') {
            const released = swarm.blackboard.releaseZone({ id: args.lock_id, bot: args.bot });
            return ok({ released });
        }
        return err('Unknown swarm_orchestrate action.');
    }, 'core');

    register('swarm_depot', {
        description: 'Shared Depot Chest logistics coordinator without chat negotiation (actions: state | set_depot | report_stock | request_items | next_logistics).',
        inputSchema: {
            action: z.enum(['state', 'set_depot', 'report_stock', 'request_items', 'next_logistics']),
            x: z.number().optional(),
            y: z.number().optional(),
            z: z.number().optional(),
            label: z.string().optional(),
            bot: z.string().optional(),
            role: z.enum(['builder', 'gatherer', 'crafter', 'scout', 'general']).optional(),
            items: z.record(z.string(), z.number()).optional(),
            priority: z.number().int().min(1).max(10).optional(),
        },
        annotations: { openWorldHint: false },
    }, async (args: any) => {
        const { action } = args;
        if (action === 'state') return ok(swarm.depot.summary());
        if (action === 'set_depot') {
            if (args.x === undefined || args.y === undefined || args.z === undefined) return err('set_depot requires x, y, z.');
            return ok({ depot: swarm.depot.setDepot({ x: args.x, y: args.y, z: args.z, label: args.label }) });
        }
        if (action === 'report_stock') {
            return ok({ stock: swarm.depot.reportStock(args.items ?? {}) });
        }
        if (action === 'request_items') {
            if (!args.bot) return err('request_items requires bot.');
            return ok({ demand: swarm.depot.requestItems(args.bot, args.items ?? {}, args.priority ?? 1) });
        }
        if (action === 'next_logistics') {
            if (!args.bot) return err('next_logistics requires bot.');
            const role = args.role ?? swarm.blackboard.getBot(args.bot)?.role ?? 'general';
            return ok(swarm.depot.nextLogistics(args.bot, role, args.items ?? {}));
        }
        return err('Unknown swarm_depot action.');
    }, 'core');
}
