// T46 surface/LOS block filter in collectBlock + smart inventory-first; T07a/T14 best weapon & dropped gear; T07c courage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { filterSurfaceBlocks, isBuried, isUnderwater, noVisibleSurfaceMessage, usesSurfaceFilter } from '../../../src/agent/library/surface_filter.js';
import { bestWeaponInInventory, combatPrep, droppedGearLine, shouldKeepFighting } from '../../combat_helpers.js';
import { inventoryFirstApplies } from '../../dist/brain/thinking.js';
import { inventoryFirstSkip } from '../../dist/index.js';
import { miningFailureReason } from '../../world_events.js';
import { Brain } from '../../brain.js';

// fake world: map "x,y,z" -> block name (default stone = solid)
function fakeBot(blocks, botPos = { x: 0, y: 64, z: 0 }, see = null) {
    const key = (x, y, z) => x + ',' + y + ',' + z;
    const mk = (x, y, z) => ({ x, y, z, offset(dx, dy, dz) { return mk(x + dx, y + dy, z + dz); } });
    const bot = {
        entity: { position: { ...botPos } },
        blockAt(p) { return { name: blocks[key(p.x, p.y, p.z)] ?? 'stone', position: p }; },
    };
    if (see) bot.canSeeBlock = see;
    const block = (name, x, y, z) => ({ name, position: mk(x, y, z) });
    return { bot, block };
}

test('T46: buried sand (0 exposed faces) is rejected', () => {
    const { bot, block } = fakeBot({});
    const sand = block('sand', 3, 62, 0);
    assert.equal(isBuried(bot, sand.position), true);
    const r = filterSurfaceBlocks(bot, [sand]);
    assert.equal(r.selected.length, 0);
    assert.equal(r.rejected.buried, 1);
});

test('T46: underwater dirt is rejected (water above / surrounded by water)', () => {
    const { bot, block } = fakeBot({ '3,64,0': 'water', '6,64,0': 'water', '6,63,1': 'water', '6,63,-1': 'water', '7,63,0': 'water', '5,63,0': 'water', '6,62,0': 'water' });
    const d1 = block('dirt', 3, 63, 0);
    const d2 = block('dirt', 6, 63, 0);
    assert.equal(isUnderwater(bot, d1.position), true);
    assert.equal(isUnderwater(bot, d2.position), true);
    const r = filterSurfaceBlocks(bot, [d1, d2]);
    assert.equal(r.selected.length, 0);
    assert.equal(r.rejected.underwater, 2);
});

test('T46: dry surface block is chosen over closer buried / underwater blocks', () => {
    const { bot, block } = fakeBot({ '2,64,0': 'air', '5,64,0': 'water', '8,64,0': 'air' });
    const buried = block('dirt', 2, 62, 0);     // closer but buried
    const wet = block('dirt', 5, 63, 0);        // closer but underwater
    const dry = block('dirt', 8, 63, 0);        // farther, exposed
    const r = filterSurfaceBlocks(bot, [buried, wet, dry]);
    assert.equal(r.selected.length, 1);
    assert.equal(r.selected[0], dry);
});

test('T46: line of sight is preferred in ranking', () => {
    const seen = new Set(['9,63,0']);
    const { bot, block } = fakeBot({ '4,64,0': 'air', '9,64,0': 'air' }, { x: 0, y: 64, z: 0 }, (b) => seen.has(b.position.x + ',' + b.position.y + ',' + b.position.z));
    const near = block('sand', 4, 63, 0);
    const visible = block('sand', 9, 63, 0);
    const r = filterSurfaceBlocks(bot, [near, visible]);
    assert.equal(r.selected[0], visible);
});

test('T46: honest message when nothing is exposed; filter only applies to surface materials', () => {
    assert.equal(noVisibleSurfaceMessage('sand'), 'No visible surface sand nearby.');
    assert.match(miningFailureReason('collectBlocks', 'No visible surface sand nearby.'), /no veo ningún bloque de sand/);
    assert.equal(usesSurfaceFilter('dirt', ['dirt', 'grass_block']), true);
    assert.equal(usesSurfaceFilter('sand', ['sand']), true);
    assert.equal(usesSurfaceFilter('diamond', ['diamond', 'diamond_ore']), false);
    assert.equal(usesSurfaceFilter('oak_log', ['oak_log']), false);
});

test('T46 smart inventory-first: pointing at a block never skips; bring orders still skip when inventory suffices', () => {
    const collect = { name: 'collectBlocks', params: { type: 'obsidian', num: 1 } };
    assert.equal(inventoryFirstSkip(collect, { obsidian: 3 }).skip, true);
    assert.equal(inventoryFirstApplies('pica este bloque de obsidiana').applies, false);
    assert.equal(inventoryFirstApplies('oye pica ese bloque').applies, false);
    assert.equal(inventoryFirstApplies('pica el bloque que puse').applies, false);
    assert.equal(inventoryFirstApplies('tráeme 3 de tierra').applies, true);
    const dirt = { name: 'collectBlocks', params: { type: 'dirt', num: 3 } };
    assert.equal(inventoryFirstSkip(dirt, { dirt: 5 }).skip, true);
});

