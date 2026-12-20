/**
 * T46 — Realistic surface / line-of-sight block perception. Phase 3B.
 *
 * Pure and Mineflayer-agnostic: the world is accessed through a WorldProbe, so this is unit-testable
 * with fake worlds and trivially adaptable to Mineflayer's bot in later phases.
 *
 *  - a candidate with 0 open faces (no air/fluid neighbour) is buried -> rejected;
 *  - a candidate that is open only to fluid (water/lava), or whose block above is fluid, is underwater -> rejected
 *    by default (drowning traps);
 *  - candidates beyond maxDistance / maxVerticalDelta are out of range;
 *  - optional line of sight boosts ranking, or filters when requireLineOfSight is true;
 *  - deterministic ranking: LOS > top exposed to air > closer > smaller vertical delta > input order.
 */

export interface Vec3 { x: number; y: number; z: number }

export interface BlockCandidate {
    pos: Vec3;
    name: string;
}

export interface WorldProbe {
    /** true when the cell is air (or cave air / void air). */
    isAir(pos: Vec3): boolean;
    /** true when the cell is a fluid (water / lava, including waterlogged? no: fluids only). */
    isFluid(pos: Vec3): boolean;
    hasLineOfSight?(from: Vec3, to: Vec3): boolean;
}

export interface VisibilityOptions {
    /** Default 32 (Euclidean, from observer to block centre). */
    maxDistance?: number;
    /** Default 12 (|dy|). */
    maxVerticalDelta?: number;
    /** Default false: underwater blocks are rejected. */
    allowUnderwater?: boolean;
    /** Default false: when true and probe.hasLineOfSight exists, blocks without LOS are rejected. */
    requireLineOfSight?: boolean;
    /** Max number of results. Default: all. */
    limit?: number;
}

export interface RankedBlockCandidate extends BlockCandidate {
    distance: number;
    verticalDelta: number;
    exposedAirFaces: number;
    openFaces: number;
    topExposedToAir: boolean;
    underwater: boolean;
    lineOfSight: boolean | null;
    score: number;
}

export interface RejectedCounts {
    buried: number;
    underwater: number;
    outOfRange: number;
    noLos: number;
}

export interface SurfaceSelection {
    selected: RankedBlockCandidate[];
    rejectedCounts: RejectedCounts;
    diagnostic: 'no_surface_blocks_visible' | null;
}

export const DEFAULT_MAX_DISTANCE = 32;
export const DEFAULT_MAX_VERTICAL_DELTA = 12;

/** 6 cardinal neighbours: top, bottom, north, south, east, west. */
export const CARDINAL_OFFSETS: readonly Vec3[] = [
    { x: 0, y: 1, z: 0 },
    { x: 0, y: -1, z: 0 },
    { x: 0, y: 0, z: -1 },
    { x: 0, y: 0, z: 1 },
    { x: 1, y: 0, z: 0 },
    { x: -1, y: 0, z: 0 },
];

function offset(p: Vec3, o: Vec3): Vec3 {
    return { x: Math.floor(p.x) + o.x, y: Math.floor(p.y) + o.y, z: Math.floor(p.z) + o.z };
}

interface FaceCounts { air: number; fluid: number; topAir: boolean; aboveFluid: boolean }

function inspectFaces(pos: Vec3, probe: WorldProbe): FaceCounts {
    let air = 0;
    let fluid = 0;
    let topAir = false;
    let aboveFluid = false;
    for (const o of CARDINAL_OFFSETS) {
        const n = offset(pos, o);
        const isTop = o.y === 1;
        if (probe.isAir(n)) {
            air += 1;
            if (isTop) topAir = true;
        } else if (probe.isFluid(n)) {
            fluid += 1;
            if (isTop) aboveFluid = true;
        }
    }
    return { air, fluid, topAir, aboveFluid };
}

/** Number of cardinal neighbours that are air. 0 means no air exposure. */
export function countExposedAirFaces(pos: Vec3, probe: WorldProbe): number {
    return inspectFaces(pos, probe).air;
}

/** Number of cardinal neighbours that are air or fluid (i.e. the block is not fully enclosed by solids). */
export function countOpenFaces(pos: Vec3, probe: WorldProbe): number {
    const f = inspectFaces(pos, probe);
    return f.air + f.fluid;
}

