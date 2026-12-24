import { parseScanBlocks, mergeLayers } from '../live/index.js';

export interface ShelterInspectionOptions {
    from?: [number, number, number];
    to?: [number, number, number];
    center?: [number, number, number];
    radius?: number;
    height?: number;
    max_samples?: number;
}

export interface ShelterInspectionResult {
    agent: string;
    bounds: { from: [number, number, number]; to: [number, number, number] };
    roof_y: number;
    enclosed: boolean;
    roof_hole_count: number;
    roof_holes: [number, number, number][];
    wall_gap_count: number;
    wall_gaps: [number, number, number][];
    doors: number;
    lighting: { count: number; lit: boolean };
    error?: string;
}

export interface NearestPlaceInfo {
    key: string;
    pos: [number, number, number];
    distance: number;
    at_place: boolean;
}

function isAirOrPassable(name: string | null | undefined): boolean {
    return !name || name === 'air' || name === 'cave_air' || name === 'void_air';
}

function isDoorLike(name: string | null | undefined): boolean {
    return Boolean(name && /(?:^|_)(?:door|gate|trapdoor|glass|pane)(?:$|_)/.test(name));
}

function isLightBlock(name: string | null | undefined): boolean {
    return Boolean(name && /(?:torch|lantern|glowstone|shroomlight|jack_o_lantern|redstone_lamp|campfire|candle|froglight|beacon)/.test(name));
}

function isSolidStructural(name: string | null | undefined): boolean {
    if (!name || isAirOrPassable(name) || name === 'water' || name === 'lava' || name === 'unloaded' || name === '?') return false;
    return !/(?:grass|fern|flower|carpet|snow|vine|torch|sign|button|pressure_plate|rail|sapling|bed|leaves|dandelion|poppy|tulip|orchid|allium|bluet|daisy|cornflower|lily)/.test(name);
}

