import type { BlockPlacement, BlocksPlanOp, PlanOp, Vec3Tuple } from './plans.js';

export type CardinalDirection = 'north' | 'south' | 'east' | 'west';

export interface OpeningSpec {
    offset: number;
    yOffset?: number;
    width: number;
    height: number;
    fill?: string;
}

export interface FoundationPart {
    type: 'foundation';
    id?: string;
    from: Vec3Tuple;
    to: Vec3Tuple;
    material: string;
}

export interface WallPart {
    type: 'wall';
    id?: string;
    from: Vec3Tuple;
    to: Vec3Tuple;
    height: number;
    material: string;
    openings?: OpeningSpec[];
}

export interface FloorSlabPart {
    type: 'floor_slab';
    id?: string;
    y: number;
    from: [number, number];
    to: [number, number];
    material: string;
    cutouts?: Array<{ from: [number, number]; to: [number, number] }>;
}

export interface GableRoofPart {
    type: 'gable_roof';
    id?: string;
    baseY: number;
    from: [number, number];
    to: [number, number];
    ridgeAxis: 'x' | 'z';
    material: string;
    gableMaterial?: string;
    overhang?: number;
}

export interface StaircasePart {
    type: 'staircase';
    id?: string;
    start: Vec3Tuple;
    direction: CardinalDirection;
    height: number;
    width?: number;
    material: string;
    supportMaterial?: string;
}

export interface TerracePart {
    type: 'terrace';
    id?: string;
    y: number;
    from: [number, number];
    to: [number, number];
    material: string;
    railing?: string;
    openings?: Array<{ side: CardinalDirection; offset: number; width: number }>;
}

export interface PillarPart {
    type: 'pillar';
    id?: string;
    x: number;
    z: number;
    yFrom: number;
    yTo: number;
    material: string;
}

export interface BoxPart {
    type: 'box';
    id?: string;
    from: Vec3Tuple;
    to: Vec3Tuple;
    material: string;
    hollow?: boolean;
    floor?: string;
    roof?: string;
}

export interface OpeningPart {
    type: 'opening';
    id?: string;
    from: Vec3Tuple;
    to: Vec3Tuple;
    fill?: string;
}

export interface DecorPart {
    type: 'decor';
    id?: string;
    at: Vec3Tuple;
    block: string;
}

export type ArchitecturePart =
    | FoundationPart
    | WallPart
    | FloorSlabPart
    | GableRoofPart
    | StaircasePart
    | TerracePart
    | PillarPart
    | BoxPart
    | OpeningPart
    | DecorPart;

export interface ArchitectureSpec {
    name: string;
    origin?: Vec3Tuple;
    parts: ArchitecturePart[];
}

export interface CompiledLayer {
    y: number;
    blocks: BlockPlacement[];
    bom: Record<string, number>;
}

export interface SupportIssue {
    x: number;
    y: number;
    z: number;
    block: string;
    reason: 'unsupported_floating' | 'blocked_stair_headroom' | 'blocked_opening';
}

export interface ArchitectureBounds {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
}

export interface CompiledArchitecture {
    ok: boolean;
    name: string;
    bounds: ArchitectureBounds;
    total_blocks: number;
    layer_count: number;
    layers: CompiledLayer[];
    bom: Record<string, number>;
    issues: SupportIssue[];
    ops: PlanOp[];
    blocks: BlockPlacement[];
}

function keyOf(x: number, y: number, z: number): string {
    return x + ',' + y + ',' + z;
}

function dirDelta(dir: CardinalDirection): [number, number] {
    if (dir === 'north') return [0, -1];
    if (dir === 'south') return [0, 1];
    if (dir === 'east') return [1, 0];
    return [-1, 0];
}

function normRange(a: number, b: number): [number, number] {
    const lo = Math.floor(Math.min(a, b));
    const hi = Math.floor(Math.max(a, b));
    return [lo, hi];
}

const AIR_SET = new Set(['air', 'cave_air', 'void_air']);

export function computeSpecFootprint(spec: ArchitectureSpec): { minX: number; maxX: number; minZ: number; maxZ: number; minY: number; maxY: number } {
    const compiled = compileArchitecture(spec);
    return compiled.bounds;
}

