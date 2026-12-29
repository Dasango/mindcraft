import { scanBoxToMap } from '../builder/shelter.js';
import { fleeTarget } from '../live/index.js';

const HAZARD_FLOOR = new Set([
    'air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava',
    'fire', 'soul_fire', 'cactus', 'magma_block', 'sweet_berry_bush', 'powder_snow',
]);

const PASSABLE_BODY = new Set([
    'air', 'cave_air', 'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern',
    'snow', 'torch', 'wall_torch', 'soul_torch', 'redstone_torch', 'dandelion',
    'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'oxeye_daisy', 'cornflower',
    'lily_of_the_valley', 'vine', 'rail', 'powered_rail', 'detector_rail', 'activator_rail',
    'lever', 'stone_button', 'oak_button', 'tripwire', 'string', 'carpet',
]);

function isSolidSafeFloor(name: string | undefined): boolean {
    if (!name) return false;
    return !HAZARD_FLOOR.has(name);
}

function isPassableBody(name: string | undefined): boolean {
    if (!name) return true;
    if (PASSABLE_BODY.has(name)) return true;
    return name.endsWith('_carpet') || name.endsWith('_button') || name.endsWith('_pressure_plate');
}

function hasMeleeWeapon(state: any): boolean {
    const counts = state?.inventory?.counts ?? {};
    return Object.keys(counts).some((n) => counts[n] > 0 && (n.includes('sword') || (n.includes('axe') && !n.includes('pickaxe'))));
}

function isPlayerSource(bridge: any, agent: string, source: unknown): boolean {
    if (typeof source !== 'string' || !source || source === 'environment' || source === '-') return false;
    const players = bridge.states?.[agent]?.nearby?.playerPositions ?? [];
    if (players.some((p: any) => p?.name === source)) return true;
    if ((bridge.agents ?? []).some((a: any) => a?.name === source)) return true;
    return false;
}

function findPlayerPosInState(bridge: any, agent: string, playerName: string): { x: number; y: number; z: number } | null {
    const players = bridge.states?.[agent]?.nearby?.playerPositions ?? [];
    const hit = players.find((p: any) => p?.name === playerName);
    if (!hit) return null;
    if (Array.isArray(hit.pos) && hit.pos.length >= 3) {
        return { x: Number(hit.pos[0]), y: Number(hit.pos[1]), z: Number(hit.pos[2]) };
    }
    if (hit.position && Number.isFinite(hit.position.x) && Number.isFinite(hit.position.y) && Number.isFinite(hit.position.z)) {
        return { x: Number(hit.position.x), y: Number(hit.position.y), z: Number(hit.position.z) };
    }
    return null;
}

