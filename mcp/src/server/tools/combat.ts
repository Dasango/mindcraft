import { z } from 'zod';
import { agentParam, err, ok, type ToolContext } from './context.js';

export function registerCombatTools(ctx: ToolContext): void {
    const { bridge, register } = ctx;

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
        inputSchema: {
            agent: agentParam,
            x: z.number().optional(),
            y: z.number().optional(),
            z: z.number().optional(),
            player: z.string().optional(),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, x, y, z, player }: any) => {
        const res = await bridge.fleeFrom(agent, player ? { player } : { x, y, z });
        return res.error ? err(res.error) : ok(res);
    }, 'combat');
}
