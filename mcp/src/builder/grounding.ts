import type { BlockPlacement } from './plans.js';
import { compileArchitecture, type ArchitectureSpec } from './dsl.js';

export type Heightmap = Record<string, number>;

export interface GroundingOptions {
    foundationMaterial?: string;
    maxSkirtDepth?: number;
    targetBaseY?: number;
}

export interface GroundingResult {
    base_y: number;
    min_ground_y: number;
    max_ground_y: number;
    slope_delta: number;
    skirt_blocks: BlockPlacement[];
    skirt_blocks_added: number;
    clearance_columns: number;
    terrain_deltas: Array<{ x: number; z: number; ground_y: number; delta: number }>;
}

const NON_SOLID = new Set([
    'air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava',
    'grass', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'snow', 'dandelion',
    'poppy', 'dead_bush', 'vine', 'oak_leaves', 'spruce_leaves', 'birch_leaves',
    'jungle_leaves', 'acacia_leaves', 'dark_oak_leaves', 'mangrove_leaves', 'cherry_leaves',
]);

export function colKey(x: number, z: number): string {
    return Math.floor(x) + ',' + Math.floor(z);
}

export function groundArchitectureToTerrain(
    spec: ArchitectureSpec,
    heightmap: Heightmap,
    opts: GroundingOptions = {},
): GroundingResult {
    const compiled = compileArchitecture(spec);
    const { minX, maxX, minY, minZ, maxZ } = compiled.bounds;
    const foundationMaterial = opts.foundationMaterial ?? 'cobblestone';
    const maxSkirtDepth = Math.max(1, Math.floor(opts.maxSkirtDepth ?? 8));

    let minGround = Infinity;
    let maxGround = -Infinity;
    const deltas: Array<{ x: number; z: number; ground_y: number; delta: number }> = [];

    for (let x = minX; x <= maxX; x++) {
        for (let z = minZ; z <= maxZ; z++) {
            const gy = heightmap[colKey(x, z)];
            if (typeof gy === 'number' && Number.isFinite(gy)) {
                if (gy < minGround) minGround = gy;
                if (gy > maxGround) maxGround = gy;
            }
        }
    }

    const baseY = opts.targetBaseY ?? (Number.isFinite(minY) ? minY : (Number.isFinite(maxGround) ? maxGround + 1 : 64));
    if (!Number.isFinite(minGround)) minGround = baseY - 1;
    if (!Number.isFinite(maxGround)) maxGround = baseY - 1;

    const lowestFootprintCols = new Set<string>();
    for (const b of compiled.blocks) {
        if (b.y === minY) lowestFootprintCols.add(colKey(b.x, b.z));
    }

    const skirtBlocks: BlockPlacement[] = [];
    let clearanceColumns = 0;

    for (let x = minX; x <= maxX; x++) {
        for (let z = minZ; z <= maxZ; z++) {
            const k = colKey(x, z);
            const gy = heightmap[k];
            if (typeof gy !== 'number' || !Number.isFinite(gy)) continue;
            const delta = baseY - 1 - gy;
            if (delta !== 0) {
                deltas.push({ x, z, ground_y: gy, delta });
            }
            if (delta < 0) {
                clearanceColumns++;
            } else if (delta > 0 && lowestFootprintCols.has(k)) {
                const depth = Math.min(delta, maxSkirtDepth);
                for (let step = 1; step <= depth; step++) {
                    skirtBlocks.push({
                        x,
                        y: baseY - step,
                        z,
                        block: foundationMaterial,
                    });
                }
            }
        }
    }

    return {
        base_y: baseY,
        min_ground_y: minGround,
        max_ground_y: maxGround,
        slope_delta: Math.max(0, maxGround - minGround),
        skirt_blocks: skirtBlocks,
        skirt_blocks_added: skirtBlocks.length,
        clearance_columns: clearanceColumns,
        terrain_deltas: deltas.slice(0, 64),
    };
}

export interface TerrainProbeBridge {
    _probeBlockName?(agent: string, x: number, y: number, z: number): Promise<string | null>;
}

export async function sampleTerrainHeightmap(
    bridge: TerrainProbeBridge,
    agent: string,
    bounds: { minX: number; maxX: number; minZ: number; maxZ: number; startY: number },
    scanDepth = 8,
): Promise<Heightmap> {
    const map: Heightmap = {};
    if (typeof bridge._probeBlockName !== 'function') return map;
    const xSpan = bounds.maxX - bounds.minX + 1;
    const zSpan = bounds.maxZ - bounds.minZ + 1;
    if (xSpan * zSpan > 400) return map;

    for (let x = bounds.minX; x <= bounds.maxX; x++) {
        for (let z = bounds.minZ; z <= bounds.maxZ; z++) {
            for (let y = bounds.startY + 2; y >= bounds.startY - scanDepth; y--) {
                const name = await bridge._probeBlockName(agent, x, y, z).catch(() => null);
                if (name && !NON_SOLID.has(name.toLowerCase())) {
                    map[colKey(x, z)] = y;
                    break;
                }
            }
        }
    }
    return map;
}