/** Fully enclosed by solid blocks: no air and no fluid neighbour. */
export function isBuriedBlock(pos: Vec3, probe: WorldProbe): boolean {
    return countOpenFaces(pos, probe) === 0;
}

/**
 * Underwater (or under lava): the block above is fluid, or the block has no air exposure and all its
 * open neighbours are fluid. A shoreline block with at least one air face is not underwater.
 */
export function isUnderwaterBlock(pos: Vec3, probe: WorldProbe): boolean {
    const f = inspectFaces(pos, probe);
    if (f.aboveFluid) return true;
    return f.air === 0 && f.fluid > 0;
}

export function euclidean(a: Vec3, b: Vec3): number {
    const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Observer is usually the bot's feet/eye position; distance is measured to the block centre. */
function blockCenter(p: Vec3): Vec3 {
    return { x: Math.floor(p.x) + 0.5, y: Math.floor(p.y) + 0.5, z: Math.floor(p.z) + 0.5 };
}

export function selectVisibleSurfaceBlocks(
    candidates: readonly BlockCandidate[] | null | undefined,
    observerPos: Vec3,
    probe: WorldProbe,
    options: VisibilityOptions = {},
): SurfaceSelection {
    const maxDistance = options.maxDistance ?? DEFAULT_MAX_DISTANCE;
    const maxVerticalDelta = options.maxVerticalDelta ?? DEFAULT_MAX_VERTICAL_DELTA;
    const allowUnderwater = options.allowUnderwater ?? false;
    const losFn = typeof probe.hasLineOfSight === 'function' ? probe.hasLineOfSight.bind(probe) : null;
    const requireLos = (options.requireLineOfSight ?? false) && losFn !== null;
    const rejected: RejectedCounts = { buried: 0, underwater: 0, outOfRange: 0, noLos: 0 };
    const kept: Array<RankedBlockCandidate & { order: number }> = [];
    const list = candidates ?? [];

    list.forEach((c, order) => {
        if (!c || !c.pos) return;
        const center = blockCenter(c.pos);
        const distance = euclidean(observerPos, center);
        const verticalDelta = Math.abs(center.y - observerPos.y);
        if (distance > maxDistance || verticalDelta > maxVerticalDelta) { rejected.outOfRange += 1; return; }
        const f = inspectFaces(c.pos, probe);
        const open = f.air + f.fluid;
        if (open === 0) { rejected.buried += 1; return; }
        const underwater = f.aboveFluid || (f.air === 0 && f.fluid > 0);
        if (underwater && !allowUnderwater) { rejected.underwater += 1; return; }
        let los: boolean | null = null;
        if (losFn) {
            try { los = !!losFn(observerPos, center); } catch { los = null; }
        }
        if (requireLos && los === false) { rejected.noLos += 1; return; }
        // Ranking score: LOS dominates, then top-air exposure, then distance, then vertical delta.
        const score = (los ? 1000 : 0) + (f.topAir ? 100 : 0) + (underwater ? -50 : 0) - distance - verticalDelta * 0.5;
        kept.push({
            pos: { x: c.pos.x, y: c.pos.y, z: c.pos.z },
            name: c.name,
            distance,
            verticalDelta,
            exposedAirFaces: f.air,
            openFaces: open,
            topExposedToAir: f.topAir,
            underwater,
            lineOfSight: los,
            score,
            order,
        });
    });

    kept.sort((a, b) =>
        (Number(b.lineOfSight === true) - Number(a.lineOfSight === true))
        || (Number(b.topExposedToAir) - Number(a.topExposedToAir))
        || (a.distance - b.distance)
        || (a.verticalDelta - b.verticalDelta)
        || (a.order - b.order));

    let selected: RankedBlockCandidate[] = kept.map(({ order: _order, ...rest }) => rest);
    if (options.limit !== undefined && options.limit >= 0) selected = selected.slice(0, options.limit);

    let diagnostic: SurfaceSelection['diagnostic'] = null;
    if (selected.length === 0 && list.length > 0 && rejected.buried + rejected.underwater > 0) {
        diagnostic = 'no_surface_blocks_visible';
    }
    return { selected, rejectedCounts: rejected, diagnostic };
}
