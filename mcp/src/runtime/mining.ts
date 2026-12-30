import fs from 'node:fs';
import path from 'node:path';
import { dryLine, dryStand, type ApproachDeps } from './approach.js';

export interface MiningDeps extends ApproachDeps {
    equip: (bot: any, block: any) => Promise<any>;
}

type Vec = { x: number; y: number; z: number };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const H = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const D = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;
const AIR = new Set(['air', 'cave_air', 'void_air']);
const tracks = new WeakMap<object, Tracker>();

interface Tracker {
    placed: Map<string, string>;
    save: () => void;
}

function at(bot: any, p: Vec, dx = 0, dy = 0, dz = 0): any {
    const base = p as any;
    try {
        if (typeof base.offset === 'function') return bot.blockAt(base.offset(dx, dy, dz));
        const origin = bot.entity?.position;
        if (origin && typeof origin.offset === 'function')
            return bot.blockAt(origin.offset(Math.floor(p.x) + dx - origin.x, Math.floor(p.y) + dy - origin.y, Math.floor(p.z) + dz - origin.z));
    } catch {}
    return null;
}

const solid = (b: any) => !!b && b.boundingBox === 'block';
const water = (b: any) => !!b && (b.name === 'water' || b.name === 'flowing_water' || b.name === 'bubble_column');
const lava = (b: any) => !!b && (b.name === 'lava' || b.name === 'flowing_lava');
export const unsafeLiquid = (b: any) => water(b) || lava(b);

export function generatedBlock(bot: any, block: any): boolean {
    if (!block?.position || AIR.has(block.name)) return false;
    const p = block.position;
    let hasWater = false;
    let hasLava = false;
    for (const [x, y, z] of D) {
        const n = at(bot, p, x, y, z);
        hasWater ||= water(n);
        hasLava ||= lava(n);
    }
    if (!hasWater || !hasLava) return false;
    return ['cobblestone', 'stone', 'basalt'].includes(block.name);
}

export function itemName(bot: any, entity: any): string | null {
    try {
        const item = entity?.getDroppedItem?.();
        if (item?.name) return item.name;
    } catch {}
    const meta = entity?.metadata?.find?.((m: any) => m && typeof m === 'object' && typeof m.itemId === 'number');
    return meta ? bot.registry?.items?.[meta.itemId]?.name ?? null : null;
}

export function dropNames(bot: any, types: string[]): Set<string> {
    const out = new Set<string>(types);
    for (const type of types) {
        for (const drop of bot.registry?.blocksByName?.[type]?.drops ?? []) {
            const id = typeof drop === 'number' ? drop : (drop.drop?.id ?? drop.drop);
            const item = bot.registry.items?.[id];
            if (item?.name) out.add(item.name);
        }
    }
    return out;
}

function isItem(entity: any): boolean {
    return !!entity && (entity.name === 'item' || entity.name === 'item_stack') && entity.isValid !== false;
}

export function installMining(bot: any): void {
    if (!bot || tracks.has(bot) || typeof bot.on !== 'function') return;
    const root = process.env.MINDCRAFT_MCP_ROOT;
    const who = String(bot.username ?? 'bot').replace(/[^a-zA-Z0-9_-]/g, '_');
    const file = root ? path.join(root, 'mcp', 'data', 'bots', who + '.blocks.json') : null;
    const placed = new Map<string, string>();
    if (file) {
        try {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (Array.isArray(data)) for (const entry of data)
                if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') placed.set(entry[0], entry[1]);
        } catch {}
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (!file) return;
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify([...placed]));
        } catch {}
    };
    const save = () => {
        if (!file || timer) return;
        timer = setTimeout(flush, 1000);
        timer.unref?.();
    };
    tracks.set(bot, { placed, save });
    bot.on('blockUpdate', (oldB: any, newB: any) => {
        try {
            if (!newB?.position || !oldB?.name) return;
            const key = blockKey(bot, newB.position);
            if (placed.has(key) && placed.get(key) !== newB.name) {
                placed.delete(key);
                save();
            }
            if (!solid(newB) || oldB.name === newB.name) return;
            const wasOpen = !solid(oldB);
            if (!wasOpen) return;
            if (generatedBlock(bot, newB)) return;
            placed.delete(key);
            placed.set(key, newB.name);
            while (placed.size > 2000) placed.delete(placed.keys().next().value!);
            save();
        } catch {}
    });
    bot.on('end', () => { if (timer) flush(); });
}

function blockKey(bot: any, p: Vec): string {
    return String(bot.game?.dimension ?? '') + ':' + Math.floor(p.x) + ',' + Math.floor(p.y) + ',' + Math.floor(p.z);
}