export function compileArchitecture(
    spec: ArchitectureSpec,
    extraBlocks: BlockPlacement[] = [],
): CompiledArchitecture {
    const ox = Math.floor(spec.origin?.[0] ?? 0);
    const oy = Math.floor(spec.origin?.[1] ?? 0);
    const oz = Math.floor(spec.origin?.[2] ?? 0);

    const voxels = new Map<string, BlockPlacement>();
    const stairHeadroomChecks: Vec3Tuple[] = [];
    const openingChecks: Vec3Tuple[] = [];

    const setVoxel = (x: number, y: number, z: number, block: string) => {
        const ix = Math.floor(x);
        const iy = Math.floor(y);
        const iz = Math.floor(z);
        const b = String(block).trim().toLowerCase();
        const k = keyOf(ix, iy, iz);
        if (!b || AIR_SET.has(b)) {
            voxels.delete(k);
            return;
        }
        voxels.set(k, { x: ix, y: iy, z: iz, block: b });
    };

    for (const b of extraBlocks) {
        setVoxel(b.x, b.y, b.z, b.block);
    }

    const openings: OpeningPart[] = [];
    const decors: DecorPart[] = [];

    for (const part of spec.parts ?? []) {
        if (part.type === 'opening') {
            openings.push(part);
            continue;
        }
        if (part.type === 'decor') {
            decors.push(part);
            continue;
        }
        if (part.type === 'foundation') {
            const [x0, x1] = normRange(ox + part.from[0], ox + part.to[0]);
            const [y0, y1] = normRange(oy + part.from[1], oy + part.to[1]);
            const [z0, z1] = normRange(oz + part.from[2], oz + part.to[2]);
            for (let y = y0; y <= y1; y++) {
                for (let x = x0; x <= x1; x++) {
                    for (let z = z0; z <= z1; z++) {
                        setVoxel(x, y, z, part.material);
                    }
                }
            }
        } else if (part.type === 'wall') {
            const [x0, x1] = normRange(ox + part.from[0], ox + part.to[0]);
            const [z0, z1] = normRange(oz + part.from[2], oz + part.to[2]);
            const baseY = Math.floor(oy + Math.min(part.from[1], part.to[1]));
            const h = Math.max(1, Math.floor(part.height));
            const alongX = (x1 - x0) >= (z1 - z0);
            for (let dy = 0; dy < h; dy++) {
                for (let x = x0; x <= x1; x++) {
                    for (let z = z0; z <= z1; z++) {
                        setVoxel(x, baseY + dy, z, part.material);
                    }
                }
            }
            for (const op of part.openings ?? []) {
                const off = Math.max(0, Math.floor(op.offset));
                const yOff = Math.max(0, Math.floor(op.yOffset ?? 0));
                const ow = Math.max(1, Math.floor(op.width));
                const oh = Math.max(1, Math.floor(op.height));
                for (let dy = 0; dy < oh; dy++) {
                    for (let d = 0; d < ow; d++) {
                        const wx = alongX ? x0 + off + d : x0;
                        const wz = alongX ? z0 : z0 + off + d;
                        const wy = baseY + yOff + dy;
                        setVoxel(wx, wy, wz, op.fill ?? 'air');
                        if (!op.fill || AIR_SET.has(op.fill.toLowerCase())) {
                            openingChecks.push([wx, wy, wz]);
                        }
                    }
                }
            }
        } else if (part.type === 'floor_slab') {
            const y = Math.floor(oy + part.y);
            const [x0, x1] = normRange(ox + part.from[0], ox + part.to[0]);
            const [z0, z1] = normRange(oz + part.from[1], oz + part.to[1]);
            for (let x = x0; x <= x1; x++) {
                for (let z = z0; z <= z1; z++) {
                    setVoxel(x, y, z, part.material);
                }
            }
            for (const cut of part.cutouts ?? []) {
                const [cx0, cx1] = normRange(ox + cut.from[0], ox + cut.to[0]);
                const [cz0, cz1] = normRange(oz + cut.from[1], oz + cut.to[1]);
                for (let x = cx0; x <= cx1; x++) {
                    for (let z = cz0; z <= cz1; z++) {
                        setVoxel(x, y, z, 'air');
                    }
                }
            }
        } else if (part.type === 'terrace') {
            const y = Math.floor(oy + part.y);
            const [x0, x1] = normRange(ox + part.from[0], ox + part.to[0]);
            const [z0, z1] = normRange(oz + part.from[1], oz + part.to[1]);
            for (let x = x0; x <= x1; x++) {
                for (let z = z0; z <= z1; z++) {
                    setVoxel(x, y, z, part.material);
                }
            }
            if (part.railing) {
                for (let x = x0; x <= x1; x++) {
                    setVoxel(x, y + 1, z0, part.railing);
                    setVoxel(x, y + 1, z1, part.railing);
                }
                for (let z = z0; z <= z1; z++) {
                    setVoxel(x0, y + 1, z, part.railing);
                    setVoxel(x1, y + 1, z, part.railing);
                }
                for (const op of part.openings ?? []) {
                    const off = Math.max(0, Math.floor(op.offset));
                    const ow = Math.max(1, Math.floor(op.width));
                    for (let d = 0; d < ow; d++) {
                        if (op.side === 'north') setVoxel(x0 + off + d, y + 1, z0, 'air');
                        else if (op.side === 'south') setVoxel(x0 + off + d, y + 1, z1, 'air');
                        else if (op.side === 'west') setVoxel(x0, y + 1, z0 + off + d, 'air');
                        else setVoxel(x1, y + 1, z0 + off + d, 'air');
                    }
                }
            }
        } else if (part.type === 'gable_roof') {
            const ov = Math.max(0, Math.floor(part.overhang ?? 0));
            const [rawX0, rawX1] = normRange(ox + part.from[0], ox + part.to[0]);
            const [rawZ0, rawZ1] = normRange(oz + part.from[1], oz + part.to[1]);
            const x0 = rawX0 - ov;
            const x1 = rawX1 + ov;
            const z0 = rawZ0 - ov;
            const z1 = rawZ1 + ov;
            const baseY = Math.floor(oy + part.baseY);
            const span = part.ridgeAxis === 'x' ? (z1 - z0) : (x1 - x0);
            const steps = Math.floor(span / 2);
            for (let step = 0; step <= steps; step++) {
                const y = baseY + step;
                if (part.ridgeAxis === 'x') {
                    const za = z0 + step;
                    const zb = z1 - step;
                    for (let x = x0; x <= x1; x++) {
                        setVoxel(x, y, za, part.material);
                        setVoxel(x, y, zb, part.material);
                        if (part.gableMaterial && (x === rawX0 || x === rawX1)) {
                            for (let gz = za + 1; gz < zb; gz++) {
                                setVoxel(x, y, gz, part.gableMaterial);
                            }
                        }
                    }
                } else {
                    const xa = x0 + step;
                    const xb = x1 - step;
                    for (let z = z0; z <= z1; z++) {
                        setVoxel(xa, y, z, part.material);
                        setVoxel(xb, y, z, part.material);
                        if (part.gableMaterial && (z === rawZ0 || z === rawZ1)) {
                            for (let gx = xa + 1; gx < xb; gx++) {
                                setVoxel(gx, y, z, part.gableMaterial);
                            }
                        }
                    }
                }
            }
        } else if (part.type === 'staircase') {
            const [dx, dz] = dirDelta(part.direction);
            const px = dz === 0 ? 0 : 1;
            const pz = dx === 0 ? 0 : 1;
            const h = Math.max(1, Math.floor(part.height));
            const w = Math.max(1, Math.floor(part.width ?? 1));
            const sx = Math.floor(ox + part.start[0]);
            const sy = Math.floor(oy + part.start[1]);
            const sz = Math.floor(oz + part.start[2]);
            for (let step = 0; step < h; step++) {
                for (let side = 0; side < w; side++) {
                    const bx = sx + dx * step + px * side;
                    const by = sy + step;
                    const bz = sz + dz * step + pz * side;
                    setVoxel(bx, by, bz, part.material);
                    if (part.supportMaterial && step > 0) {
                        setVoxel(bx, by - 1, bz, part.supportMaterial);
                    }
                    stairHeadroomChecks.push([bx, by + 1, bz]);
                    stairHeadroomChecks.push([bx, by + 2, bz]);
                }
            }
        } else if (part.type === 'pillar') {
            const x = Math.floor(ox + part.x);
            const z = Math.floor(oz + part.z);
            const [y0, y1] = normRange(oy + part.yFrom, oy + part.yTo);
            for (let y = y0; y <= y1; y++) {
                setVoxel(x, y, z, part.material);
            }
        } else if (part.type === 'box') {
            const [x0, x1] = normRange(ox + part.from[0], ox + part.to[0]);
            const [y0, y1] = normRange(oy + part.from[1], oy + part.to[1]);
            const [z0, z1] = normRange(oz + part.from[2], oz + part.to[2]);
            const hollow = part.hollow !== false;
            for (let y = y0; y <= y1; y++) {
                for (let x = x0; x <= x1; x++) {
                    for (let z = z0; z <= z1; z++) {
                        if (y === y0 && part.floor) {
                            setVoxel(x, y, z, part.floor);
                        } else if (y === y1 && part.roof) {
                            setVoxel(x, y, z, part.roof);
                        } else if (!hollow || x === x0 || x === x1 || z === z0 || z === z1) {
                            setVoxel(x, y, z, part.material);
                        }
                    }
                }
            }
        }
    }

    for (const op of openings) {
        const [x0, x1] = normRange(ox + op.from[0], ox + op.to[0]);
        const [y0, y1] = normRange(oy + op.from[1], oy + op.to[1]);
        const [z0, z1] = normRange(oz + op.from[2], oz + op.to[2]);
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                for (let z = z0; z <= z1; z++) {
                    setVoxel(x, y, z, op.fill ?? 'air');
                    if (!op.fill || AIR_SET.has(op.fill.toLowerCase())) {
                        openingChecks.push([x, y, z]);
                    }
                }
            }
        }
    }

    for (const dec of decors) {
        setVoxel(ox + dec.at[0], oy + dec.at[1], oz + dec.at[2], dec.block);
    }

    const allBlocks = [...voxels.values()];
    if (allBlocks.length === 0) {
        return {
            ok: false,
            name: spec.name,
            bounds: { minX: ox, maxX: ox, minY: oy, maxY: oy, minZ: oz, maxZ: oz },
            total_blocks: 0,
            layer_count: 0,
            layers: [],
            bom: {},
            issues: [],
            ops: [],
            blocks: [],
        };
    }

    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    const byLayer = new Map<number, BlockPlacement[]>();
    const totalBom: Record<string, number> = {};

    for (const b of allBlocks) {
        if (b.x < minX) minX = b.x;
        if (b.x > maxX) maxX = b.x;
        if (b.y < minY) minY = b.y;
        if (b.y > maxY) maxY = b.y;
        if (b.z < minZ) minZ = b.z;
        if (b.z > maxZ) maxZ = b.z;
        let arr = byLayer.get(b.y);
        if (!arr) {
            arr = [];
            byLayer.set(b.y, arr);
        }
        arr.push(b);
        totalBom[b.block] = (totalBom[b.block] ?? 0) + 1;
    }

    const sortedYs = [...byLayer.keys()].sort((a, b) => a - b);
    const layers: CompiledLayer[] = [];
    const ops: PlanOp[] = [];
    const orderedBlocks: BlockPlacement[] = [];
    const issues: SupportIssue[] = [];
    const placedSet = new Set<string>();

    for (const y of sortedYs) {
        const raw = byLayer.get(y) ?? [];
        raw.sort((a, b) => (a.x - b.x) || (a.z - b.z));
        const layerBom: Record<string, number> = {};
        const layerKeys = new Set(raw.map((b) => keyOf(b.x, b.y, b.z)));

        for (const b of raw) {
            layerBom[b.block] = (layerBom[b.block] ?? 0) + 1;
            if (y > minY) {
                const below = placedSet.has(keyOf(b.x, b.y - 1, b.z));
                const horiz =
                    placedSet.has(keyOf(b.x + 1, b.y, b.z)) ||
                    placedSet.has(keyOf(b.x - 1, b.y, b.z)) ||
                    placedSet.has(keyOf(b.x, b.y, b.z + 1)) ||
                    placedSet.has(keyOf(b.x, b.y, b.z - 1)) ||
                    layerKeys.has(keyOf(b.x + 1, b.y, b.z)) ||
                    layerKeys.has(keyOf(b.x - 1, b.y, b.z)) ||
                    layerKeys.has(keyOf(b.x, b.y, b.z + 1)) ||
                    layerKeys.has(keyOf(b.x, b.y, b.z - 1));
                if (!below && !horiz) {
                    issues.push({ x: b.x, y: b.y, z: b.z, block: b.block, reason: 'unsupported_floating' });
                }
            }
            placedSet.add(keyOf(b.x, b.y, b.z));
            orderedBlocks.push(b);
        }

        layers.push({ y, blocks: raw, bom: layerBom });
        const op: BlocksPlanOp = { op: 'blocks', blocks: raw };
        ops.push(op);
    }

    for (const [sx, sy, sz] of stairHeadroomChecks) {
        const blocker = voxels.get(keyOf(sx, sy, sz));
        if (blocker && !blocker.block.includes('stairs') && !blocker.block.includes('torch')) {
            issues.push({ x: sx, y: sy, z: sz, block: blocker.block, reason: 'blocked_stair_headroom' });
        }
    }

    for (const [oxp, oyp, ozp] of openingChecks) {
        const blocker = voxels.get(keyOf(oxp, oyp, ozp));
        if (blocker && !blocker.block.includes('door') && !blocker.block.includes('glass') && !blocker.block.includes('torch')) {
            issues.push({ x: oxp, y: oyp, z: ozp, block: blocker.block, reason: 'blocked_opening' });
        }
    }

    return {
        ok: issues.length === 0,
        name: spec.name,
        bounds: { minX, maxX, minY, maxY, minZ, maxZ },
        total_blocks: orderedBlocks.length,
        layer_count: layers.length,
        layers,
        bom: totalBom,
        issues,
        ops,
        blocks: orderedBlocks,
    };
}