export async function findSafeFleeCandidates(
    bridge: any,
    agent: string,
    botPos: { x: number; y: number; z: number },
    threatPos: { x: number; y: number; z: number },
    distance = 6,
): Promise<Array<{ x: number; y: number; z: number }>> {
    const cx = Math.floor(botPos.x);
    const cy = Math.floor(botPos.y);
    const cz = Math.floor(botPos.z);
    const maxDist = Math.max(2, Math.min(12, Math.round(distance)));
    const scanRadius = Math.min(5, Math.max(4, maxDist));
    const grid = await scanBoxToMap(bridge, agent, cx - scanRadius, cy - 2, cz - scanRadius, cx + scanRadius, cy + 2, cz + scanRadius);

    if (grid.size > 0) {
        const curThreatDist = Math.hypot(cx - threatPos.x, cz - threatPos.z);
        const scored: Array<{ x: number; y: number; z: number; distBot: number; awayGain: number; edgeSafety: number; score: number }> = [];
        for (let x = cx - scanRadius; x <= cx + scanRadius; x++) {
            for (let z = cz - scanRadius; z <= cz + scanRadius; z++) {
                const distBot = Math.hypot(x - cx, z - cz);
                if (distBot < 1.5 || distBot > maxDist + 0.5) continue;
                for (let y = cy - 1; y <= cy + 1; y++) {
                    const floor = grid.get(x + ',' + (y - 1) + ',' + z);
                    const feet = grid.get(x + ',' + y + ',' + z);
                    const head = grid.get(x + ',' + (y + 1) + ',' + z);
                    if (!isSolidSafeFloor(floor) || !isPassableBody(feet) || !isPassableBody(head)) continue;
                    let edgeSafety = 0;
                    const dirs: Array<[number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
                    for (const [dx, dz] of dirs) {
                        const n1 = grid.get((x + dx) + ',' + (y - 1) + ',' + (z + dz));
                        const n2 = grid.get((x + dx) + ',' + (y - 2) + ',' + (z + dz));
                        if (isSolidSafeFloor(n1) || isSolidSafeFloor(n2)) edgeSafety++;
                    }
                    const distThreat = Math.hypot(x - threatPos.x, z - threatPos.z);
                    const awayGain = distThreat - curThreatDist;
                    const stepPenalty = Math.abs(y - cy) * 1.2;
                    const score = awayGain * 3.0 + edgeSafety * 2.2 - stepPenalty - Math.abs(distBot - Math.min(maxDist, 4)) * 0.35;
                    scored.push({ x, y, z, distBot, awayGain, edgeSafety, score });
                }
            }
        }
        const safeInterior = scored.filter((c) => c.edgeSafety >= 2);
        const pool = safeInterior.length > 0 ? safeInterior : scored;
        if (pool.length > 0) {
            pool.sort((a, b) => b.score - a.score);
            const chosen: Array<{ x: number; y: number; z: number }> = [];
            const pushUnique = (c: { x: number; y: number; z: number } | undefined) => {
                if (!c) return;
                if (chosen.some((p) => p.x === c.x && p.y === c.y && p.z === c.z)) return;
                chosen.push({ x: c.x, y: c.y, z: c.z });
            };
            pushUnique(pool[0]);
            pushUnique(pool.find((c) => c.distBot <= 4 && c.awayGain > 0) ?? pool.find((c) => c.distBot <= 4));
            pushUnique(pool.find((c) => c.distBot <= 2.6 && c.awayGain >= -0.5) ?? pool.find((c) => c.distBot <= 2.6));
            return chosen;
        }
    }

    const distances = [...new Set([Math.min(maxDist, 6), 4, 2].filter((d) => d >= 2))];
    const angles = [0, 0.6, -0.6, 1.2, -1.2, 1.9, -1.9];
    const valid: Array<{ x: number; y: number; z: number }> = [];
    let probedAny = false;
    for (const dist of distances) {
        const base = fleeTarget(botPos, threatPos, dist);
        const dx0 = base.x - botPos.x;
        const dz0 = base.z - botPos.z;
        for (const ang of angles) {
            const cos = Math.cos(ang);
            const sin = Math.sin(ang);
            const cand = {
                x: Math.floor(botPos.x + dx0 * cos - dz0 * sin),
                y: Math.floor(botPos.y),
                z: Math.floor(botPos.z + dx0 * sin + dz0 * cos),
            };
            const probe = await bridge.runCommand(agent, 'blockAt', { x: cand.x, y: cand.y - 1, z: cand.z }, { timeout_ms: 1500, _reflex: true });
            if (probe?.error) break;
            const m = /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(probe?.result ?? ''));
            if (!m) break;
            probedAny = true;
            const bname = m[1] ?? '';
            if (isSolidSafeFloor(bname)) {
                const feet = await bridge.runCommand(agent, 'blockAt', { x: cand.x, y: cand.y, z: cand.z }, { timeout_ms: 1500, _reflex: true });
                const fm = /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(feet?.result ?? ''));
                if (!fm?.[1] || isPassableBody(fm[1])) {
                    if (!valid.some((p) => p.x === cand.x && p.y === cand.y && p.z === cand.z)) {
                        valid.push(cand);
                    }
                    break;
                }
            }
        }
        if (valid.length >= 2) break;
    }
    if (valid.length > 0) return valid;
    if (!probedAny) return [fleeTarget(botPos, threatPos, Math.min(maxDist, 6))];
    return [];
}