export function protectedBlock(bot: any, block: any): boolean {
    if (!block?.position || !solid(block)) return false;
    if (generatedBlock(bot, block)) return false;
    const tracked = tracks.get(bot)?.placed.get(blockKey(bot, block.position));
    if (tracked === block.name) return true;
    const p = block.position;
    const below = at(bot, p, 0, -1, 0);
    if (!below || solid(below)) return false;
    const above = at(bot, p, 0, 1, 0);
    const above2 = at(bot, p, 0, 2, 0);
    if (!above || !above2 || solid(above) || solid(above2)) return false;
    const sides = H.map(([x, z]) => at(bot, p, x, 0, z));
    const connected = sides.filter(solid).length;
    if (connected === 0 || connected === 4) return false;
    if (sides.some(n => n?.name?.endsWith('_leaves')) || String(block.name).endsWith('_log') || String(block.name).endsWith('_leaves')) return false;
    return sides.some((n, i) => {
        if (!n || solid(n)) return false;
        const [x, z] = H[i]!;
        const under = at(bot, p, x, -1, z);
        return !!under && !solid(under);
    });
}

const restrictedMovements = new WeakSet<object>();

export async function withSafeMiningPaths<T>(bot: any, protect: boolean, allowPlaced: boolean, action: () => Promise<T>): Promise<T> {
    const pathfinder = bot.pathfinder;
    if (!pathfinder) return action();
    const originals = new Map<string, any>();
    const changed: Array<{ movements: any; fields: any }> = [];
    const restrict = (movements: any) => {
        if (!movements || restrictedMovements.has(movements)) return movements;
        restrictedMovements.add(movements);
        changed.push({
            movements,
            fields: {
                exclusionAreasStep: movements.exclusionAreasStep,
                exclusionAreasBreak: movements.exclusionAreasBreak,
                allowParkour: movements.allowParkour,
                maxDropDown: movements.maxDropDown,
            },
        });
        movements.allowParkour = false;
        movements.maxDropDown = Math.min(movements.maxDropDown ?? 1, 1);
        if (Array.isArray(movements.exclusionAreasStep))
            movements.exclusionAreasStep = [...movements.exclusionAreasStep, (block: any) =>
                block?.liquid && !bot.entity.isInWater ? 100 : 0];
        if (protect && !allowPlaced && Array.isArray(movements.exclusionAreasBreak))
            movements.exclusionAreasBreak = [...movements.exclusionAreasBreak, (block: any) =>
                block?.position && protectedBlock(bot, block) ? 100 : 0];
        return movements;
    };
    for (const name of ['setMovements', 'getPathFromTo', 'getPathTo']) {
        const original = pathfinder[name];
        if (typeof original !== 'function') continue;
        originals.set(name, original);
        pathfinder[name] = function (movements: any, ...rest: any[]) {
            return original.call(this, restrict(movements), ...rest);
        };
    }
    try {
        return await action();
    } finally {
        for (const [name, original] of originals) pathfinder[name] = original;
        for (const entry of changed) {
            Object.assign(entry.movements, entry.fields);
            restrictedMovements.delete(entry.movements);
        }
    }
}

function pickupRange(me: Vec, item: Vec): boolean {
    const dy = item.y - me.y;
    return Math.abs(item.x - me.x) <= 1.15 && Math.abs(item.z - me.z) <= 1.15 && dy >= -0.5 && dy <= 1.5;
}

function nearbyDry(bot: any, deps: MiningDeps, p: Vec): boolean {
    return dryStand(bot, p, p.y, deps, 0);
}

export function itemOnUnsafeGround(bot: any, entity: any, deps: Pick<ApproachDeps, 'safeStandAt'>): boolean {
    if (!entity?.position) return true;
    const p = entity.position;
    const here = at(bot, p);
    const below = at(bot, p, 0, -1, 0);
    if (unsafeLiquid(here) || (!solid(below) && unsafeLiquid(below))) return true;
    const me = bot.entity.position;
    if (me.y - p.y > 1.5 || p.y - me.y > 1.5) return true;
    if (!below) return true;
    return false;
}

