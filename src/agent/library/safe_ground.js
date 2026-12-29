import Vec3 from 'vec3';

const AIR = new Set(['air', 'cave_air', 'void_air']);
const LIQUID = /water|lava|bubble_column|kelp|seagrass/;
const HAZARD = new Set(['fire', 'soul_fire', 'cactus', 'magma_block', 'sweet_berry_bush', 'powder_snow', 'campfire', 'soul_campfire', 'wither_rose']);
const PASSABLE = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern', 'snow', 'vine']);

const solid = (b) => !!b && b.boundingBox === 'block' && !LIQUID.test(b.name ?? '') && !HAZARD.has(b.name ?? '');
const liquid = (b) => !!b && LIQUID.test(b.name ?? '');

function blockAtXYZ(bot, x, y, z) {
    try { return bot.blockAt(new Vec3(x, y, z)); } catch { return null; }
}

function passable(b) {
    if (!b) return false;
    if (b.boundingBox === 'block') return false;
    const n = b.name ?? '';
    return PASSABLE.has(n) || n.endsWith('_carpet') || n.endsWith('_button') || n.endsWith('_pressure_plate') || n.endsWith('_torch') || n === 'torch';
}

export function standLevelAt(bot, x, z, refY, up = 1, down = 3) {
    if (typeof bot.blockAt !== 'function') return refY;
    for (let dy = up; dy >= -down; dy--) {
        const y = refY + dy;
        const floor = blockAtXYZ(bot, x, y - 1, z);
        if (!floor) return null;
        if (!solid(floor)) continue;
        const feet = blockAtXYZ(bot, x, y, z);
        const head = blockAtXYZ(bot, x, y + 1, z);
        if (liquid(feet) || liquid(head)) return null;
        if (!passable(feet) || !passable(head)) continue;
        return y;
    }
    return null;
}

function supportedColumn(bot, x, z, y) {
    const a = blockAtXYZ(bot, x, y - 1, z);
    const b = blockAtXYZ(bot, x, y - 2, z);
    if (!a || !b) return false;
    if (liquid(a) || liquid(b)) return false;
    return solid(a) || solid(b);
}

export function safeStandAt(bot, x, z, refY, opts = {}) {
    const y = standLevelAt(bot, x, z, refY, opts.up ?? 1, opts.down ?? 1);
    if (y === null) return null;
    if (typeof bot.blockAt !== 'function') return y;
    const margin = opts.margin ?? 1;
    for (let dx = -margin; dx <= margin; dx++) {
        for (let dz = -margin; dz <= margin; dz++) {
            if (!supportedColumn(bot, x + dx, z + dz, y)) return null;
        }
    }
    return y;
}

export function safeLine(bot, from, to, margin = 1) {
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.z - from.z) * 3));
    let refY = Math.floor(from.y);
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = Math.floor(from.x + (to.x - from.x) * t);
        const z = Math.floor(from.z + (to.z - from.z) * t);
        const y = safeStandAt(bot, x, z, refY, { margin, up: 1, down: 1 });
        if (y === null) return false;
        refY = y;
    }
    return true;
}

export function findSafeStrollTarget(bot, start, radius, rng = Math.random) {
    if (typeof bot.blockAt !== 'function') return null;
    const p = bot.entity.position;
    const r = Math.max(2, Math.min(12, Math.round(radius)));
    const cands = [];
    for (let dx = -r; dx <= r; dx++) {
        for (let dz = -r; dz <= r; dz++) {
            const d = Math.hypot(dx, dz);
            if (d < 1.5 || d > r) continue;
            const x = Math.floor(p.x) + dx, z = Math.floor(p.z) + dz;
            const y = safeStandAt(bot, x, z, Math.floor(p.y), { margin: 1, up: 1, down: 1 });
            if (y === null) continue;
            const home = Math.hypot(x + 0.5 - start.x, z + 0.5 - start.z);
            if (home > r + 1) continue;
            cands.push({ x, y, z, d });
        }
    }
    for (let tries = 0; tries < 12 && cands.length; tries++) {
        const idx = Math.floor(rng() * cands.length);
        const c = cands.splice(idx, 1)[0];
        if (safeLine(bot, p, { x: c.x + 0.5, y: c.y, z: c.z + 0.5 }, 1)) return { x: c.x, y: c.y, z: c.z };
    }
    return null;
}

export function safeDirection(bot, yaw, dist = 1.0) {
    if (typeof bot.blockAt !== 'function') return true;
    const p = bot.entity.position;
    const refY = Math.floor(p.y + 0.001);
    for (const extra of [0, 0.6]) {
        const d = dist + extra;
        const x = Math.floor(p.x - Math.sin(yaw) * d);
        const z = Math.floor(p.z - Math.cos(yaw) * d);
        if (safeStandAt(bot, x, z, refY, { margin: 1, up: 1, down: 1 }) === null) return false;
    }
    return true;
}
