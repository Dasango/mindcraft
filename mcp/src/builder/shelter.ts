import { parseScanBlocks } from '../live/index.js';

export interface ShelterInspection {
    agent: string;
    seed: [number, number, number];
    enclosed: boolean;
    interior_volume: number;
    floor_area: number;
    roof_hole_count: number;
    roof_holes: [number, number, number][];
    wall_opening_count: number;
    wall_openings: [number, number, number][];
    doors: number;
    lighting: { count: number; lit: boolean };
    interior_bounds: { from: [number, number, number]; to: [number, number, number] } | null;
}

export interface NearestPlace {
    key: string;
    fact: string;
    pos: [number, number, number];
    distance: number;
    at_place: boolean;
}

const PASSABLE_EXACT = new Set([
    'air', 'cave_air', 'void_air', 'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch',
    'lantern', 'soul_lantern', 'redstone_torch', 'redstone_wall_torch', 'short_grass',
    'tall_grass', 'fern', 'large_fern', 'dead_bush', 'snow', 'vine', 'glow_lichen',
    'lever', 'tripwire', 'string', 'rail', 'powered_rail', 'detector_rail', 'activator_rail',
]);

export function isAirOrPassable(name: string | undefined): boolean {
    if (!name) return true;
    const n = name.toLowerCase();
    if (PASSABLE_EXACT.has(n)) return true;
    if (n.endsWith('_carpet') || n.endsWith('_button') || n.endsWith('_pressure_plate') || n.endsWith('_sign') || n.endsWith('_hanging_sign') || n.endsWith('_banner') || n.endsWith('_candle')) {
        return true;
    }
    return false;
}

export function isDoorLike(name: string | undefined): boolean {
    if (!name) return false;
    const n = name.toLowerCase();
    return n.endsWith('_door') || n.endsWith('_gate') || n.endsWith('_trapdoor');
}

export function isLightBlock(name: string | undefined): boolean {
    if (!name) return false;
    const n = name.toLowerCase();
    return n.includes('torch') || n.includes('lantern') || n === 'glowstone' || n === 'shroomlight'
        || n === 'jack_o_lantern' || n === 'redstone_lamp' || n === 'end_rod' || n.endsWith('_froglight')
        || n.endsWith('_candle');
}

export function isSolidSurface(name: string | undefined): boolean {
    if (!name) return false;
    const n = name.toLowerCase();
    if (isAirOrPassable(n)) return false;
    if (n === 'water' || n === 'lava' || n === 'flowing_water' || n === 'flowing_lava') return false;
    return true;
}

function parseScanLines(raw: string): Map<string, string> {
    const grid = new Map<string, string>();
    const re = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*:\s*([a-z0-9_:-]+)/gim;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
        const key = `${m[1]},${m[2]},${m[3]}`;
        grid.set(key, m[4]!.toLowerCase());
    }
    return grid;
}

export async function scanBoxToMap(
    bridge: any,
    agent: string,
    x1: number,
    y1: number,
    z1: number,
    x2: number,
    y2: number,
    z2: number,
): Promise<Map<string, string>> {
    const minX = Math.min(Math.floor(x1), Math.floor(x2));
    const maxX = Math.max(Math.floor(x1), Math.floor(x2));
    const minY = Math.min(Math.floor(y1), Math.floor(y2));
    const maxY = Math.max(Math.floor(y1), Math.floor(y2));
    const minZ = Math.min(Math.floor(z1), Math.floor(z2));
    const maxZ = Math.max(Math.floor(z1), Math.floor(z2));
    const grid = new Map<string, string>();
    const maxAxis = 12;
    for (let cx = minX; cx <= maxX; cx += maxAxis) {
        const ex = Math.min(maxX, cx + maxAxis - 1);
        for (let cy = minY; cy <= maxY; cy += maxAxis) {
            const ey = Math.min(maxY, cy + maxAxis - 1);
            for (let cz = minZ; cz <= maxZ; cz += maxAxis) {
                const ez = Math.min(maxZ, cz + maxAxis - 1);
                const res = await bridge.runCommand(agent, 'scanBlocks', {
                    x1: cx, y1: cy, z1: cz, x2: ex, y2: ey, z2: ez,
                }, { timeout_ms: 15000 });
                if (typeof res?.result === 'string') {
                    const parsed = parseScanBlocks(res.result);
                    if (parsed.layers && parsed.origin) {
                        const { x1: ox, z1: oz } = parsed.origin;
                        for (const [ys, rows] of Object.entries(parsed.layers)) {
                            const py = Number(ys);
                            for (let zi = 0; zi < rows.length; zi++) {
                                const row = rows[zi]!;
                                for (let xi = 0; xi < row.length; xi++) {
                                    grid.set(`${ox + xi},${py},${oz + zi}`, String(row[xi] ?? 'air').toLowerCase());
                                }
                            }
                        }
                    } else {
                        for (const [k, v] of parseScanLines(res.result)) {
                            grid.set(k, v);
                        }
                    }
                }
            }
        }
    }
    return grid;
}