async function walk(bot: any, target: Vec, deps: MiningDeps, done: () => boolean): Promise<void> {
    if (done() || bot.interrupt_code) return;
    if (!dryLine(bot, bot.entity.position, target, deps) ||
        Math.hypot(bot.entity.position.x - target.x, bot.entity.position.z - target.z) > 5) {
        const goal = new deps.pf.goals.GoalBlock(Math.floor(target.x), Math.floor(target.y + 0.01), Math.floor(target.z));
        try {
            await withSafeMiningPaths(bot, true, false, () => deps.goToGoal(bot, goal, { no_dig: true }));
        } catch (e) {
            if (bot.interrupt_code) throw e;
        }
    }
    const began = Date.now();
    try {
        while (!done() && !bot.interrupt_code && Date.now() - began < 2500) {
            const me = bot.entity.position;
            if (Math.hypot(target.x - me.x, target.z - me.z) < 0.15) break;
            if (!dryLine(bot, me, target, deps) || bot.entity.isInWater) break;
            bot.setControlState('sprint', false);
            bot.setControlState('sneak', !dryStand(bot, me, me.y, deps, 1) || !dryStand(bot, target, target.y, deps, 1));
            await bot.look(Math.atan2(-(target.x - me.x), -(target.z - me.z)), 0, true);
            if (bot.interrupt_code) break;
            bot.setControlState('forward', true);
            await wait(50);
        }
    } finally {
        bot.setControlState('forward', false);
        bot.setControlState('sneak', false);
    }
}

export async function safePickup(bot: any, deps: MiningDeps, options: { names?: Set<string>; center?: Vec; radius?: number; waitMs?: number; budgetMs?: number } = {}): Promise<number> {
    if (bot.interrupt_code || bot.entity.isInWater) return 0;
    const matches = (e: any) => {
        if (!isItem(e) || !e.position) return false;
        const center = options.center ?? bot.entity.position;
        if (e.position.distanceTo(center) > (options.radius ?? 8)) return false;
        if (!options.names) return true;
        const name = itemName(bot, e);
        return !name || options.names.has(name);
    };
    const list = () => (Object.values(bot.entities ?? {}) as any[]).filter(matches);
    const deadline = Date.now() + (options.waitMs ?? 0);
    while (list().length === 0 && Date.now() < deadline && !bot.interrupt_code) await wait(50);
    const tried = new Set<number>();
    const before = inventoryTotal(bot);
    const began = Date.now();
    while (!bot.interrupt_code && !bot.entity.isInWater && Date.now() - began < (options.budgetMs ?? 8000)) {
        const me = bot.entity.position;
        const items = list().filter(e => !tried.has(e.id)).sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
        const item = items[0];
        if (!item) break;
        tried.add(item.id);
        const exists = () => (bot.entities?.[item.id] ? bot.entities[item.id] === item : false) && item.isValid !== false;
        if (pickupRange(me, item.position)) {
            for (let i = 0; i < 12 && exists() && !bot.interrupt_code; i++) await wait(50);
            if (!exists()) continue;
        }
        const spots: Array<{ p: Vec; d: number }> = [];
        const ip = item.position;
        const baseY = Math.floor(bot.entity.position.y + 0.01);
        for (const dy of [0, 1, -1]) {
            for (let x = -1; x <= 1; x += 0.5) {
                for (let z = -1; z <= 1; z += 0.5) {
                    const p = { x: ip.x + x, y: baseY + dy, z: ip.z + z };
                    if (!pickupRange(p, ip) || !nearbyDry(bot, deps, p)) continue;
                    if (lava(at(bot, p, 1, 0, 0)) || lava(at(bot, p, -1, 0, 0)) || lava(at(bot, p, 0, 0, 1)) || lava(at(bot, p, 0, 0, -1))) continue;
                    const d = Math.hypot(p.x - me.x, p.z - me.z) + Math.abs(dy) * 2 +
                        (dryStand(bot, p, p.y, deps, 1) ? 0 : 0.35) + Math.hypot(x, z) * 0.3;
                    spots.push({ p, d });
                }
            }
        }
        spots.sort((a, b) => a.d - b.d);
        const spot = spots[0]?.p;
        if (!spot) continue;
        await walk(bot, spot, deps, () => !exists());
        for (let i = 0; i < 12 && exists() && !bot.interrupt_code; i++) await wait(50);
    }
    return Math.max(0, inventoryTotal(bot) - before);
}

function inventoryTotal(bot: any): number {
    return bot.inventory.items().reduce((sum: number, item: any) => sum + item.count, 0);
}

function inventoryOf(bot: any, names: Set<string>): number {
    return bot.inventory.items().reduce((sum: number, item: any) => sum + (names.has(item.name) ? item.count : 0), 0);
}

function eyeDistance(bot: any, p: Vec): number {
    const me = bot.entity.position;
    return Math.hypot(p.x + 0.5 - me.x, p.y + 0.5 - (me.y + (bot.entity.eyeHeight ?? 1.62)), p.z + 0.5 - me.z);
}

