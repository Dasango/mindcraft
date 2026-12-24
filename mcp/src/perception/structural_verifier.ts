import type { BlockPlacement, PlanOp, Vec3Tuple } from '../builder/plans.js';
import { isAirBlock, blockAlreadyMatches } from '../builder/plans.js';

export interface LayerAudit {
    y: number;
    expected: number;
    matched: number;
    missing: number;
    completion_pct: number;
}

export interface EnclosureAudit {
    perimeter_expected: number;
    perimeter_matched: number;
    perimeter_coverage_pct: number;
    roof_expected: number;
    roof_matched: number;
    roof_coverage_pct: number;
    sealed: boolean;
}

export interface PassabilityAudit {
    checked_openings: number;
    blocked_openings: number;
    passable: boolean;
    blocked_positions: Vec3Tuple[];
}

export interface StructuralAuditReport {
    ok: boolean;
    total_expected: number;
    total_matched: number;
    overall_completion_pct: number;
    layers: LayerAudit[];
    missing_count: number;
    missing_blocks: BlockPlacement[];
    stray_count: number;
    stray_blocks: Array<{ x: number; y: number; z: number; found: string; likely_scaffold: boolean }>;
    floating_count: number;
    floating_blocks: Array<{ x: number; y: number; z: number; block: string }>;
    enclosure_integrity: EnclosureAudit;
    passability: PassabilityAudit;
}

const SCAFFOLD_LIKE = new Set([
    'dirt', 'cobblestone', 'oak_planks', 'spruce_planks', 'birch_planks',
    'scaffolding', 'netherrack', 'sand', 'gravel',
]);

function keyOf(x: number, y: number, z: number): string {
    return Math.floor(x) + ',' + Math.floor(y) + ',' + Math.floor(z);
}

export function expandPlanOpsToBlocks(ops: PlanOp[]): BlockPlacement[] {
    const map = new Map<string, BlockPlacement>();
    const put = (x: number, y: number, z: number, block: string) => {
        const ix = Math.floor(x);
        const iy = Math.floor(y);
        const iz = Math.floor(z);
        const k = keyOf(ix, iy, iz);
        if (isAirBlock(block)) {
            map.delete(k);
        } else {
            map.set(k, { x: ix, y: iy, z: iz, block: block.toLowerCase() });
        }
    };

    for (const op of ops ?? []) {
        if (op.op === 'blocks') {
            for (const b of op.blocks ?? []) put(b.x, b.y, b.z, b.block);
        } else if (op.op === 'fill') {
            const x0 = Math.floor(Math.min(op.from[0], op.to[0]));
            const x1 = Math.floor(Math.max(op.from[0], op.to[0]));
            const y0 = Math.floor(Math.min(op.from[1], op.to[1]));
            const y1 = Math.floor(Math.max(op.from[1], op.to[1]));
            const z0 = Math.floor(Math.min(op.from[2], op.to[2]));
            const z1 = Math.floor(Math.max(op.from[2], op.to[2]));
            for (let y = y0; y <= y1; y++) {
                for (let x = x0; x <= x1; x++) {
                    for (let z = z0; z <= z1; z++) {
                        if (op.hollow && x > x0 && x < x1 && y > y0 && y < y1 && z > z0 && z < z1) continue;
                        put(x, y, z, op.block);
                    }
                }
            }
        } else if (op.op === 'clear' || op.op === 'excavate') {
            const x0 = Math.floor(Math.min(op.from[0], op.to[0]));
            const x1 = Math.floor(Math.max(op.from[0], op.to[0]));
            const y0 = Math.floor(Math.min(op.from[1], op.to[1]));
            const y1 = Math.floor(Math.max(op.from[1], op.to[1]));
            const z0 = Math.floor(Math.min(op.from[2], op.to[2]));
            const z1 = Math.floor(Math.max(op.from[2], op.to[2]));
            for (let y = y0; y <= y1; y++) {
                for (let x = x0; x <= x1; x++) {
                    for (let z = z0; z <= z1; z++) {
                        put(x, y, z, 'air');
                    }
                }
            }
        } else if (op.op === 'box') {
            const x0 = Math.floor(Math.min(op.from[0], op.to[0]));
            const x1 = Math.floor(Math.max(op.from[0], op.to[0]));
            const y0 = Math.floor(Math.min(op.from[1], op.to[1]));
            const y1 = Math.floor(Math.max(op.from[1], op.to[1]));
            const z0 = Math.floor(Math.min(op.from[2], op.to[2]));
            const z1 = Math.floor(Math.max(op.from[2], op.to[2]));
            for (let y = y0; y <= y1; y++) {
                for (let x = x0; x <= x1; x++) {
                    for (let z = z0; z <= z1; z++) {
                        if (y === y0 && op.floor) put(x, y, z, op.floor);
                        else if (y === y1 && op.roof) put(x, y, z, op.roof);
                        else if (x === x0 || x === x1 || z === z0 || z === z1) put(x, y, z, op.wall);
                    }
                }
            }
        }
    }
    return [...map.values()];
}

