// (T46) Surface / line-of-sight filter for collectBlock. Pure and testable with a fake bot.
//
//  - a candidate with 0 open faces (no air / fluid neighbour) is buried -> rejected;
//  - a candidate under water/lava (fluid above, or open only to fluid) is underwater -> rejected by default;
//  - (T46 shoreline fix) a candidate with water/lava/waterlogged in ANY of its 6 orthogonal neighbours is a
//    shoreline / riverbed block: the bot walks or sinks into the water to mine it -> rejected by default;
//  - (T46 shoreline fix) a candidate whose horizontal neighbour is open (air) with fluid above that neighbour,
//    or fluid with air above it, means the bot stands in water beside it to mine it -> rejected by default;
//  - (T46 dig-under fix) when dry candidates at the ground the bot stands on (or higher) exist, candidates
//    deeper than that ground (y < floor(bot.y) - 1) are dropped: mining them makes the bot dig under itself;
//  - remaining candidates are ranked: line of sight first, then distance + vertical penalty, blocks below the
//    bot's feet get an extra penalty;
//  - if nothing visible is left, the caller reports "No visible surface <block> nearby." honestly.

const OFFSETS = [[0, 1, 0], [0, -1, 0], [0, 0, -1], [0, 0, 1], [1, 0, 0], [-1, 0, 0]];
const HORIZONTAL = [[0, 0, -1], [0, 0, 1], [1, 0, 0], [-1, 0, 0]];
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

/** True when any of the 6 orthogonal neighbours is water/lava/waterlogged (shoreline, riverbank, riverbed). */
export function touchesFluid(bot, pos) {
    for (const o of OFFSETS) {
        if (isFluidBlock(neighbour(bot, pos, o))) return true;
    }
    return false;
}

/**
 * True when the bot would stand in water next to the block to mine it:
 *  - a horizontal neighbour is air and the block above that neighbour is fluid (water flowing over a ledge beside it), or
 *  - a horizontal neighbour is fluid and the block above that neighbour is air (open water beside it, the bot swims there).
 */
export function standsInFluidBeside(bot, pos) {
    for (const o of HORIZONTAL) {
        const side = neighbour(bot, pos, o);
        if (!side) continue;
        const aboveSide = neighbour(bot, pos, [o[0], 1, o[2]]);
        if (isAirBlock(side) && isFluidBlock(aboveSide)) return true;
    }
    return false;
}

export function isUnderwater(bot, pos) {
    const self = (() => { try { return bot.blockAt(pos); } catch { return null; } })();
    if (self && isFluidBlock(self) && !AIR.has(self.name) && self.name !== 'water' && self.name !== 'lava') return true; // waterlogged
    const f = inspectFaces(bot, pos);
    if (f.aboveFluid) return true;
    if (f.air === 0 && f.fluid > 0) return true;
    // shoreline / riverbank: water touching any side (or below) puts the bot in the water when it mines the block
    if (f.fluid > 0) return true;
    return standsInFluidBeside(bot, pos);
}

function dist(a, b) {
    const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Filter + rank collectBlock candidates.
 * @param bot mineflayer bot (blockAt, entity.position, optional canSeeBlock)
 * @param blocks candidate Block objects
 * @param options { allowUnderwater=false, allowBuried=false, verticalWeight=1.5, avoidDiggingUnder=true, belowFeetPenalty=6 }
 * @returns { selected, rejected: { buried, underwater, below } }
 */
export function filterSurfaceBlocks(bot, blocks, options = {}) {
    const allowUnderwater = options.allowUnderwater ?? false;
    const allowBuried = options.allowBuried ?? false;
    const avoidDiggingUnder = options.avoidDiggingUnder ?? true;
    const belowFeetPenalty = options.belowFeetPenalty ?? 6;
    const vw = options.verticalWeight ?? 1.5;
    const origin = bot?.entity?.position;
    const feetY = origin ? Math.floor(origin.y) : null;
    const rejected = { buried: 0, underwater: 0, below: 0 };
    let scored = [];
    (blocks ?? []).forEach((block, index) => {
        const pos = block?.position;
        if (!pos) { scored.push({ block, score: 0, los: null, index, y: null }); return; }
        if (!allowBuried && isBuried(bot, pos)) { rejected.buried++; return; }
        if (!allowUnderwater && isUnderwater(bot, pos)) { rejected.underwater++; return; }
        let los = null;
        if (typeof bot.canSeeBlock === 'function') { try { los = !!bot.canSeeBlock(block); } catch { los = null; } }
        const d = origin ? dist(origin, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 }) : 0;
        const v = origin ? Math.abs(pos.y - feetY) : 0;
        // the block the bot stands on is at feetY - 1; anything lower is below its feet
        const belowFeet = feetY !== null && pos.y < feetY - 1;
        const score = d + vw * v - (los ? 16 : 0) + (belowFeet ? belowFeetPenalty : 0);
        scored.push({ block, score, los, index, y: pos.y });
    });
    if (avoidDiggingUnder && feetY !== null) {
        const groundY = feetY - 1;
        const hasGroundLevel = scored.some(s => s.y !== null && s.y >= groundY);
        if (hasGroundLevel) {
            const keep = [];
            for (const s of scored) {
                if (s.y !== null && s.y < groundY) { rejected.below++; continue; }
                keep.push(s);
            }
            scored = keep;
        }
    }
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