function standingOn(bot: any, p: Vec): boolean {
    const me = bot.entity.position;
    return Math.floor(me.y - 0.2) === p.y && Math.abs(me.x - (p.x + 0.5)) < 0.8 && Math.abs(me.z - (p.z + 0.5)) < 0.8;
}

async function positionAt(bot: any, pos: any, deps: MiningDeps, close: boolean): Promise<boolean> {
    const me = bot.entity.position;
    const good = () => !bot.entity.isInWater && !standingOn(bot, pos) &&
        eyeDistance(bot, pos) <= (close ? 3.6 : 4.3) &&
        dryStand(bot, bot.entity.position, bot.entity.position.y, deps);
    if (good() && (!close || Math.hypot(me.x - pos.x - 0.5, me.z - pos.z - 0.5) <= 1.65)) return true;

    const spots: Array<{ p: Vec; score: number }> = [];
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
            for (let dz = -3; dz <= 3; dz++) {
                if (dx === 0 && dz === 0) continue;
                const p = { x: pos.x + dx + 0.5, y: pos.y + dy, z: pos.z + dz + 0.5 };
                if (!dryStand(bot, p, p.y, deps)) continue;
                if (H.some(([x, z]) => lava(at(bot, p, x, 0, z)))) continue;
                const d = Math.hypot(dx, dz);
                const score = d * (close ? 2 : 1) + Math.hypot(p.x - me.x, p.z - me.z) * 0.5 +
                    Math.abs(dy) * 2 + (dryStand(bot, p, p.y, deps, 1) ? 0 : 0.6);
                spots.push({ p, score });
            }
        }
    }
    spots.sort((a, b) => a.score - b.score);
    for (const { p } of spots.slice(0, 3)) {
        if (bot.interrupt_code) return false;
        await walk(bot, p, deps, () => Math.hypot(bot.entity.position.x - p.x, bot.entity.position.z - p.z) < 0.3 && Math.abs(bot.entity.position.y - p.y) < 0.6);
        if (good()) return true;
    }
    return good();
}

export async function mineLocation(bot: any, type: string, num: number, location: number[], deps: MiningDeps): Promise<boolean> {
    installMining(bot);
    const pos = bot.entity.position.offset(0, 0, 0);
    pos.x = Math.floor(location[0]!);
    pos.y = Math.floor(location[1]!);
    pos.z = Math.floor(location[2]!);
    const names = dropNames(bot, [type]);
    const initial = inventoryOf(bot, names);
    const gained = () => Math.max(0, inventoryOf(bot, names) - initial);
    let broken = 0;
    let failures = 0;
    let stopped = false;
    const renewable = generatedBlock(bot, bot.blockAt(pos));
    const center = pos.offset(0.5, 0.5, 0.5);
    try {
        while (!bot.interrupt_code && gained() < num) {
            if (bot.inventory.emptySlotCount?.() === 0 && !bot.inventory.items().some((i: any) => names.has(i.name) && i.count < (i.stackSize ?? 64))) {
                deps.log(bot, 'Inventory full.');
                break;
            }
            let block = bot.blockAt(pos);
            const start = Date.now();
            while (block && AIR.has(block.name) && Date.now() - start < (broken > 0 || renewable ? 2500 : 500) && !bot.interrupt_code) {
                await wait(50);
                block = bot.blockAt(pos);
            }
            if (bot.interrupt_code) break;
            if (!block || AIR.has(block.name)) {
                stopped = true;
                break;
            }
            if (block.name !== type) {
                deps.log(bot, 'The block at the requested location is ' + block.name + ', not ' + type + '.');
                break;
            }
            const generator = generatedBlock(bot, block);
            if (!await positionAt(bot, pos, deps, generator)) {
                deps.log(bot, 'Could not find a safe dry place to mine there.');
                break;
            }
            if (bot.game.gameMode !== 'creative') {
                await deps.equip(bot, block);
                if (!block.canHarvest(bot.heldItem ? bot.heldItem.type : null)) {
                    deps.log(bot, "Don't have right tools to break " + block.name + '.');
                    break;
                }
            }
            if (!bot.entity.onGround && typeof bot.collectBlock?.landFirst === 'function') await bot.collectBlock.landFirst(block);
            block = bot.blockAt(pos);
            if (!block || block.name !== type) continue;
            try {
                await bot.dig(block, true);
                broken++;
                failures = 0;
            } catch (e: any) {
                if (bot.interrupt_code) break;
                failures++;
                if (failures >= 3) {
                    deps.log(bot, 'Failed to mine ' + type + ': ' + String(e));
                    break;
                }
                continue;
            }
            await wait(100);
            const drops = (Object.values(bot.entities ?? {}) as any[]).filter(e => isItem(e) && e.position.distanceTo(center) <= 5 && (!itemName(bot, e) || names.has(itemName(bot, e)!)));
            const closeDrop = drops.some(e => pickupRange(bot.entity.position, e.position));
            if (closeDrop) {
                for (let i = 0; i < 8; i++) {
                    if (!drops.some(e => bot.entities[e.id] === e && e.isValid !== false)) break;
                    await wait(50);
                }
            }
            const remaining = (Object.values(bot.entities ?? {}) as any[]).filter(e => isItem(e) && e.position.distanceTo(center) <= 5 && (!itemName(bot, e) || names.has(itemName(bot, e)!)));
            if (remaining.length && (remaining.length >= 3 || broken >= num || gained() >= num || !generator)) {
                await safePickup(bot, deps, { names, center, radius: 5, budgetMs: 4000 });
            }
            if (!generator) break;
            if (broken >= num + 8) break;
        }
        if (!bot.interrupt_code) {
            await safePickup(bot, deps, { names, center, radius: 5, waitMs: gained() < num && broken > 0 ? 250 : 0, budgetMs: 6000 });
        }
    } finally {
        bot.setControlState('forward', false);
        bot.setControlState('sneak', false);
    }
    const count = gained();
    deps.log(bot, 'Collected ' + count + ' ' + type + ' at the requested location.' +
        (count < num ? ' Mined ' + broken + '.' + (stopped ? ' The block did not regenerate.' : '') +
        (broken > count ? ' Remaining drops were not all picked up from safe dry ground.' : '') : ''));
    return count > 0;
}

