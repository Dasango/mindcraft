export const WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry'] as const;

const EMPTY = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'grass', 'tall_grass', 'fern', 'large_fern', 'snow', 'dead_bush', 'dandelion', 'poppy']);
export const isEmpty = (name: unknown): boolean => EMPTY.has(String(name ?? '').replace(/\[.*$/, ''));

export interface BlockPos {
    x: number;
    y: number;
    z: number;
}

export interface PlannedBlock extends BlockPos {
    type: string;
    role: string;
}

export interface HousePlan {
    origin: BlockPos;
    wood: string;
    planks: string;
    door: BlockPos;
    blocks: PlannedBlock[];
    clear: BlockPos[];
    foundation?: PlannedBlock[];
}

export interface HouseMaterials {
    planks_blocks: number;
    planks_needed: number;
    planks_missing: number;
    logs_missing: number;
    need_door: boolean;
    need_table: boolean;
    need_furnace: boolean;
    need_cobble: number;
    need_pickaxe: boolean;
}

export interface BuildHouseBridge {
    runCommand(agent: string, name: string, params?: Record<string, unknown>, opts?: { timeout_ms?: number }): Promise<{ result?: string; error?: string }>;
    _inventoryCounts(agent: string): Promise<{ counts?: Record<string, number>; error?: string }>;
    states?: Record<string, { gameplay?: { position?: { x: number; y: number; z: number } } }>;
}

export interface BuildHouseOptions {
    player?: string;
    wood?: string;
    furnace?: boolean;
    isCancelled?: () => boolean;
    log?: (text: string) => void;
    onProgress?: (text: string) => void;
}

export interface BuildHouseReport {
    agent: string;
    steps: string[];
    built: boolean;
    cancelled?: boolean;
    error?: string;
    origin?: BlockPos;
    wood?: string;
    door?: BlockPos;
    total?: number;
    placed?: number;
    verified_at_end?: number;
    missing_by_role?: Record<string, number>;
    missing?: PlannedBlock[];
    failures?: string[];
}

export function parseBlockAt(text: unknown): string | null {
    const m = /Block at \(-?\d+, -?\d+, -?\d+\): ([a-z0-9_]+)/.exec(String(text ?? ''));
    return m ? m[1]! : null;
}

export function parseLocate(text: unknown): BlockPos | null {
    const m = /\((-?\d+), (-?\d+), (-?\d+)\)/.exec(String(text ?? ''));
    return m ? { x: +m[1]!, y: +m[2]!, z: +m[3]! } : null;
}

export function blockMatches(got: string | null | undefined, want: string): boolean {
    if (!got) return false;
    if (want === 'air') return isEmpty(got);
    return got === want;
}

export function planWoodenHouse(
    { x: ox, y: oy, z: oz }: BlockPos,
    { wood = 'oak', furnace = true, size = 5, height = 3 }: { wood?: string; furnace?: boolean; size?: number; height?: number } = {},
): HousePlan {
    const planks = wood + '_planks';
    const L = size - 1;
    const door = { x: ox, z: oz + Math.floor(L / 2) };
    const isDoor = (x: number, y: number, z: number) => x === door.x && z === door.z && (y === oy || y === oy + 1);
    const blocks: PlannedBlock[] = [];
    for (let dy = 0; dy < height; dy++) {
        const layer: PlannedBlock[] = [];
        for (let dx = 0; dx <= L; dx++) for (let dz = 0; dz <= L; dz++) {
            if (dx !== 0 && dx !== L && dz !== 0 && dz !== L) continue;
            const x = ox + dx;
            const y = oy + dy;
            const z = oz + dz;
            if (isDoor(x, y, z)) continue;
            const corner = (dx === 0 || dx === L) && (dz === 0 || dz === L);
            layer.push({ x, y, z, type: planks, role: corner ? 'corner' : 'wall' });
        }
        layer.sort((a, b) => (a.role === 'corner' ? 0 : 1) - (b.role === 'corner' ? 0 : 1));
        blocks.push(...layer);
    }
    const roof: Array<PlannedBlock & { ring: number }> = [];
    for (let dx = 0; dx <= L; dx++) for (let dz = 0; dz <= L; dz++) {
        const ring = Math.min(dx, dz, L - dx, L - dz);
        roof.push({ x: ox + dx, y: oy + height, z: oz + dz, type: planks, role: 'roof', ring });
    }
    roof.sort((a, b) => a.ring - b.ring);
    blocks.push(...roof.map(({ ring: _ring, ...b }) => b));
    blocks.push({ x: door.x, y: oy, z: door.z, type: wood + '_door', role: 'door' });
    blocks.push({ x: ox + L - 1, y: oy, z: oz + 1, type: 'crafting_table', role: 'furniture' });
    if (furnace) blocks.push({ x: ox + L - 1, y: oy, z: oz + L - 1, type: 'furnace', role: 'furniture' });
    const clear: BlockPos[] = [];
    for (let dx = 1; dx < L; dx++) for (let dz = 1; dz < L; dz++) for (let dy = 0; dy < height; dy++)
        clear.push({ x: ox + dx, y: oy + dy, z: oz + dz });
    clear.push({ x: door.x, y: oy + 1, z: door.z });
    return { origin: { x: ox, y: oy, z: oz }, wood, planks, door: { x: door.x, y: oy, z: door.z }, blocks, clear };
}

export function materialsFor(plan: HousePlan, inv: Record<string, number> = {}): HouseMaterials {
    const wood = plan.wood;
    const planks_blocks = plan.blocks.filter(b => b.type === plan.planks).length + (plan.foundation?.length ?? 0);
    const has = (k: string) => inv[k] ?? 0;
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

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function buildHouse(bridge: BuildHouseBridge, agent: string, opts: BuildHouseOptions = {}): Promise<BuildHouseReport> {
    const log = opts.log ?? (() => {});
    const cancelled = () => !!opts.isCancelled?.();
    const progress = (t: string) => { log(t); try { opts.onProgress?.(t); } catch {} };
    const run = (name: string, params: Record<string, unknown>, timeout_ms = 60000) => bridge.runCommand(agent, name, params, { timeout_ms });
    const steps: string[] = [];
    const report = (extra: Omit<BuildHouseReport, 'agent' | 'steps'>): BuildHouseReport => ({ agent, steps, ...extra });

    let base: BlockPos | null = null;
    if (opts.player) base = parseLocate((await run('locate', { target: { player: opts.player } }, 10000)).result);
    if (!base) {
        const p = bridge.states?.[agent]?.gameplay?.position;
        if (p) base = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
    }
    if (!base) return report({ built: false, error: 'could not find where to build (no player or bot position)' });
    const origin = { x: base.x + 3, y: base.y, z: base.z - 2 };

    const inv0 = await bridge._inventoryCounts(agent);
    if (inv0.error) return report({ built: false, error: 'inventory: ' + inv0.error });
    let inv: Record<string, number> = inv0.counts ?? {};
    let wood: string | undefined = opts.wood && (WOODS as readonly string[]).includes(opts.wood)
        ? opts.wood
        : WOODS.find(w => (inv[w + '_planks'] ?? 0) + (inv[w + '_log'] ?? 0) * 4 >= 20);
    if (!wood) {
        for (const w of WOODS) {
            const r = await run('locate', { target: { block_type: w + '_log' }, search_range: 64 }, 10000);
            if (parseLocate(r.result)) { wood = w; break; }
        }
    }
    if (!wood) return report({ built: false, error: 'no wood in the inventory and no tree within 64 blocks' });
    const plan = planWoodenHouse(origin, { wood, furnace: opts.furnace !== false });

    plan.foundation = [];
    for (let dx = 0; dx < 5; dx++) for (let dz = 0; dz < 5; dz++) {
        const x = origin.x + dx;
        const y = origin.y - 1;
        const z = origin.z + dz;
        const got = parseBlockAt((await run('blockAt', { x, y, z }, 10000)).result);
        if ((got && isEmpty(got)) || got === 'water') plan.foundation.push({ x, y, z, type: plan.planks, role: 'foundation' });
    }
    steps.push('site ' + JSON.stringify(origin) + ', wood ' + wood + ', ' + plan.blocks.length + ' blocks + ' + plan.foundation.length + ' foundation');
    progress(steps.at(-1)!);

    const need = materialsFor(plan, inv);
    const refresh = async () => { const r = await bridge._inventoryCounts(agent); if (!r.error) inv = r.counts ?? {}; return inv; };
    if (need.logs_missing > 0) {
        if (cancelled()) return report({ built: false, cancelled: true });
        progress('collecting ' + need.logs_missing + ' ' + wood + '_log');
        const r = await run('collectBlocks', { type: wood + '_log', num: need.logs_missing }, 600000);
        await refresh();
        steps.push('collect ' + wood + '_log x' + need.logs_missing + ' -> have ' + (inv[wood + '_log'] ?? 0) + (r.error ? ' (' + r.error + ')' : ''));
    }
    const craft = async (item: string, num: number, cond = true) => {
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
    await craft('crafting_table', 1, need.need_table && !((inv.crafting_table ?? 0) >= 1));
    await craft(wood + '_door', 1, need.need_door && !((inv[wood + '_door'] ?? 0) >= 1));
    if (need.need_furnace && !((inv.furnace ?? 0) >= 1)) {
        if (need.need_pickaxe && !Object.keys(inv).some(k => /_pickaxe$/.test(k))) {
            await craft('stick', 1, !((inv.stick ?? 0) >= 2));
            await craft('wooden_pickaxe', 1, !Object.keys(inv).some(k => /_pickaxe$/.test(k)));
        }
        if (need.need_cobble > 0 && !cancelled()) {
            progress('mining ' + need.need_cobble + ' stone for the furnace');
            const r = await run('collectBlocks', { type: 'stone', num: need.need_cobble }, 300000);
            await refresh();
            steps.push('collect stone x' + need.need_cobble + ' -> cobblestone ' + (inv.cobblestone ?? 0) + (r.error ? ' (' + r.error + ')' : ''));
        }
        await craft('furnace', 1, (inv.cobblestone ?? 0) >= 8 && !((inv.furnace ?? 0) >= 1));
    }
    if ((inv[plan.planks] ?? 0) < need.planks_blocks)
        steps.push('WARNING: only ' + (inv[plan.planks] ?? 0) + ' ' + plan.planks + ' for ' + need.planks_blocks + ' blocks; building what I can');

    const placed: PlannedBlock[] = [];
    const failed: Array<PlannedBlock & { why: string }> = [];
    const readBlock = async (b: BlockPos) => parseBlockAt((await run('blockAt', { x: b.x, y: b.y, z: b.z }, 10000)).result);
    for (const c of plan.clear) {
        if (cancelled()) break;
        const got = await readBlock(c);
        if (got && !isEmpty(got)) await run('placeBlockAt', { type: 'air', x: c.x, y: c.y, z: c.z }, 30000);
    }
    const order = [...plan.foundation, ...plan.blocks];
    for (const b of order) {
        if (cancelled()) break;
        if (blockMatches(await readBlock(b), b.type)) { placed.push(b); continue; }
        if (!((inv[b.type] ?? 0) > 0)) {
            await refresh();
            if (!((inv[b.type] ?? 0) > 0)) { failed.push({ ...b, why: 'no ' + b.type + ' in inventory' }); continue; }
        }
        let ok = false;
        let why = '';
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

    let verified = 0;
    const missing: PlannedBlock[] = [];
    if (!cancelled()) for (const b of order) {
        if (blockMatches(await readBlock(b), b.type)) verified++;
        else missing.push({ x: b.x, y: b.y, z: b.z, type: b.type, role: b.role });
    }
    const roles = (list: PlannedBlock[]) => list.reduce<Record<string, number>>((m, b) => { m[b.role] = (m[b.role] ?? 0) + 1; return m; }, {});
    return report({
        built: !cancelled() && missing.length === 0,
        cancelled: cancelled(),
        origin,
        wood,
        door: plan.door,
        total: order.length,
        placed: placed.length,
        verified_at_end: verified,
        missing_by_role: roles(missing),
        missing: missing.slice(0, 12),
        failures: failed.slice(0, 8).map(f => f.type + '@' + [f.x, f.y, f.z].join(',') + ': ' + f.why),
    });
}

export function summarize(rep: BuildHouseReport): string {
    if (rep.error) return 'Could not build: ' + rep.error;
    if (rep.cancelled) return 'Stopped building (new order): ' + rep.placed + '/' + rep.total + ' blocks placed.';
    if (rep.built && rep.origin) return 'House finished at ' + [rep.origin.x, rep.origin.y, rep.origin.z].join(',') + ': all ' + rep.total + ' blocks placed and checked (door, crafting table' + (rep.missing_by_role?.furniture ? '' : ', furnace') + ').';
    return 'House incomplete: ' + rep.verified_at_end + '/' + rep.total + ' blocks checked in place; missing ' + JSON.stringify(rep.missing_by_role) + '. ' + (rep.failures?.[0] ?? '');
}