test('T46 smart inventory-first in the live brain: "pica este bloque de obsidiana" still collects, "tráeme 3 de tierra" skips', async () => {
    const SPEC = [
        { name: 'collectBlocks', params: [{ name: 'type', type: 'BlockName' }, { name: 'num', type: 'int' }] },
        { name: 'say', params: [{ name: 'message', type: 'string' }] },
        { name: 'stop', params: [] },
    ];
    async function run(order, inv, type, num) {
        const cmds = [];
        const bridge = { agents: [{ name: 'Mateo', in_game: true }], chat_listeners: [], event_listeners: [],
            states: { Mateo: { gameplay: { position: { x: 0, y: 64, z: 0 }, health: 20 }, inventory: { counts: inv }, nearby: { humanPlayers: ['David'], droppedItems: [], notableBlocks: [] } } },
            async getCommands() { return SPEC; }, async runCommand(a, name, params) { cmds.push(name); return { result: 'collected', error: null }; }, async setMode() {} };
        const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: async (_u, init) => {
            const body = JSON.parse(init.body);
            const planner = /You plan multi-step/.test(body.messages[0].content);
            const r = planner ? { goal: order, continue: false, steps: [{ action: { name: 'collectBlocks', params: { type, num } } }] } : { say: 'voy', action: null, plan: true };
            return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(r) } }], usage: {} }) };
        } });
        await brain.handle('Mateo', { kind: 'player_chat', from: 'David', text: order, channel: 'public', routed_to: ['Mateo'] });
        await new Promise(r => setTimeout(r, 300));
        return cmds;
    }
    assert.ok((await run('pica este bloque de obsidiana', { obsidian: 3, netherite_pickaxe: 1 }, 'obsidian', 1)).includes('collectBlocks'));
    assert.ok(!(await run('tráeme 3 de tierra', { dirt: 5 }, 'dirt', 3)).includes('collectBlocks'));
});

test('T07a: best weapon tier selection (netherite > diamond > iron > stone > wooden, sword > axe)', () => {
    assert.equal(bestWeaponInInventory({ iron_axe: 1, iron_sword: 1, stone_sword: 1 }), 'iron_sword');
    assert.equal(bestWeaponInInventory({ diamond_axe: 1, iron_sword: 1 }), 'diamond_axe');
    assert.equal(bestWeaponInInventory({ wooden_sword: 1, golden_sword: 1 }), 'golden_sword');
    assert.equal(bestWeaponInInventory({ netherite_sword: 1, diamond_sword: 1 }), 'netherite_sword');
    assert.equal(bestWeaponInInventory({ dirt: 5, oak_log: 2 }), null);
});

test('T07a/T14: bare-handed with a weapon dropped within 8 blocks -> pick it up; perception line', () => {
    const pos = { x: 0, y: 64, z: 0 };
    const drops = [{ name: 'iron_sword', count: 1, pos: [3, 64, 2] }, { name: 'diamond_sword', count: 1, pos: [30, 64, 0] }];
    const p = combatPrep({}, drops, pos, 8);
    assert.equal(p.kind, 'pickup');
    assert.equal(p.item, 'iron_sword');
    assert.deepEqual(combatPrep({ stone_sword: 1 }, drops, pos, 8), { kind: 'equip', item: 'stone_sword' });
    const line = droppedGearLine({}, drops, pos, 8);
    assert.match(line, /Nearby dropped weapons\/armor: iron_sword at \[3,64,2\]/);
    assert.match(line, /pick up iron_sword/);
    assert.equal(droppedGearLine({}, [{ name: 'diamond_sword', count: 1, pos: [30, 64, 0] }], pos, 8), '');
});

test('T07a: live brain equips the best weapon before an ordered attack', async () => {
    const cmds = [];
    const SPEC = [{ name: 'attack', params: [{ name: 'target', type: 'Target', accepts: ['player'] }] }, { name: 'say', params: [{ name: 'message', type: 'string' }] }];
    const bridge = { agents: [{ name: 'Mateo', in_game: true }], chat_listeners: [], event_listeners: [],
        states: { Mateo: { gameplay: { position: { x: 0, y: 64, z: 0 }, health: 20 }, inventory: { counts: { iron_axe: 1, diamond_sword: 1, stone_sword: 1 } }, nearby: { humanPlayers: ['David'], droppedItems: [], notableBlocks: [] } } },
        async getCommands() { return SPEC; }, async runCommand(a, name, params) { cmds.push({ name, params }); return { result: 'ok', error: null }; }, async setMode() {} };
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ say: 'vamos', action: { name: 'attack', params: { target: { player: 'David' } } }, plan: false }) } }], usage: {} }) }) });
    await brain.handle('Mateo', { kind: 'player_chat', from: 'David', text: 'pegale a David', channel: 'public', routed_to: ['Mateo'] });
    await new Promise(r => setTimeout(r, 100));
    const seq = cmds.filter(c => c.name !== 'say' && c.name !== 'glance').map(c => c.name + ':' + (c.params.item_name ?? ''));
    assert.deepEqual(seq, ['equip:diamond_sword', 'attack:']);
});

test('T07c: keeps fighting at medium health, retreats only at critical health (<= 5)', () => {
    assert.equal(shouldKeepFighting(20), true);
    assert.equal(shouldKeepFighting(10), true);
    assert.equal(shouldKeepFighting(6), true);
    assert.equal(shouldKeepFighting(5), false);
    assert.equal(shouldKeepFighting(2), false);
});