export function extractCoordsFromText(text: string | null | undefined): [number, number, number] | null {
    if (!text) return null;
    const bracket = /\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/.exec(text);
    const m = bracket ?? /(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/.exec(text);
    if (!m) return null;
    const x = Number(m[1]), y = Number(m[2]), z = Number(m[3]);
    if (![x, y, z].every(Number.isFinite)) return null;
    return [Math.round(x), Math.round(y), Math.round(z)];
}

export function findNearestSavedPlace(
    facts: Array<{ key?: string; text?: string; tier?: string; category?: string; importance?: string; resolved?: boolean; expiresAt?: number | null }>,
    pos: { x: number; y: number; z: number } | null | undefined,
    atRadius: number = 8,
    now: number = Date.now()
): NearestPlaceInfo | null {
    if (!pos || ![pos.x, pos.y, pos.z].every(Number.isFinite)) return null;
    let best: NearestPlaceInfo | null = null;
    for (const f of facts) {
        if (!f || f.resolved) continue;
        if (typeof f.expiresAt === 'number' && f.expiresAt <= now) continue;
        const eligible = f.tier === 'permanent' || f.category === 'place' || f.importance === 'core';
        if (!eligible) continue;
        const coords = extractCoordsFromText(f.text ?? '');
        if (!coords) continue;
        const dist = Math.hypot(pos.x - coords[0], pos.y - coords[1], pos.z - coords[2]);
        if (!best || dist < best.distance) {
            best = {
                key: String(f.key ?? 'place'),
                pos: coords,
                distance: Math.round(dist * 10) / 10,
                at_place: dist <= atRadius,
            };
        }
    }
    return best;
}

export async function scanBoxToMap(
    bridge: any,
    agent: string,
    x1: number,
    y1: number,
    z1: number,
    x2: number,
    y2: number,
    z2: number
): Promise<Map<string, string>> {
    const grid = new Map<string, string>();
    const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
    const minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
    const minZ = Math.min(z1, z2), maxZ = Math.max(z1, z2);
    const volume = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
    let results: any[] = [];
    if (volume <= 4096) {
        const res = await bridge.runCommand(agent, 'scanBlocks', { x1: minX, y1: minY, z1: minZ, x2: maxX, y2: maxY, z2: maxZ }, { timeout_ms: 20000 });
        if (!res?.error) {
            const parsed = parseScanBlocks(res?.result);
            if (parsed.layers) results = [parsed];
            else if (parsed.error && /too large/i.test(parsed.error) && typeof bridge._scanRegion === 'function') {
                const sub = await bridge._scanRegion(agent, { x1: minX, y1: minY, z1: minZ, x2: maxX, y2: maxY, z2: maxZ });
                results = Array.isArray(sub?.results) ? sub.results : [];
            }
        }
    } else if (typeof bridge._scanRegion === 'function') {
        const sub = await bridge._scanRegion(agent, { x1: minX, y1: minY, z1: minZ, x2: maxX, y2: maxY, z2: maxZ });
        results = Array.isArray(sub?.results) ? sub.results : [];
    }
    if (!results.length) return grid;
    const merged = mergeLayers(results);
    const ox = Math.min(...results.map((r: any) => r.origin.x1));
    const oz = Math.min(...results.map((r: any) => r.origin.z1));
    for (const [yKey, rows] of Object.entries(merged)) {
        const y = Number(yKey);
        for (let zi = 0; zi < rows.length; zi++) {
            const row = rows[zi]!;
            for (let xi = 0; xi < row.length; xi++) {
                const name = row[xi];
                if (name && name !== 'unloaded' && name !== '?') {
                    grid.set(`${ox + xi},${y},${oz + zi}`, name);
                }
            }
        }
    }
    return grid;
}

export async function inspectShelter(
    bridge: any,
    agent: string,
    opts: ShelterInspectionOptions = {}
): Promise<ShelterInspectionResult> {
    const maxSamples = Math.max(1, Math.min(50, Math.floor(opts.max_samples ?? 20)));
    let x1: number, y1: number, z1: number, x2: number, y2: number, z2: number;
    const explicit = Boolean(opts.from && opts.to);
    if (opts.from && opts.to) {
        x1 = Math.floor(Math.min(opts.from[0], opts.to[0]));
        y1 = Math.floor(Math.min(opts.from[1], opts.to[1]));
        z1 = Math.floor(Math.min(opts.from[2], opts.to[2]));
        x2 = Math.floor(Math.max(opts.from[0], opts.to[0]));
        y2 = Math.floor(Math.max(opts.from[1], opts.to[1]));
        z2 = Math.floor(Math.max(opts.from[2], opts.to[2]));
    } else {
        let center = opts.center;
        if (!center) {
            const st = await bridge.getState(agent, 2500);
            const p = st?.gameplay?.position;
            if (!p || ![p.x, p.y, p.z].every(Number.isFinite)) {
                return {
                    agent,
                    bounds: { from: [0, 0, 0], to: [0, 0, 0] },
                    roof_y: 0,
                    enclosed: false,
                    roof_hole_count: 0,
                    roof_holes: [],
                    wall_gap_count: 0,
                    wall_gaps: [],
                    doors: 0,
                    lighting: { count: 0, lit: false },
                    error: 'Could not determine bot position for shelter inspection.',
                };
            }
            center = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)];
        }
        const r = Math.max(2, Math.min(10, Math.floor(opts.radius ?? 5)));
        const h = Math.max(3, Math.min(8, Math.floor(opts.height ?? 5)));
        x1 = center[0] - r;
        y1 = center[1] - 1;
        z1 = center[2] - r;
        x2 = center[0] + r;
        y2 = center[1] + h;
        z2 = center[2] + r;
    }

    const grid = await scanBoxToMap(bridge, agent, x1, y1, z1, x2, y2 + 1, z2);
    if (!grid.size) {
        return {
            agent,
            bounds: { from: [x1, y1, z1], to: [x2, y2, z2] },
            roof_y: y2,
            enclosed: false,
            roof_hole_count: 0,
            roof_holes: [],
            wall_gap_count: 0,
            wall_gaps: [],
            doors: 0,
            lighting: { count: 0, lit: false },
            error: 'scanBlocks returned no block data for the requested region.',
        };
    }

    const at = (x: number, y: number, z: number): string | undefined => grid.get(`${x},${y},${z}`);

    let wx1 = x1, wx2 = x2, wz1 = z1, wz2 = z2;
    let roofY = y2;
    if (!explicit) {
        let bestY = Math.min(y2, y1 + 4);
        let bestSolid = -1;
        for (let y = y1 + 3; y <= y2; y++) {
            let solid = 0;
            for (let x = x1; x <= x2; x++) {
                for (let z = z1; z <= z2; z++) {
                    if (isSolidStructural(at(x, y, z))) solid++;
                }
            }
            if (solid >= 4 && solid >= bestSolid) {
                bestSolid = solid;
                bestY = y;
            }
        }
        roofY = bestY;
    }

    const floorY = y1;
    const doorColumns = new Set<string>();
    let doorBlocks = 0;
    let lightCount = 0;

    for (let x = wx1; x <= wx2; x++) {
        for (let z = wz1; z <= wz2; z++) {
            for (let y = floorY; y <= roofY; y++) {
                const b = at(x, y, z);
                if (isLightBlock(b)) lightCount++;
                if (b && /(?:^|_)door$/.test(b)) {
                    doorBlocks++;
                    doorColumns.add(`${x},${z}`);
                }
            }
        }
    }

    const roofHoleSet = new Set<string>();
    const allRoofHoles: [number, number, number][] = [];
    const ix1 = wx2 - wx1 >= 2 ? wx1 + 1 : wx1;
    const ix2 = wx2 - wx1 >= 2 ? wx2 - 1 : wx2;
    const iz1 = wz2 - wz1 >= 2 ? wz1 + 1 : wz1;
    const iz2 = wz2 - wz1 >= 2 ? wz2 - 1 : wz2;

    const checkRoofCell = (x: number, z: number) => {
        const key = `${x},${roofY},${z}`;
        if (roofHoleSet.has(key)) return;
        const b = at(x, roofY, z);
        const above = at(x, roofY + 1, z);
        if (isAirOrPassable(b) && isAirOrPassable(above)) {
            roofHoleSet.add(key);
            allRoofHoles.push([x, roofY, z]);
        }
    };

    for (let x = ix1; x <= ix2; x++) {
        for (let z = iz1; z <= iz2; z++) {
            checkRoofCell(x, z);
        }
    }
    for (const col of doorColumns) {
        const [dx, dz] = col.split(',').map(Number);
        if (Number.isFinite(dx) && Number.isFinite(dz)) checkRoofCell(dx!, dz!);
    }

    const allWallGaps: [number, number, number][] = [];
    for (let x = wx1; x <= wx2; x++) {
        for (let z = wz1; z <= wz2; z++) {
            const onPerimeter = x === wx1 || x === wx2 || z === wz1 || z === wz2;
            if (!onPerimeter) continue;
            if (doorColumns.has(`${x},${z}`)) continue;
            for (let y = floorY + 1; y < roofY; y++) {
                const b = at(x, y, z);
                if (isAirOrPassable(b)) {
                    allWallGaps.push([x, y, z]);
                } else if (isDoorLike(b)) {
                    continue;
                }
            }
        }
    }

    return {
        agent,
        bounds: { from: [wx1, floorY, wz1], to: [wx2, roofY, wz2] },
        roof_y: roofY,
        enclosed: allRoofHoles.length === 0,
        roof_hole_count: allRoofHoles.length,
        roof_holes: allRoofHoles.slice(0, maxSamples),
        wall_gap_count: allWallGaps.length,
        wall_gaps: allWallGaps.slice(0, maxSamples),
        doors: Math.ceil(doorBlocks / 2),
        lighting: { count: lightCount, lit: lightCount > 0 },
    };
}