export function findGenerator(bot: any, types: string[]): any | null {
    if (typeof bot.findBlocks !== 'function') return null;
    const positions = bot.findBlocks({
        matching: (b: any) => !!b && types.includes(b.name) && (!b.position || generatedBlock(bot, b)),
        maxDistance: 32,
        count: 32,
    });
    let best = null;
    let distance = Infinity;
    for (const p of positions) {
        const b = bot.blockAt(p);
        if (!b || !generatedBlock(bot, b)) continue;
        const d = b.position.distanceTo(bot.entity.position);
        if (d < distance) {
            best = b;
            distance = d;
        }
    }
    return best;
}

export async function withDirectMining<T>(bot: any, deps: MiningDeps, action: () => Promise<T>): Promise<T> {
    const collector = bot.collectBlock;
    if (!collector || typeof collector.collect !== 'function') return action();
    const original = collector.collect;
    collector.collect = async function (target: any, options: any = {}, ...rest: any[]) {
        if (!target || Array.isArray(target) || target.constructor?.name !== 'Block' || typeof options === 'function')
            return original.call(this, target, options, ...rest);
        const current = bot.blockAt(target.position);
        if (!current || current.type !== target.type || !bot.entity.onGround || bot.entity.isInWater)
            return original.call(this, target, options, ...rest);
        if (eyeDistance(bot, current.position) > 4 || standingOn(bot, current.position))
            return original.call(this, target, options, ...rest);
        let visible = false;
        try { visible = typeof bot.canSeeBlock === 'function' && bot.canSeeBlock(current); } catch {}
        if (!visible) return original.call(this, target, options, ...rest);
        if (options.append) return original.call(this, target, options, ...rest);
        const names = dropNames(bot, [current.name]);
        const center = current.position.offset(0.5, 0.5, 0.5);
        const dropped: any[] = [];
        const onDrop = (entity: any) => {
            if (entity?.position && entity.position.distanceTo(center) <= 1.5) dropped.push(entity);
        };
        bot.on('itemDrop', onDrop);
        try {
            await deps.equip(bot, current);
            if (bot.interrupt_code) return;
            bot.pathfinder.setGoal(null);
            await bot.dig(current, true);
            for (let i = 0; i < 5 && dropped.length === 0 && !bot.interrupt_code; i++) await wait(50);
            if (options.leaveDrops) options.leaveDrops.push(...dropped.filter(e => e.isValid !== false));
            else if (!bot.interrupt_code && dropped.length)
                await safePickup(bot, deps, { names, center, radius: 4, budgetMs: 4000 });
        } finally {
            bot.removeListener('itemDrop', onDrop);
        }
    };
    try {
        return await action();
    } finally {
        collector.collect = original;
    }
}
