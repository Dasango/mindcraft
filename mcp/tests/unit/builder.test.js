import test from 'node:test';
import assert from 'node:assert/strict';
import { planWoodenHouse, materialsFor, parseBlockAt, buildHouse, summarize } from '../../dist/builder/index.js';
import { compactCommands, VIRTUAL_COMMANDS, normalizeAction } from '../../dist/brain/index.js';

test('plan: 5x5 house, door gap, roof, furniture, every block supported when placed in order', () => {
    const p = planWoodenHouse({ x: 10, y: 64, z: 20 }, { wood: 'spruce' });
    const walls = p.blocks.filter(b => b.role === 'wall' || b.role === 'corner');
    assert.equal(walls.length, 16 * 3 - 2);
    assert.equal(p.blocks.filter(b => b.role === 'roof').length, 25);
    assert.ok(p.blocks.some(b => b.type === 'spruce_door' && b.x === 10 && b.y === 64 && b.z === 22));
    assert.ok(!walls.some(b => b.x === 10 && b.z === 22 && b.y <= 65), 'door cells stay open');
    assert.ok(p.blocks.some(b => b.type === 'crafting_table') && p.blocks.some(b => b.type === 'furnace'));
    // support: each block touches the ground (y=64 sits on y=63) or a block placed earlier
    const placed = new Set();
    const k = (x, y, z) => x + ',' + y + ',' + z;
    for (const b of p.blocks) {
        const n = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]].some(([dx,dy,dz]) => placed.has(k(b.x+dx,b.y+dy,b.z+dz)));
        assert.ok(b.y === 64 || n, 'unsupported ' + JSON.stringify(b));
        placed.add(k(b.x, b.y, b.z));
    }
});

test('materials: logs from planks, door/table/pickaxe extras, nothing when carried', () => {
    const p = planWoodenHouse({ x: 0, y: 64, z: 0 }); p.foundation = [];
    const m = materialsFor(p, {});
    assert.equal(m.planks_blocks, 71);
    assert.equal(m.planks_needed, 71 + 6 + 4 + 5);
    assert.equal(m.logs_missing, Math.ceil(86 / 4));
    assert.equal(m.need_cobble, 8);
    const m2 = materialsFor(p, { oak_planks: 80, oak_door: 1, crafting_table: 1, furnace: 1 });
    assert.equal(m2.logs_missing, 0); assert.equal(m2.need_furnace, false);
});

test('parseBlockAt', () => {
    assert.equal(parseBlockAt('Block at (1, -2, 3): oak_door[facing=east,half=lower]'), 'oak_door');
    assert.equal(parseBlockAt('The block at (1, 2, 3) is too far away to read.'), null);
});

/** Fake bridge: a flat world, inventory, and commands that behave like the real ones (placeBlockAt consumes items). */
function fakeBridge({ inv = {}, failAt = null } = {}) {
    const world = new Map(); const calls = [];
    const key = (x, y, z) => x + ',' + y + ',' + z;
    const at = (x, y, z) => world.get(key(x, y, z)) ?? (y < 64 ? 'grass_block' : 'air');
    return {
        world, calls, inv,
        states: { andy: { gameplay: { position: { x: 0.5, y: 64, z: 0.5 } } } },
        async _inventoryCounts() { return { counts: { ...inv } }; },
        async runCommand(agent, name, p) {
            calls.push(name);
            if (name === 'locate') return { result: p.target.player ? 'Player david is at (0, 64, 0), 1 blocks away.' : 'oak_log is at (9, 64, 9), 12 blocks away.' };
            if (name === 'blockAt') return { result: 'Block at (' + p.x + ', ' + p.y + ', ' + p.z + '): ' + at(p.x, p.y, p.z) };
            if (name === 'collectBlocks') { inv[p.type] = (inv[p.type] ?? 0) + p.num; if (p.type === 'stone') inv.cobblestone = (inv.cobblestone ?? 0) + p.num; return { result: 'ok' }; }
            if (name === 'craftRecipe') {
                const r = p.recipe_name;
                if (r.endsWith('_planks')) { inv[r.replace('_planks', '_log')] -= p.num; inv[r] = (inv[r] ?? 0) + 4 * p.num; }
                else if (r === 'stick') { inv.oak_planks -= 2; inv.stick = (inv.stick ?? 0) + 4; }
                else if (r === 'wooden_pickaxe') { inv.oak_planks -= 3; inv.stick -= 2; inv.wooden_pickaxe = 1; }
                else if (r === 'furnace') { inv.cobblestone -= 8; inv.furnace = 1; }
                else if (r === 'crafting_table') { inv.oak_planks -= 4; inv.crafting_table = 1; }
                else if (r.endsWith('_door')) { inv.oak_planks -= 6; inv[r] = 3; }
                return { result: 'crafted' };
            }
            if (name === 'placeBlockAt') {
                if (p.type === 'air') { world.set(key(p.x, p.y, p.z), 'air'); return { result: 'broke' }; }
                if (failAt && failAt(p)) return { result: 'Cannot place: nothing to place on.' };
                if (!(inv[p.type] > 0)) return { result: "Don't have any " + p.type };
                inv[p.type]--; world.set(key(p.x, p.y, p.z), p.type); return { result: 'Placed' };
            }
            return { result: '' };
        },
    };
}

test('buildHouse from nothing: gathers, crafts, places by hand, verifies; never uses fillBlocks/setMode', async () => {
    const br = fakeBridge();
    const rep = await buildHouse(br, 'andy', { player: 'david' });
    assert.equal(rep.built, true, JSON.stringify(rep));
    assert.equal(rep.verified_at_end, rep.total);
    assert.equal(rep.total, 74);
    assert.ok(!br.calls.includes('fillBlocks') && !br.calls.includes('setMode'));
    assert.equal(br.calls.filter(c => c === 'placeBlockAt').length, 74);
    assert.match(summarize(rep), /all 74 blocks/);
});

test('buildHouse reports honestly when blocks fail', async () => {
    const br = fakeBridge({ failAt: (p) => p.type === 'oak_planks' && p.y === 67 && p.x === 5 && p.z === 0 });
    const rep = await buildHouse(br, 'andy', { player: 'david' });
    assert.equal(rep.built, false);
    assert.equal(rep.verified_at_end, rep.total - 1);
    assert.deepEqual(rep.missing_by_role, { roof: 1 });
    assert.match(summarize(rep), /incomplete: 73\/74/);
});

test('buildHouse stops when cancelled', async () => {
    const br = fakeBridge({ inv: { oak_planks: 99, oak_door: 1, crafting_table: 1, furnace: 1 } });
    let n = 0;
    const rep = await buildHouse({ ...br, runCommand: (...a) => { if (a[1] === 'placeBlockAt') n++; return br.runCommand(...a); } }, 'andy', { player: 'david', isCancelled: () => n >= 5 });
    assert.equal(rep.cancelled, true); assert.equal(rep.built, false); assert.ok(n <= 6);
});

test('brain offers buildHouse and accepts it', () => {
    const spec = [{ name: '!stop', params: [] }, ...VIRTUAL_COMMANDS];
    assert.match(compactCommands(spec), /buildHouse\(wood\?:string\)/);
    assert.deepEqual(normalizeAction({ name: 'buildHouse', params: { wood: 'birch' } }, spec, []), { name: 'buildHouse', params: { wood: 'birch' } });
});
