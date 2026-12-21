// (T46) Surface / line-of-sight filter for collectBlock. Pure and testable with a fake bot.
//
//  - a candidate with 0 open faces (no air / fluid neighbour) is buried -> rejected;
//  - a candidate under water/lava (fluid above, or open only to fluid) is underwater -> rejected by default;
//  - remaining candidates are ranked: line of sight first, then distance + vertical penalty;
//  - if nothing visible is left, the caller reports "No visible surface <block> nearby." honestly.

const OFFSETS = [[0, 1, 0], [0, -1, 0], [0, 0, -1], [0, 0, 1], [1, 0, 0], [-1, 0, 0]];
const AIR = new Set(['air', 'cave_air', 'void_air']);

export function isAirBlock(b) {
    if (!b) return false;
    return AIR.has(b.name);
}

export function isFluidBlock(b) {
    if (!b) return false;
    if (b.name === 'water' || b.name === 'lava' || b.name === 'flowing_water' || b.name === 'flowing_lava' || b.name === 'bubble_column') return true;
    // waterlogged blocks
    try {
        const p = typeof b.getProperties === 'function' ? b.getProperties() : null;
        if (p && (p.waterlogged === true || p.waterlogged === 'true')) return true;
    } catch { /* ignore */ }
    return false;
}

function neighbour(bot, pos, o) {
    const p = pos.offset ? pos.offset(o[0], o[1], o[2]) : { x: pos.x + o[0], y: pos.y + o[1], z: pos.z + o[2] };
    try { return bot.blockAt(p); } catch { return null; }
}

/** Faces of the block at pos: counts of air and fluid neighbours, and whether the block above is fluid. */
export function inspectFaces(bot, pos) {
    let air = 0, fluid = 0, solid = 0, unknown = 0, aboveFluid = false;
    for (const o of OFFSETS) {
        const n = neighbour(bot, pos, o);
        if (!n) { unknown++; continue; }
        if (isAirBlock(n)) air++;
        else if (isFluidBlock(n)) { fluid++; if (o[1] === 1) aboveFluid = true; }
        else solid++;
    }
    return { air, fluid, solid, unknown, aboveFluid };
}

export function isBuried(bot, pos) {
    const f = inspectFaces(bot, pos);
    // unknown (unloaded) neighbours are not counted as open
    return f.air + f.fluid === 0;
}

export function isUnderwater(bot, pos) {
    const self = (() => { try { return bot.blockAt(pos); } catch { return null; } })();
    if (self && isFluidBlock(self) && !AIR.has(self.name) && self.name !== 'water' && self.name !== 'lava') return true; // waterlogged
    const f = inspectFaces(bot, pos);
    if (f.aboveFluid) return true;
    return f.air === 0 && f.fluid > 0;
}

function dist(a, b) {
    const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Filter + rank collectBlock candidates.
 * @param bot mineflayer bot (blockAt, entity.position, optional canSeeBlock)
 * @param blocks candidate Block objects
 * @param options { allowUnderwater=false, allowBuried=false, verticalWeight=1.5 }
 * @returns { selected, rejected: { buried, underwater } }
 */
export function filterSurfaceBlocks(bot, blocks, options = {}) {
    const allowUnderwater = options.allowUnderwater ?? false;
    const allowBuried = options.allowBuried ?? false;
    const vw = options.verticalWeight ?? 1.5;
    const origin = bot?.entity?.position;
    const rejected = { buried: 0, underwater: 0 };
    const scored = [];
    (blocks ?? []).forEach((block, index) => {
        const pos = block?.position;
        if (!pos) { scored.push({ block, score: 0, los: null, index }); return; }
        if (!allowBuried && isBuried(bot, pos)) { rejected.buried++; return; }
        if (!allowUnderwater && isUnderwater(bot, pos)) { rejected.underwater++; return; }
        let los = null;
        if (typeof bot.canSeeBlock === 'function') { try { los = !!bot.canSeeBlock(block); } catch { los = null; } }
        const d = origin ? dist(origin, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 }) : 0;
        const v = origin ? Math.abs(pos.y - Math.floor(origin.y)) : 0;
        const score = d + vw * v - (los ? 16 : 0);
        scored.push({ block, score, los, index });
    });
    scored.sort((a, b) => a.score - b.score || a.index - b.index);
    return { selected: scored.map(s => s.block), rejected };
}

export function noVisibleSurfaceMessage(blockType) {
    return 'No visible surface ' + blockType + ' nearby.';
}

/** Block types that are normally gathered from the surface / exposed faces (not ores, logs or cave stone). */
export const SURFACE_GATHER_TYPES = new Set(['dirt', 'grass_block', 'sand', 'red_sand', 'gravel', 'clay', 'mud', 'podzol',
    'mycelium', 'coarse_dirt', 'rooted_dirt', 'snow_block', 'soul_sand', 'soul_soil']);

export function usesSurfaceFilter(blockType, blocktypes = []) {
    return SURFACE_GATHER_TYPES.has(blockType) || blocktypes.some(t => SURFACE_GATHER_TYPES.has(t));
}
