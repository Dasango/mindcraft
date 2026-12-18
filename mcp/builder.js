// Block-by-block building (T18). No cheats, no /fill: the bot gathers wood, crafts what it needs and
// places every block itself through !placeBlockAt (skills.placeBlock with dontCheat), checking each
// block with !blockAt right after placing it and once more at the end. The report says exactly what
// is there and what is missing — never "built" without the blocks to back it.
//
//   planWoodenHouse()  pure: the block list, in an order a player can place it (every block has support)
//   materialsFor()     pure: planks / logs / cobblestone the plan needs
//   buildHouse()       drives a bot through the bridge: site -> gather -> craft -> place+verify -> report

export const WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry'];

const EMPTY = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'grass', 'tall_grass', 'fern', 'large_fern', 'snow', 'dead_bush', 'dandelion', 'poppy']);
export const isEmpty = (name) => EMPTY.has(String(name ?? '').replace(/\[.*$/, ''));

/** "Block at (1, 2, 3): oak_planks[...]" -> "oak_planks"; null when unreadable. */
export function parseBlockAt(text) {
    const m = /Block at \(-?\d+, -?\d+, -?\d+\): ([a-z0-9_]+)/.exec(String(text ?? ''));
    return m ? m[1] : null;
}

/** "Player X is at (1, 64, -3), 2 blocks away." -> {x,y,z} */
export function parseLocate(text) {
    const m = /\((-?\d+), (-?\d+), (-?\d+)\)/.exec(String(text ?? ''));
    return m ? { x: +m[1], y: +m[2], z: +m[3] } : null;
}

/** A matching block counts as placed: doors/furnaces carry states, planks are exact. */
export function blockMatches(got, want) {
    if (!got) return false;
    if (want === 'air') return isEmpty(got);
    return got === want;
}

/**
 * Small wooden house: 5x5 outside, 3 high walls, flat roof, door in the middle of the west wall
 * (the side facing the player when the site is east of them), crafting table + furnace inside.
 * Order: walls bottom-up (corners first in each layer), roof from the edges inwards, then door
 * and furniture. Every block is adjacent to one placed before it or to the ground.
 */
export function planWoodenHouse({ x: ox, y: oy, z: oz }, { wood = 'oak', furnace = true, size = 5, height = 3 } = {}) {
    const planks = wood + '_planks';
    const L = size - 1;
    const door = { x: ox, z: oz + Math.floor(L / 2) };
    const isDoor = (x, y, z) => x === door.x && z === door.z && (y === oy || y === oy + 1);
    const blocks = [];
    for (let dy = 0; dy < height; dy++) {
        const layer = [];
        for (let dx = 0; dx <= L; dx++) for (let dz = 0; dz <= L; dz++) {
            if (dx !== 0 && dx !== L && dz !== 0 && dz !== L) continue;
            const x = ox + dx, y = oy + dy, z = oz + dz;
            if (isDoor(x, y, z)) continue;
            const corner = (dx === 0 || dx === L) && (dz === 0 || dz === L);
            layer.push({ x, y, z, type: planks, role: corner ? 'corner' : 'wall' });
        }
        layer.sort((a, b) => (a.role === 'corner' ? 0 : 1) - (b.role === 'corner' ? 0 : 1));
        blocks.push(...layer);
    }
    const roof = [];
    for (let dx = 0; dx <= L; dx++) for (let dz = 0; dz <= L; dz++) {
        const ring = Math.min(dx, dz, L - dx, L - dz);
        roof.push({ x: ox + dx, y: oy + height, z: oz + dz, type: planks, role: 'roof', ring });
    }
    roof.sort((a, b) => a.ring - b.ring);
    blocks.push(...roof.map(({ ring, ...b }) => b));
    blocks.push({ x: door.x, y: oy, z: door.z, type: wood + '_door', role: 'door' });
    blocks.push({ x: ox + L - 1, y: oy, z: oz + 1, type: 'crafting_table', role: 'furniture' });
    if (furnace) blocks.push({ x: ox + L - 1, y: oy, z: oz + L - 1, type: 'furnace', role: 'furniture' });
    // cells that must be empty for the house to be usable: interior (2 high) + both door cells
    const clear = [];
    for (let dx = 1; dx < L; dx++) for (let dz = 1; dz < L; dz++) for (let dy = 0; dy < height; dy++)
        clear.push({ x: ox + dx, y: oy + dy, z: oz + dz });
    clear.push({ x: door.x, y: oy + 1, z: door.z });
    return { origin: { x: ox, y: oy, z: oz }, wood, planks, door: { x: door.x, y: oy, z: door.z }, blocks, clear };
}

/** What the plan costs, given what the bot already carries. */
export function materialsFor(plan, inv = {}) {
    const wood = plan.wood;
    const planks_blocks = plan.blocks.filter(b => b.type === plan.planks).length + (plan.foundation?.length ?? 0);
    const has = (k) => inv[k] ?? 0;
    const need_door = plan.blocks.some(b => b.role === 'door') && !has(wood + '_door');
    const need_table = plan.blocks.some(b => b.type === 'crafting_table') && !has('crafting_table');
    const need_furnace = plan.blocks.some(b => b.type === 'furnace') && !has('furnace');
    const need_cobble = need_furnace ? Math.max(0, 8 - has('cobblestone')) : 0;
    const need_pickaxe = need_cobble > 0 && !Object.keys(inv).some(k => /_pickaxe$/.test(k));
    const planks_needed = planks_blocks + (need_door ? 6 : 0) + (need_table ? 4 : 0) + (need_pickaxe ? 5 : 0);
    const planks_missing = Math.max(0, planks_needed - has(plan.planks));
    const logs_missing = Math.max(0, Math.ceil(planks_missing / 4) - has(wood + '_log'));
    return { planks_blocks, planks_needed, planks_missing, logs_missing, need_door, need_table, need_furnace, need_cobble, need_pickaxe };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * bridge: needs runCommand(agent, name, params, {timeout_ms}) and _inventoryCounts(agent).
 * opts: { player, wood, furnace, isCancelled(), log(), onProgress(text) }
 * Returns an honest report; never claims a block it did not read back.
 */
export async function buildHouse(bridge, agent, opts = {}) {
    const log = opts.log ?? (() => {});
    const cancelled = () => !!opts.isCancelled?.();
    const progress = (t) => { log(t); try { opts.onProgress?.(t); } catch { /* ignore */ } };
    const run = (name, params, timeout_ms = 60000) => bridge.runCommand(agent, name, params, { timeout_ms });
    const steps = [];
    const report = (extra) => ({ agent, steps, ...extra });

    // 1. site: 3 blocks east of the player (or of the bot), at their feet level
    let base = null;
    if (opts.player) base = parseLocate((await run('locate', { target: { player: opts.player } }, 10000)).result);
    if (!base) {
        const p = bridge.states?.[agent]?.gameplay?.position;
        if (p) base = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
    }
    if (!base) return report({ built: false, error: 'could not find where to build (no player or bot position)' });
    const origin = { x: base.x + 3, y: base.y, z: base.z - 2 };

    // 2. wood: what the bot carries, else the nearest tree type
    const inv0 = await bridge._inventoryCounts(agent);
    if (inv0.error) return report({ built: false, error: 'inventory: ' + inv0.error });
    let inv = inv0.counts ?? {};
    let wood = opts.wood && WOODS.includes(opts.wood) ? opts.wood : WOODS.find(w => (inv[w + '_planks'] ?? 0) + (inv[w + '_log'] ?? 0) * 4 >= 20);
    if (!wood) {
        for (const w of WOODS) {
            const r = await run('locate', { target: { block_type: w + '_log' }, search_range: 64 }, 10000);
            if (parseLocate(r.result)) { wood = w; break; }
        }
    }
    if (!wood) return report({ built: false, error: 'no wood in the inventory and no tree within 64 blocks' });
    const plan = planWoodenHouse(origin, { wood, furnace: opts.furnace !== false });

    // 3. ground under the footprint: fill holes with planks first (foundation)
    plan.foundation = [];
    for (let dx = 0; dx < 5; dx++) for (let dz = 0; dz < 5; dz++) {
        const x = origin.x + dx, y = origin.y - 1, z = origin.z + dz;
        const got = parseBlockAt((await run('blockAt', { x, y, z }, 10000)).result);
        if (got && isEmpty(got) || got === 'water') plan.foundation.push({ x, y, z, type: plan.planks, role: 'foundation' });
    }
    steps.push('site ' + JSON.stringify(origin) + ', wood ' + wood + ', ' + plan.blocks.length + ' blocks + ' + plan.foundation.length + ' foundation');
    progress(steps.at(-1));

    // 4. gather + craft, checking the inventory after each step
    const need = materialsFor(plan, inv);
    const refresh = async () => { const r = await bridge._inventoryCounts(agent); if (!r.error) inv = r.counts ?? {}; return inv; };
    if (need.logs_missing > 0) {
        if (cancelled()) return report({ built: false, cancelled: true });
        progress('collecting ' + need.logs_missing + ' ' + wood + '_log');
        const r = await run('collectBlocks', { type: wood + '_log', num: need.logs_missing }, 600000);
        await refresh();
        steps.push('collect ' + wood + '_log x' + need.logs_missing + ' -> have ' + (inv[wood + '_log'] ?? 0) + (r.error ? ' (' + r.error + ')' : ''));
    }
    const craft = async (item, num, cond = true) => {
        const count = Math.floor(Number(num));
        if (!cond || !Number.isFinite(count) || count <= 0 || cancelled()) return;
        const before = inv[item] ?? 0;
        const r = await run('craftRecipe', { recipe_name: item, num: count }, 60000);
        await refresh();
        steps.push('craft ' + item + ' x' + count + ' -> ' + before + '→' + (inv[item] ?? 0) + (r.error ? ' (' + r.error + ')' : ''));
    };
    const planks_short = Math.max(0, need.planks_needed - (inv[plan.planks] ?? 0));
    const planks_crafts = Math.min(Math.ceil(planks_short / 4), inv[wood + '_log'] ?? 0);
    await craft(plan.planks, planks_crafts, planks_short > 0 && planks_crafts > 0);
    await craft('crafting_table', 1, need.need_table && !(inv.crafting_table >= 1));
    await craft(wood + '_door', 1, need.need_door && !(inv[wood + '_door'] >= 1));
    if (need.need_furnace && !(inv.furnace >= 1)) {
        if (need.need_pickaxe && !Object.keys(inv).some(k => /_pickaxe$/.test(k))) {
            await craft('stick', 1, !(inv.stick >= 2));
            await craft('wooden_pickaxe', 1, !Object.keys(inv).some(k => /_pickaxe$/.test(k)));
        }
        if (need.need_cobble > 0 && !cancelled()) {
            progress('mining ' + need.need_cobble + ' stone for the furnace');
            const r = await run('collectBlocks', { type: 'stone', num: need.need_cobble }, 300000);
            await refresh();
            steps.push('collect stone x' + need.need_cobble + ' -> cobblestone ' + (inv.cobblestone ?? 0) + (r.error ? ' (' + r.error + ')' : ''));
        }
        await craft('furnace', 1, (inv.cobblestone ?? 0) >= 8 && !(inv.furnace >= 1));
    }
    if ((inv[plan.planks] ?? 0) < need.planks_blocks)
        steps.push('WARNING: only ' + (inv[plan.planks] ?? 0) + ' ' + plan.planks + ' for ' + need.planks_blocks + ' blocks; building what I can');

    // 5. clear the inside and the door, then place block by block, reading each one back
    const placed = [], failed = [];
    const readBlock = async (b) => parseBlockAt((await run('blockAt', { x: b.x, y: b.y, z: b.z }, 10000)).result);
    for (const c of plan.clear) {
        if (cancelled()) break;
        const got = await readBlock(c);
        if (got && !isEmpty(got)) await run('placeBlockAt', { type: 'air', x: c.x, y: c.y, z: c.z }, 30000);
    }
    const order = [...plan.foundation, ...plan.blocks];
    for (const b of order) {
        if (cancelled()) break;
        if (blockMatches(await readBlock(b), b.type)) { placed.push(b); continue; }
        if (!(inv[b.type] > 0)) { await refresh(); if (!(inv[b.type] > 0)) { failed.push({ ...b, why: 'no ' + b.type + ' in inventory' }); continue; } }
        let ok = false, why = '';
        for (let attempt = 0; attempt < 2 && !ok && !cancelled(); attempt++) {
            const r = await run('placeBlockAt', { type: b.type, x: b.x, y: b.y, z: b.z }, 45000);
            await sleep(150);
            ok = blockMatches(await readBlock(b), b.type);
            if (!ok) why = String(r.error ?? r.result ?? 'not there after placing').replace(/\s+/g, ' ').slice(0, 120);
        }
        if (ok) { placed.push(b); inv[b.type] = Math.max(0, (inv[b.type] ?? 1) - 1); }
        else failed.push({ ...b, why });
        if (placed.length % 20 === 0 && ok) progress('placed ' + placed.length + '/' + order.length);
    }

    // 6. final check of every planned block (something may have been broken or fallen meanwhile)
    let verified = 0; const missing = [];
    if (!cancelled()) for (const b of order) {
        if (blockMatches(await readBlock(b), b.type)) verified++;
        else missing.push({ x: b.x, y: b.y, z: b.z, type: b.type, role: b.role });
    }
    const roles = (list) => list.reduce((m, b) => (m[b.role] = (m[b.role] ?? 0) + 1, m), {});
    return report({
        built: !cancelled() && missing.length === 0,
        cancelled: cancelled(),
        origin, wood, door: plan.door,
        total: order.length, placed: placed.length, verified_at_end: verified,
        missing_by_role: roles(missing), missing: missing.slice(0, 12),
        failures: failed.slice(0, 8).map(f => f.type + '@' + [f.x, f.y, f.z].join(',') + ': ' + f.why),
    });
}

/** One line a model can turn into an honest in-character sentence. */
export function summarize(rep) {
    if (rep.error) return 'Could not build: ' + rep.error;
    if (rep.cancelled) return 'Stopped building (new order): ' + rep.placed + '/' + rep.total + ' blocks placed.';
    if (rep.built) return 'House finished at ' + [rep.origin.x, rep.origin.y, rep.origin.z].join(',') + ': all ' + rep.total + ' blocks placed and checked (door, crafting table' + (rep.missing_by_role.furniture ? '' : ', furnace') + ').';
    return 'House incomplete: ' + rep.verified_at_end + '/' + rep.total + ' blocks checked in place; missing ' + JSON.stringify(rep.missing_by_role) + '. ' + (rep.failures[0] ?? '');
}