const NEIGHBORS_6: readonly [number, number, number][] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
];

const NEIGHBORS_4: readonly [number, number][] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
];

export async function inspectShelter(
    bridge: any,
    agent: string,
    opts: {
        seed?: [number, number, number];
        center?: [number, number, number];
        radius?: number;
        height?: number;
        max_samples?: number;
    } = {},
): Promise<ShelterInspection> {
    const state = bridge.states?.[agent] ?? await bridge.getState(agent, 2500);
    const botPos = state?.gameplay?.position;
    const rawSeed = opts.seed ?? opts.center ?? (botPos ? [Math.floor(botPos.x), Math.floor(botPos.y), Math.floor(botPos.z)] : [0, 64, 0]);
    const sx = Math.floor(rawSeed[0]);
    const sy = Math.floor(rawSeed[1]);
    const sz = Math.floor(rawSeed[2]);
    const radius = Math.max(2, Math.min(12, Math.floor(opts.radius ?? 8)));
    const height = Math.max(3, Math.min(10, Math.floor(opts.height ?? 7)));
    const maxSamples = Math.max(1, Math.min(50, Math.floor(opts.max_samples ?? 12)));

    const minX = sx - radius;
    const maxX = sx + radius;
    const minZ = sz - radius;
    const maxZ = sz + radius;
    const minY = sy - 2;
    const maxY = sy + height;
    const skyCheckTop = maxY + 2;

    const grid = await scanBoxToMap(bridge, agent, minX, minY, minZ, maxX, skyCheckTop, maxZ);
    const at = (x: number, y: number, z: number) => grid.get(`${x},${y},${z}`) ?? 'air';

    let start: [number, number, number] | null = null;
    if (isAirOrPassable(at(sx, sy, sz))) {
        start = [sx, sy, sz];
    } else {
        const probes: [number, number, number][] = [
            [sx, sy + 1, sz],
            [sx + 1, sy, sz],
            [sx - 1, sy, sz],
            [sx, sy, sz + 1],
            [sx, sy, sz - 1],
            [sx, sy - 1, sz],
        ];
        for (const p of probes) {
            if (isAirOrPassable(at(p[0], p[1], p[2]))) {
                start = p;
                break;
            }
        }
    }

    if (!start) {
        return {
            agent,
            seed: [sx, sy, sz],
            enclosed: false,
            interior_volume: 0,
            floor_area: 0,
            roof_hole_count: 0,
            roof_holes: [],
            wall_opening_count: 0,
            wall_openings: [],
            doors: 0,
            lighting: { count: 0, lit: false },
            interior_bounds: null,
        };
    }

    const skyCache = new Map<string, boolean>();
    const hasOpenSky = (x: number, y: number, z: number): boolean => {
        const key = `${x},${y},${z}`;
        const cached = skyCache.get(key);
        if (cached !== undefined) return cached;
        for (let cy = y; cy <= skyCheckTop; cy++) {
            if (!isAirOrPassable(at(x, cy, z))) {
                skyCache.set(key, false);
                return false;
            }
        }
        skyCache.set(key, true);
        return true;
    };

    const hasSolidHorizontalNeighbor = (x: number, y: number, z: number): boolean => {
        for (const [dx, dz] of NEIGHBORS_4) {
            if (!isAirOrPassable(at(x + dx, y, z + dz))) return true;
        }
        return false;
    };

    const visited = new Set<string>();
    const queue: [number, number, number][] = [start];
    visited.add(`${start[0]},${start[1]},${start[2]}`);

    const floorCols = new Set<string>();
    const doorCoords = new Set<string>();
    const lightCoords = new Set<string>();
    const roofHoleCols = new Map<string, [number, number, number]>();
    const wallOpeningMap = new Map<string, [number, number, number]>();

    let bMinX = start[0], bMaxX = start[0];
    let bMinY = start[1], bMaxY = start[1];
    let bMinZ = start[2], bMaxZ = start[2];
    const maxVisited = 6000;

    let head = 0;
    while (head < queue.length && visited.size < maxVisited) {
        const [x, y, z] = queue[head++]!;
        if (x < bMinX) bMinX = x;
        if (x > bMaxX) bMaxX = x;
        if (y < bMinY) bMinY = y;
        if (y > bMaxY) bMaxY = y;
        if (z < bMinZ) bMinZ = z;
        if (z > bMaxZ) bMaxZ = z;

        const curBlock = at(x, y, z);
        if (isLightBlock(curBlock)) lightCoords.add(`${x},${y},${z}`);
        if (isSolidSurface(at(x, y - 1, z))) floorCols.add(`${x},${z}`);

        const onHorizBoundary = x === minX || x === maxX || z === minZ || z === maxZ;
        if (onHorizBoundary) {
            const wKey = `${x},${y},${z}`;
            if (!wallOpeningMap.has(wKey)) wallOpeningMap.set(wKey, [x, y, z]);
        }

        const openSky = hasOpenSky(x, y, z);
        if (openSky) {
            const colKey = `${x},${z}`;
            let holeY = y;
            for (let ry = maxY; ry >= y; ry--) {
                if (hasSolidHorizontalNeighbor(x, ry, z)) {
                    holeY = ry;
                    break;
                }
            }
            const prev = roofHoleCols.get(colKey);
            if (!prev || holeY > prev[1]) {
                roofHoleCols.set(colKey, [x, holeY, z]);
            }
        }

        for (const [dx, dy, dz] of NEIGHBORS_6) {
            const nx = x + dx;
            const ny = y + dy;
            const nz = z + dz;
            if (nx < minX || nx > maxX || ny < minY || ny > maxY || nz < minZ || nz > maxZ) continue;
            const nb = at(nx, ny, nz);
            if (isDoorLike(nb)) {
                doorCoords.add(`${nx},${ny},${nz}`);
                continue;
            }
            if (isLightBlock(nb)) {
                lightCoords.add(`${nx},${ny},${nz}`);
            }
            if (!isAirOrPassable(nb)) continue;
            if (openSky && dy > 0 && ny > sy + 1) continue;
            if (openSky && y > sy + 1 && !hasSolidHorizontalNeighbor(x, y, z)) continue;
            const nKey = `${nx},${ny},${nz}`;
            if (visited.has(nKey)) continue;
            visited.add(nKey);
            queue.push([nx, ny, nz]);
        }
    }

    const roofHoles = [...roofHoleCols.values()];
    const wallOpenings = [...wallOpeningMap.values()];

    return {
        agent,
        seed: start,
        enclosed: roofHoles.length === 0 && wallOpenings.length === 0 && visited.size > 0,
        interior_volume: visited.size,
        floor_area: floorCols.size,
        roof_hole_count: roofHoles.length,
        roof_holes: roofHoles.slice(0, maxSamples),
        wall_opening_count: wallOpenings.length,
        wall_openings: wallOpenings.slice(0, maxSamples),
        doors: Math.ceil(doorCoords.size / 2),
        lighting: { count: lightCoords.size, lit: lightCoords.size > 0 },
        interior_bounds: { from: [bMinX, bMinY, bMinZ], to: [bMaxX, bMaxY, bMaxZ] },
    };
}

export function findNearestSavedPlace(
    entries: Array<{ key?: string; fact?: string; category?: string; coords?: number[] | null; tier?: string; resolved?: boolean }>,
    pos: { x: number; y: number; z: number } | null | undefined,
    threshold = 12,
): NearestPlace | null {
    if (!pos || !Array.isArray(entries) || entries.length === 0) return null;
    let best: NearestPlace | null = null;
    for (const e of entries) {
        if (e.resolved) continue;
        if (!Array.isArray(e.coords) || e.coords.length < 3) continue;
        const [x, y, z] = e.coords;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        const d = Math.hypot(pos.x - x!, pos.y - y!, pos.z - z!);
        if (!best || d < best.distance) {
            best = {
                key: String(e.key ?? e.fact ?? 'place'),
                fact: String(e.fact ?? e.key ?? ''),
                pos: [Math.round(x!), Math.round(y!), Math.round(z!)],
                distance: Math.round(d * 10) / 10,
                at_place: d <= threshold,
            };
        }
    }
    return best;
}