export interface VerifyStructureOptions {
    openings?: Vec3Tuple[];
    maxReported?: number;
}

export function verifyStructure(
    expectedBlocks: BlockPlacement[],
    observedWorld: Record<string, string>,
    opts: VerifyStructureOptions = {},
): StructuralAuditReport {
    const maxReported = Math.max(1, opts.maxReported ?? 40);
    if (expectedBlocks.length === 0) {
        return {
            ok: true,
            total_expected: 0,
            total_matched: 0,
            overall_completion_pct: 100,
            layers: [],
            missing_count: 0,
            missing_blocks: [],
            stray_count: 0,
            stray_blocks: [],
            floating_count: 0,
            floating_blocks: [],
            enclosure_integrity: { perimeter_expected: 0, perimeter_matched: 0, perimeter_coverage_pct: 100, roof_expected: 0, roof_matched: 0, roof_coverage_pct: 100, sealed: true },
            passability: { checked_openings: 0, blocked_openings: 0, passable: true, blocked_positions: [] },
        };
    }

    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    const expectedMap = new Map<string, BlockPlacement>();
    const byLayer = new Map<number, BlockPlacement[]>();

    for (const b of expectedBlocks) {
        const k = keyOf(b.x, b.y, b.z);
        expectedMap.set(k, b);
        if (b.x < minX) minX = b.x;
        if (b.x > maxX) maxX = b.x;
        if (b.y < minY) minY = b.y;
        if (b.y > maxY) maxY = b.y;
        if (b.z < minZ) minZ = b.z;
        if (b.z > maxZ) maxZ = b.z;
        let list = byLayer.get(b.y);
        if (!list) {
            list = [];
            byLayer.set(b.y, list);
        }
        list.push(b);
    }

    const sortedYs = [...byLayer.keys()].sort((a, b) => a - b);
    const layers: LayerAudit[] = [];
    const missing: BlockPlacement[] = [];
    const floating: Array<{ x: number; y: number; z: number; block: string }> = [];
    let totalMatched = 0;
    let perimExpected = 0;
    let perimMatched = 0;
    let roofExpected = 0;
    let roofMatched = 0;

    const isSolidObserved = (x: number, y: number, z: number): boolean => {
        const name = observedWorld[keyOf(x, y, z)];
        return typeof name === 'string' && !isAirBlock(name);
    };

    for (const y of sortedYs) {
        const list = byLayer.get(y) ?? [];
        let matched = 0;
        for (const b of list) {
            const obs = observedWorld[keyOf(b.x, b.y, b.z)];
            const ok = blockAlreadyMatches(obs, b.block);
            const isPerim = b.x === minX || b.x === maxX || b.z === minZ || b.z === maxZ;
            const isRoof = b.y === maxY;
            if (isPerim) perimExpected++;
            if (isRoof) roofExpected++;

            if (ok) {
                matched++;
                totalMatched++;
                if (isPerim) perimMatched++;
                if (isRoof) roofMatched++;
                if (b.y > minY) {
                    const hasSupport =
                        isSolidObserved(b.x, b.y - 1, b.z) ||
                        isSolidObserved(b.x + 1, b.y, b.z) ||
                        isSolidObserved(b.x - 1, b.y, b.z) ||
                        isSolidObserved(b.x, b.y, b.z + 1) ||
                        isSolidObserved(b.x, b.y, b.z - 1);
                    if (!hasSupport) {
                        floating.push({ x: b.x, y: b.y, z: b.z, block: b.block });
                    }
                }
            } else {
                missing.push(b);
            }
        }
        layers.push({
            y,
            expected: list.length,
            matched,
            missing: list.length - matched,
            completion_pct: list.length > 0 ? Number(((matched / list.length) * 100).toFixed(1)) : 100,
        });
    }

    const stray: Array<{ x: number; y: number; z: number; found: string; likely_scaffold: boolean }> = [];
    for (const [k, found] of Object.entries(observedWorld)) {
        if (expectedMap.has(k) || isAirBlock(found)) continue;
        const parts = k.split(',').map(Number);
        const x = parts[0] ?? 0;
        const y = parts[1] ?? 0;
        const z = parts[2] ?? 0;
        if (x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ) {
            stray.push({
                x,
                y,
                z,
                found,
                likely_scaffold: SCAFFOLD_LIKE.has(found.toLowerCase()),
            });
        }
    }

    const blockedOpenings: Vec3Tuple[] = [];
    for (const pos of opts.openings ?? []) {
        const obs = observedWorld[keyOf(pos[0], pos[1], pos[2])];
        if (obs && !isAirBlock(obs) && !obs.toLowerCase().includes('door')) {
            blockedOpenings.push(pos);
        }
    }

    const overallPct = Number(((totalMatched / expectedBlocks.length) * 100).toFixed(1));
    const perimPct = perimExpected > 0 ? Number(((perimMatched / perimExpected) * 100).toFixed(1)) : 100;
    const roofPct = roofExpected > 0 ? Number(((roofMatched / roofExpected) * 100).toFixed(1)) : 100;
    const sealed = perimPct >= 95 && roofPct >= 95;
    const passable = blockedOpenings.length === 0;

    return {
        ok: missing.length === 0 && stray.length === 0 && floating.length === 0 && passable,
        total_expected: expectedBlocks.length,
        total_matched: totalMatched,
        overall_completion_pct: overallPct,
        layers,
        missing_count: missing.length,
        missing_blocks: missing.slice(0, maxReported),
        stray_count: stray.length,
        stray_blocks: stray.slice(0, maxReported),
        floating_count: floating.length,
        floating_blocks: floating.slice(0, maxReported),
        enclosure_integrity: {
            perimeter_expected: perimExpected,
            perimeter_matched: perimMatched,
            perimeter_coverage_pct: perimPct,
            roof_expected: roofExpected,
            roof_matched: roofMatched,
            roof_coverage_pct: roofPct,
            sealed,
        },
        passability: {
            checked_openings: (opts.openings ?? []).length,
            blocked_openings: blockedOpenings.length,
            passable,
            blocked_positions: blockedOpenings.slice(0, maxReported),
        },
    };
}

export interface LiveProbeBridge {
    _probeBlockName?(agent: string, x: number, y: number, z: number): Promise<string | null>;
}

export async function verifyStructureLive(
    bridge: LiveProbeBridge,
    agent: string,
    expectedBlocks: BlockPlacement[],
    opts: VerifyStructureOptions & { scanInterior?: boolean } = {},
): Promise<StructuralAuditReport> {
    const observed: Record<string, string> = {};
    if (typeof bridge._probeBlockName === 'function' && expectedBlocks.length > 0) {
        const probeKeys = new Set<string>();
        for (const b of expectedBlocks) {
            probeKeys.add(keyOf(b.x, b.y, b.z));
            probeKeys.add(keyOf(b.x, b.y - 1, b.z));
        }
        for (const op of opts.openings ?? []) {
            probeKeys.add(keyOf(op[0], op[1], op[2]));
        }
        const keys = [...probeKeys].slice(0, 600);
        for (const k of keys) {
            const [x, y, z] = k.split(',').map(Number);
            if (x === undefined || y === undefined || z === undefined) continue;
            const name = await bridge._probeBlockName(agent, x, y, z).catch(() => null);
            if (name) observed[k] = name;
        }
    }
    return verifyStructure(expectedBlocks, observed, opts);
}