export async function findSafeFleeTarget(
    bridge: any,
    agent: string,
    botPos: { x: number; y: number; z: number },
    threatPos: { x: number; y: number; z: number },
    distance = 6,
): Promise<{ x: number; y: number; z: number }> {
    const candidates = await findSafeFleeCandidates(bridge, agent, botPos, threatPos, distance);
    return candidates[0] ?? fleeTarget(botPos, threatPos, Math.min(distance, 4));
}

export async function findDryCoverTarget(
    bridge: any,
    agent: string,
    pos: { x: number; y: number; z: number },
    nearestSaved: { pos: [number, number, number]; distance: number } | null,
): Promise<[number, number, number] | null> {
    if (nearestSaved && nearestSaved.distance <= 48) {
        return nearestSaved.pos;
    }
    const cx = Math.floor(pos.x);
    const cy = Math.floor(pos.y);
    const cz = Math.floor(pos.z);
    const grid = await scanBoxToMap(bridge, agent, cx - 6, cy - 1, cz - 6, cx + 6, cy + 5, cz + 6);
    let bestD = Infinity;
    let target: [number, number, number] | null = null;
    for (let x = cx - 6; x <= cx + 6; x++) {
        for (let z = cz - 6; z <= cz + 6; z++) {
            const fl = grid.get(x + ',' + (cy - 1) + ',' + z);
            const b0 = grid.get(x + ',' + cy + ',' + z);
            const b1 = grid.get(x + ',' + (cy + 1) + ',' + z);
            if (!isSolidSafeFloor(fl)) continue;
            if (!isPassableBody(b0) || !isPassableBody(b1)) continue;
            let covered = false;
            for (let ry = cy + 2; ry <= cy + 4; ry++) {
                const rb = grid.get(x + ',' + ry + ',' + z);
                if (isSolidSafeFloor(rb)) {
                    covered = true;
                    break;
                }
            }
            if (covered) {
                const d = Math.hypot(x - cx, z - cz);
                if (d < bestD) {
                    bestD = d;
                    target = [x, cy, z];
                }
            }
        }
    }
    return target;
}

const REFLEX_COOLDOWN_MS = 1000;

function acquireReflexSlot(bridge: any, name: string): boolean {
    const now = Date.now();
    bridge._reflex_busy ??= {};
    bridge._reflex_last ??= {};
    if (bridge._reflex_busy[name]) return false;
    if (now - (bridge._reflex_last[name] ?? 0) < REFLEX_COOLDOWN_MS) return false;
    bridge._reflex_busy[name] = true;
    bridge._reflex_last[name] = now;
    return true;
}

function releaseReflexSlot(bridge: any, name: string): void {
    if (bridge._reflex_busy) bridge._reflex_busy[name] = false;
}

export function reactToDamage(bridge: any, name: any, detail: any): void {
    if (!bridge.chat_watch) return;
    const botNames = new Set(bridge.agents.filter((a: any) => a.in_game).map((a: any) => a.name));
    const source = (detail?.possible_sources ?? []).find((s: any) => !botNames.has(s));
    if (!source) return;
    const hunger = bridge.states?.[name]?.gameplay?.hunger;
    if (hunger === 0) return;
    if (!acquireReflexSlot(bridge, name)) return;
    const playerPos = findPlayerPosInState(bridge, name, source);
    const threat = playerPos ?? { player: source };
    const distance = isPlayerSource(bridge, name, source) ? 4 : 6;
    void (async () => {
        try {
            const r = await bridge.fleeFrom(name, threat, { distance, _reflex: true });
            bridge._pushEvent('knockback_reaction', name, {
                source,
                fled_to: r.flee_to ?? null,
                ok: r.moved ?? false,
                error: r.error ?? null,
            });
        } catch (e: any) {
            bridge._pushEvent('knockback_reaction', name, {
                source,
                error: e?.message ?? String(e),
            });
        } finally {
            releaseReflexSlot(bridge, name);
        }
    })().catch(() => { });
}

