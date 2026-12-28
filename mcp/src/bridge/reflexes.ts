import { scanBoxToMap } from '../builder/shelter.js';
import { fleeTarget } from '../live/index.js';

export async function findSafeFleeTarget(
    bridge: any,
    agent: string,
    botPos: { x: number; y: number; z: number },
    threatPos: { x: number; y: number; z: number },
    distance = 10,
): Promise<{ x: number; y: number; z: number }> {
    let target = fleeTarget(botPos, threatPos, distance);
    const dx0 = target.x - botPos.x;
    const dz0 = target.z - botPos.z;
    const angles = [0, 0.6, -0.6, 1.2, -1.2, 1.9, -1.9];
    for (const ang of angles) {
        const cos = Math.cos(ang);
        const sin = Math.sin(ang);
        const cand = {
            x: Math.floor(botPos.x + dx0 * cos - dz0 * sin),
            y: Math.floor(botPos.y),
            z: Math.floor(botPos.z + dx0 * sin + dz0 * cos),
        };
        const probe = await bridge.runCommand(agent, 'blockAt', { x: cand.x, y: cand.y - 1, z: cand.z }, { timeout_ms: 4000 });
        if (probe?.error) break;
        const m = /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(probe?.result ?? ''));
        const bname = m?.[1] ?? '';
        if (bname && bname !== 'water' && bname !== 'lava' && bname !== 'air') {
            const feet = await bridge.runCommand(agent, 'blockAt', { x: cand.x, y: cand.y, z: cand.z }, { timeout_ms: 4000 });
            const fm = /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(feet?.result ?? ''));
            if (!fm?.[1] || (fm[1] !== 'water' && fm[1] !== 'lava')) {
                target = cand;
                break;
            }
        }
    }
    return target;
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
            if (!fl || fl === 'air' || fl === 'water' || fl === 'lava') continue;
            if ((b0 && b0 !== 'air' && b0 !== 'cave_air') || (b1 && b1 !== 'air' && b1 !== 'cave_air')) continue;
            let covered = false;
            for (let ry = cy + 2; ry <= cy + 4; ry++) {
                const rb = grid.get(x + ',' + ry + ',' + z);
                if (rb && rb !== 'air' && rb !== 'cave_air' && rb !== 'water' && rb !== 'lava') {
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

export function reactToDamage(bridge: any, name: any, detail: any): void {
    if (!bridge.chat_watch) return;
    const botNames = new Set(bridge.agents.filter((a: any) => a.in_game).map((a: any) => a.name));
    const source = (detail?.possible_sources ?? []).find((s: any) => !botNames.has(s));
    if (!source) return;
    const hunger = bridge.states?.[name]?.gameplay?.hunger;
    if (hunger === 0) return;
    const now = Date.now();
    if (now - (bridge._kb_last?.[name] ?? 0) < 3000) return;
    (bridge._kb_last ??= {})[name] = now;
    void (async () => {
        try {
            const r = await bridge.fleeFrom(name, { player: source });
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
        }
    })().catch(() => { });
}

export function reactToGameHurt(bridge: any, name: any, gev: any): void {
    if (!bridge.chat_watch || !name) return;
    const now = Date.now();
    const times = ((bridge._hurt_times ??= {})[name] ??= []).filter((t: number) => now - t < 4000);
    times.push(now);
    bridge._hurt_times[name] = times;
    if (now - (bridge._cover_last?.[name] ?? 0) < 3000) return;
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
        (bridge._cover_last ??= {})[name] = now;
        void (async () => {
            try {
                const saved = bridge._nearestSavedPlace(name, pos);
                const target = await findDryCoverTarget(bridge, name, pos, saved);
                if (target) {
                    const res = await bridge.runCommand(
                        name,
                        'goTo',
                        { target: { block_loc: target }, closeness: 1, no_dig: true },
                        { timeout_ms: 20000 },
                    );
                    bridge._pushEvent('flee', name, {
                        reason: 'aerial_threat_cover',
                        threat_pos: from,
                        cover_target: target,
                        ok: !res.error,
                        error: res.error ?? null,
                    });
                }
            } catch { }
        })().catch(() => { });
        return;
    }
    const counts = state?.inventory?.counts ?? {};
    const armed = Object.keys(counts).some((n) => counts[n] > 0 && (n.includes('sword') || (n.includes('axe') && !n.includes('pickaxe'))));
    if (armed && health !== null && health > 5) return;
    if (!threatAbove && from && pos && ((health !== null && health <= 8) || times.length >= 2)) {
        (bridge._cover_last ??= {})[name] = now;
        void (async () => {
            try {
                const r = await bridge.fleeFrom(name, { x: from.x, y: from.y, z: from.z });
                bridge._pushEvent('flee', name, {
                    reason: 'ground_threat_evade',
                    threat_pos: from,
                    fled_to: r.flee_to ?? null,
                    ok: r.moved ?? false,
                    error: r.error ?? null,
                });
            } catch { }
        })().catch(() => { });
    }
}