export function reactToGameHurt(bridge: any, name: any, gev: any): void {
    if (!bridge.chat_watch || !name) return;
    const now = Date.now();
    const times = ((bridge._hurt_times ??= {})[name] ??= []).filter((t: number) => now - t < 4000);
    times.push(now);
    bridge._hurt_times[name] = times;
    const state = bridge.states[name];
    const pos = state?.gameplay?.position ?? gev?.at ?? null;
    const from = gev?.from ?? null;
    const health = typeof gev?.health === 'number'
        ? gev.health
        : (typeof state?.gameplay?.health === 'number' ? state.gameplay.health : null);
    const indoors = Boolean(state?.surroundings?.indoors);
    const hunger = state?.gameplay?.hunger;
    if (hunger === 0 || gev?.by === 'environment') return;
    const threatAbove = Boolean(
        from && pos && typeof from.y === 'number' && typeof pos.y === 'number' && from.y > pos.y + 2,
    );
    if (threatAbove && !indoors && pos) {
        if (!acquireReflexSlot(bridge, name)) return;
        void (async () => {
            try {
                const saved = bridge._nearestSavedPlace(name, pos);
                const target = await findDryCoverTarget(bridge, name, pos, saved);
                if (target) {
                    const res = await bridge.runCommand(
                        name,
                        'goTo',
                        { target: { block_loc: target }, closeness: 1, no_dig: true },
                        { timeout_ms: 12000, _reflex: true },
                    );
                    bridge._pushEvent('flee', name, {
                        reason: 'aerial_threat_cover',
                        threat_pos: from,
                        cover_target: target,
                        ok: !res.error,
                        error: res.error ?? null,
                    });
                }
            } catch { } finally {
                releaseReflexSlot(bridge, name);
            }
        })().catch(() => { });
        return;
    }
    const attackerIsPlayer = isPlayerSource(bridge, name, gev?.by);
    const armed = hasMeleeWeapon(state);
    if (!attackerIsPlayer && armed && (health === null || health > 8) && typeof gev?.by === 'string' && gev.by && gev.by !== '-') {
        if (!acquireReflexSlot(bridge, name)) return;
        void (async () => {
            try {
                if (typeof bridge.equipBestWeapon === 'function') {
                    await bridge.equipBestWeapon(name).catch(() => { });
                }
                const res = await bridge.runCommand(
                    name,
                    'attack',
                    { target: { entity_type: gev.by } },
                    { timeout_ms: 8000, _reflex: true },
                );
                bridge._pushEvent('combat_reaction', name, {
                    reason: 'counterattack',
                    attacker: gev.by,
                    ok: !res.error,
                    error: res.error ?? null,
                });
            } catch { } finally {
                releaseReflexSlot(bridge, name);
            }
        })().catch(() => { });
        return;
    }
    if (!threatAbove && from && pos) {
        if (!acquireReflexSlot(bridge, name)) return;
        const distance = attackerIsPlayer ? 4 : 6;
        void (async () => {
            try {
                const r = await bridge.fleeFrom(name, { x: from.x, y: from.y, z: from.z }, { distance, _reflex: true });
                bridge._pushEvent('flee', name, {
                    reason: attackerIsPlayer ? 'player_backoff' : 'ground_threat_evade',
                    threat_pos: from,
                    fled_to: r.flee_to ?? null,
                    ok: r.moved ?? false,
                    error: r.error ?? null,
                });
            } catch { } finally {
                releaseReflexSlot(bridge, name);
            }
        })().catch(() => { });
    }
}
