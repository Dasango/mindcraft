const OPEN = new Set(['air', 'cave_air', 'void_air', 'unloaded']);
const CANOPY = new Set(['grass', 'fern', 'large_fern', 'tall_grass', 'short_grass']);
const isCanopy = (n: string): boolean => CANOPY.has(n) || n.endsWith('_leaves') || n.endsWith('_flower') || n.endsWith('_flowers') || n.endsWith('_bush') || n.endsWith('_vine');

export interface Vec3Like {
    x: number;
    y: number;
    z: number;
}

export function parseChatInLine(line: unknown): { agent: string; channel: string; from: string; text: string } | null {
    const m = /^(\S+) chat-in (public|whisper) (\S+) : (.*)$/.exec(String(line ?? '').replace(/\r$/, ''));
    if (!m) return null;
    return { agent: m[1]!, channel: m[2]!, from: m[3]!, text: m[4]! };
}

export interface ParsedGameEvent {
    agent: string;
    type: 'game_hurt' | 'game_respawn' | 'game_died';
    by: string | null;
    health?: number | null;
    at?: Vec3Like | null;
    from?: Vec3Like | null;
    creative?: boolean;
    message?: string;
}

export function parseGameEventLine(line: unknown): ParsedGameEvent | null {
    const s = String(line ?? '').replace(/\r$/, '');
    let m = /^(\S+) game-event (hurt|respawn) (\S+) : (.*)$/.exec(s);
    if (m) {
        const hp = /health (\d+)/.exec(m[4]!);
        const xyz = (str?: string): Vec3Like | null => {
            const v = (str ?? '').split(',').map(Number);
            return v.length === 3 && v.every(Number.isFinite) ? { x: v[0]!, y: v[1]!, z: v[2]! } : null;
        };
        const at = / at (\S+)/.exec(m[4]!);
        const from = / from (\S+)/.exec(m[4]!);
        return {
            agent: m[1]!,
            type: m[2] === 'hurt' ? 'game_hurt' : 'game_respawn',
            by: m[3] === '-' ? null : m[3]!,
            health: hp ? Number(hp[1]) : null,
            at: xyz(at?.[1]),
            from: xyz(from?.[1]),
            creative: /\bcreative\b/.test(m[4]!),
        };
    }
    m = /^Agent died:\s+(\S+)\s+(.*)$/.exec(s);
    if (m) {
        const by = /\bby (\S+?)(?: using .*)?$/.exec(m[2]!);
        return { agent: m[1]!, type: 'game_died', by: by ? by[1]! : null, message: (m[1]! + ' ' + m[2]!).slice(0, 200) };
    }
    return null;
}

export interface ParsedDeathMessage {
    player: string | null;
    killer: string | null;
    translate: string | null;
    message: string;
}

export function parseDeathMessage(message: unknown): ParsedDeathMessage | null {
    const raw = String(message ?? '').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
        try {
            const o = JSON.parse(raw);
            const victim = typeof o.victim === 'string' && o.victim.trim() ? o.victim.trim() : null;
            const killer = typeof o.killer === 'string' && o.killer.trim() ? o.killer.trim() : null;
            const text = String(o.message ?? '').replace(/§./g, '').trim().slice(0, 200);
            if (!victim && !text) return null;
            return { player: victim, killer, translate: o.translate ?? null, message: text };
        } catch {}
    }
    const msg = raw.replace(/§./g, '').trim();
    const victim = /^(\S+)/.exec(msg)?.[1] ?? null;
    if (!victim) return null;
    return { player: victim, killer: null, translate: null, message: msg.slice(0, 200) };
}

export function parsePlayerDeathLine(line: unknown): { agent: string; type: 'game_player_died'; player: string | null; killer: string | null; message: string } | null {
    const m = /^(\S+) game-event player-died (\S+) : (.*)$/.exec(String(line ?? '').replace(/\r$/, ''));
    if (!m) return null;
    const d = parseDeathMessage(m[3]);
    if (!d) return null;
    return { agent: m[1]!, type: 'game_player_died', player: d.player, killer: d.killer, message: d.message };
}

export function parseChatLogLine(line: unknown): { agent: string; from: string; text: string } | null {
    const m = /^(\S+) received message from (\S+) : (.*)$/.exec(String(line ?? ''));
    if (!m || m[1] === 'received') return null;
    return { agent: m[1]!, from: m[2]!, text: m[3]! };
}

const NOISE = [
    /^\(AUTO MESSAGE\)/,
    /You died at position/,
    /was slain by/,
    /^I'm dying!/,
    /^Hurt\./,
    /^Picking up item!/,
    /\badmin used\b/i,
    /successfully filled \d+ block/i,
    /^\*used \w+\*/,
    /^set (own game mode|the time|the difficulty|the weather) to/i,
    /^teleported\b/i,
];

export function isNoiseText(text: unknown, from?: string | null): boolean {
    if (from === 'system') return true;
    const t = String(text ?? '');
    return NOISE.some(re => re.test(t));
}

export function decodeDisconnectReason(reason: unknown): string {
    if (reason instanceof Error) return reason.message || String(reason);
    const walk = (v: unknown, d = 0): string => {
        if (v == null || d > 4) return '';
        if (typeof v === 'string') return v;
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        if (Array.isArray(v)) return v.map(x => walk(x, d + 1)).filter(Boolean).join(' ');
        if (typeof v === 'object') {
            const obj = v as Record<string, unknown>;
            for (const k of ['translate', 'text', 'fallback', 'message', 'value', 'with']) {
                const t = walk(obj[k], d + 1);
                if (t) return (t + (k === 'translate' && obj.with ? ' ' + walk(obj.with, d + 1) : '')).trim();
            }
            try { const s = JSON.stringify(v); return s !== '{}' ? s : ''; } catch { return ''; }
        }
        return '';
    };
    return walk(reason).trim() || 'Disconnected (unreadable reason)';
}

const DISCONNECT_EXPLAIN: Array<[RegExp, string]> = [
    [/server_shutdown|server closed|stopping|disconnect\.closed|lan.*closed/i, 'the world/server closed (LAN world closed, or Minecraft quit)'],
    [/socketclosed|socket closed|econnreset|connection reset|connection lost|end of stream|disconnect\.endofstream/i, 'the connection to the world was closed (LAN world closed, game quit or network drop)'],
    [/timeout|timed out|keepalive|disconnect\.timeout/i, 'the connection timed out (game paused/frozen, PC too busy or network drop)'],
    [/econnrefused|refused/i, 'nothing is listening on that port (world not open to LAN, or wrong port)'],
    [/duplicate_login|name_taken|already connected|already logged in|name conflict|duplicate/i, 'another player/bot with the same name joined (duplicate login)'],
    [/whitelist|not white-listed|access denied/i, 'not on the server whitelist'],
    [/banned|ban/i, 'banned from the server'],
    [/multiplayer\.disconnect\.kicked|kicked by an operator|\/kick/i, 'kicked by an operator (/kick)'],
    [/idling|idle/i, 'kicked for being idle too long'],
    [/flying|invalid_player_movement|moved too quickly|moved wrongly|speed/i, 'kicked by the server for invalid movement (flying / moving too fast)'],
    [/chat_validation_failed|out_of_order_chat|unsigned_chat|checksum mismatch/i, 'the server rejected chat message validation'],
    [/illegal_characters/i, 'the server rejected illegal characters in chat'],
    [/spam/i, 'kicked for chat spam'],
    [/outdated|version mismatch|incompatible/i, 'Minecraft version mismatch between bot and world'],
    [/server is full|server_full/i, 'the server is full'],
];

export function explainDisconnect(raw: unknown): { reason: string; raw: string } {
    const text = decodeDisconnectReason(raw).replace(/^\s*\[LoginGuard\]\s*/, '').trim();
    for (const [re, why] of DISCONNECT_EXPLAIN) if (re.test(text)) return { reason: why, raw: text };
    return { reason: text ? 'disconnected: ' + text : 'disconnected (no reason given)', raw: text };
}

export interface BotStateSnapshot {
    gameplay?: {
        health?: number;
        position?: Vec3Like;
    };
    nearby?: {
        botPlayers?: string[];
        humanPlayers?: string[];
        entityTypes?: string[];
    };
    inventory?: {
        counts?: Record<string, number>;
    };
}

export function healthTransition(prev: BotStateSnapshot | null | undefined, cur: BotStateSnapshot | null | undefined): Array<{ type: string; detail: Record<string, unknown> }> {
    const events: Array<{ type: string; detail: Record<string, unknown> }> = [];
    if (!cur?.gameplay) return events;
    const hp = cur.gameplay.health;
    const prev_hp = prev?.gameplay?.health;
    if (typeof prev_hp === 'number' && typeof hp === 'number' && hp < prev_hp) {
        events.push({
            type: 'bot_damaged',
            detail: {
                from_health: prev_hp,
                to_health: hp,
                possible_sources: [...(cur.nearby?.botPlayers ?? []), ...(cur.nearby?.humanPlayers ?? [])],
                entity_types: cur.nearby?.entityTypes ?? [],
            },
        });
    }
    if (hp === 0) {
        events.push({ type: 'bot_died', detail: { health: 0, heuristic: false } });
    } else if (typeof prev_hp === 'number' && prev_hp > 0 && typeof hp === 'number' && hp > prev_hp) {
        const a = prev?.gameplay?.position;
        const b = cur.gameplay.position;
        if (a && b) {
            const dist = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
            if (dist > 32 && prev_hp <= 4) events.push({ type: 'bot_died', detail: { health: prev_hp, heuristic: true, note: 'low health then >32-block jump: probable death+respawn' } });
            else if (dist > 32) events.push({ type: 'bot_teleported', detail: { distance: Math.round(dist) } });
        }
    }
    return events;
}

export interface ScanOrigin {
    x1: number;
    y1: number;
    z1: number;
    x2: number;
    y2: number;
    z2: number;
}

export interface ParsedScanBlocks {
    error?: string;
    origin?: ScanOrigin;
    layers?: Record<number, string[][]>;
    counts?: Record<string, number>;
}

export function parseScanBlocks(text: unknown): ParsedScanBlocks {
    const s = String(text ?? '');
    const head = /Blocks from \((-?\d+), (-?\d+), (-?\d+)\) to \((-?\d+), (-?\d+), (-?\d+)\)/.exec(s);
    if (!head) return { error: 'scanBlocks header not found' };
    const [x1, y1, z1, x2, y2, z2] = head.slice(1).map(Number) as [number, number, number, number, number, number];
    const counts: Record<string, number> = {};
    for (const m of s.matchAll(/^- ([a-z_]+): (\d+)$/gm)) counts[m[1]!] = Number(m[2]);
    const unl = /^- unloaded \(too far away to read\): (\d+)$/m.exec(s);
    if (unl) counts.unloaded = Number(unl[1]);
    const legend: Record<string, string> = {};
    const lm = /Map legend: (.*)$/m.exec(s);
    if (lm) {
        for (const tok of lm[1]!.split(/\s+/)) {
            const eq = tok.indexOf('=');
            if (eq > 0) legend[tok.slice(0, eq)] = tok.slice(eq + 1).replace(/\[.*\]$/, '');
        }
    }
    if (!Object.keys(legend).length) {
        const volume = (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1);
        const only = counts.air === volume ? 'air' : counts.unloaded === volume ? 'unloaded' : null;
        if (only) {
            const layers: Record<number, string[][]> = {};
            for (let y = y1; y <= y2; y++) layers[y] = Array.from({ length: z2 - z1 + 1 }, () => Array(x2 - x1 + 1).fill(only));
            return { origin: { x1, y1, z1, x2, y2, z2 }, layers, counts };
        }
        return { error: 'scanBlocks returned no map (too large/varied); scan a smaller box', counts, origin: { x1, y1, z1, x2, y2, z2 } };
    }
    const layers: Record<number, string[][]> = {};
    let prev_grid: string[][] | null = null;
    let cur_y: number | null = null;
    let rows: string[][] | null = null;
    const flush = () => { if (cur_y !== null && rows) { layers[cur_y] = rows; prev_grid = rows; } rows = null; };
    for (const line of s.split('\n')) {
        const ly = /^y=(-?\d+):\s*(.*)$/.exec(line);
        if (ly) {
            flush();
            cur_y = Number(ly[1]);
            if (/all air/.test(ly[2]!)) {
                layers[cur_y] = Array.from({ length: z2 - z1 + 1 }, () => Array(x2 - x1 + 1).fill('air'));
                prev_grid = layers[cur_y]!;
                cur_y = null;
            } else if (/same as/.test(ly[2]!)) {
                if (prev_grid) layers[cur_y] = prev_grid;
                cur_y = null;
            } else {
                rows = [];
            }
            continue;
        }
        if (cur_y !== null && rows) {
            const names = [...line].map(ch => legend[ch] ?? '?');
            if (names.length === x2 - x1 + 1) rows.push(names); else if (names.length) rows = null;
        }
    }
    flush();
    if (!Object.keys(layers).length) return { error: 'scanBlocks map could not be parsed', counts, origin: { x1, y1, z1, x2, y2, z2 } };
    return { origin: { x1, y1, z1, x2, y2, z2 }, layers, counts };
}

export function mergeLayers(results: ParsedScanBlocks[]): Record<number, string[][]> {
    const valid = results.filter((r): r is Required<Pick<ParsedScanBlocks, 'layers' | 'origin'>> => !!(r?.layers && r.origin));
    if (!valid.length) return {};
    const min_x = Math.min(...valid.map(r => r.origin.x1));
    const max_x = Math.max(...valid.map(r => r.origin.x2));
    const min_z = Math.min(...valid.map(r => r.origin.z1));
    const max_z = Math.max(...valid.map(r => r.origin.z2));
    const layers: Record<number, string[][]> = {};
    const ensure = (y: number) => (layers[y] ??= Array.from({ length: max_z - min_z + 1 }, () => Array(max_x - min_x + 1).fill('unloaded')));
    for (const r of valid) {
        for (const [y, rows] of Object.entries(r.layers)) {
            const target = ensure(Number(y));
            rows.forEach((row, zi) => row.forEach((name, xi) => {
                target[r.origin.z1 - min_z + zi]![r.origin.x1 - min_x + xi] = name;
            }));
        }
    }
    return layers;
}

export interface SurfaceProfileResult {
    verdict: string;
    heights: Array<Array<number | null>>;
    topBlocks: Array<Array<string | null>>;
    reason?: string;
    range?: number;
    min_y?: number;
    max_y?: number;
    mean_y?: number;
    max_adjacent_step?: number;
}

export function surfaceProfile(layers: Record<number, string[][]>, origin: { x1: number; z1: number; x2: number; z2: number }): SurfaceProfileResult {
    const { x1, z1, x2, z2 } = origin;
    const ys = Object.keys(layers).map(Number).sort((a, b) => a - b);
    const heights: Array<Array<number | null>> = [];
    const topBlocks: Array<Array<string | null>> = [];
    for (let z = z1; z <= z2; z++) {
        const hrow: Array<number | null> = [];
        const trow: Array<string | null> = [];
        for (let x = x1; x <= x2; x++) {
            let top_y: number | null = null;
            let top_name: string | null = null;
            let any_y: number | null = null;
            let any_name: string | null = null;
            for (const y of ys) {
                const name = layers[y]?.[z - z1]?.[x - x1];
                if (name && !OPEN.has(name)) {
                    any_y = y;
                    any_name = name;
                    if (!isCanopy(name)) { top_y = y; top_name = name; }
                }
            }
            if (top_y === null) { top_y = any_y; top_name = any_name; }
            hrow.push(top_y);
            trow.push(top_name);
        }
        heights.push(hrow);
        topBlocks.push(trow);
    }
    const flat = heights.flat().filter((v): v is number => v !== null);
    const total = heights.flat().length;
    if (!flat.length) return { verdict: 'unknown', heights, topBlocks, reason: 'no solid block in scanned box' };
    if (flat.length < total / 2)
        return { verdict: 'unknown', reason: `only ${flat.length}/${total} columns have solid block in scanned box; raise half_height`, heights, topBlocks, min_y: Math.min(...flat), max_y: Math.max(...flat) };
    const min = Math.min(...flat);
    const max = Math.max(...flat);
    const range = max - min;
    let max_step = 0;
    for (let zi = 0; zi < heights.length; zi++) for (let xi = 0; xi < heights[zi]!.length; xi++) {
        const h = heights[zi]![xi];
        if (h === null || h === undefined) continue;
        for (const [dx, dz] of [[1, 0], [0, 1]] as const) {
            const n = heights[zi + dz]?.[xi + dx];
            if (n !== null && n !== undefined) max_step = Math.max(max_step, Math.abs(n - h));
        }
    }
    const verdict = range <= 1 && max_step <= 1 ? 'flat' : max_step >= 4 || range >= 8 ? 'cliff_or_mountain' : range >= 4 ? 'mountain' : 'sloped';
    return { verdict, range, min_y: min, max_y: max, mean_y: Math.round(flat.reduce((a, b) => a + b, 0) / flat.length * 100) / 100, max_adjacent_step: max_step, heights, topBlocks };
}

export function heightmapRows(profile: SurfaceProfileResult | null | undefined): string[] {
    if (!profile?.heights) return [];
    const base = profile.min_y ?? 0;
    return profile.heights.map(row => row.map(h => h === null ? '?' : String(Math.min(9, h - base))).join(''));
}

export function scanBandHeight(radius: number): number {
    const w = 2 * radius + 1;
    return Math.max(3, Math.min(8, Math.floor(1800 / (w * w))));
}

export function wanderTarget(pos: Vec3Like, radius = 8, rng = Math.random): Vec3Like {
    for (let i = 0; i < 12; i++) {
        const x = Math.floor(pos.x) + Math.round((rng() * 2 - 1) * radius);
        const z = Math.floor(pos.z) + Math.round((rng() * 2 - 1) * radius);
        if (x !== Math.floor(pos.x) || z !== Math.floor(pos.z)) return { x, y: Math.floor(pos.y), z };
    }
    return { x: Math.floor(pos.x) + radius, y: Math.floor(pos.y), z: Math.floor(pos.z) };
}

export function fleeTarget(bot_pos: Vec3Like, threat_pos: Vec3Like, distance = 16): Vec3Like {
    let dx = bot_pos.x - threat_pos.x;
    let dz = bot_pos.z - threat_pos.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.001) { dx = 1; dz = 0; } else { dx /= len; dz /= len; }
    return { x: Math.floor(bot_pos.x + dx * distance), y: Math.floor(bot_pos.y), z: Math.floor(bot_pos.z + dz * distance) };
}

export function inventoryPickupDelta(prevState: BotStateSnapshot | null | undefined, nextState: BotStateSnapshot | null | undefined): Record<string, number> | null {
    const before = prevState?.inventory?.counts;
    const after = nextState?.inventory?.counts;
    if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return null;
    const gained: Record<string, number> = {};
    let any = false;
    for (const [k, v] of Object.entries(after)) {
        const diff = (Number(v) || 0) - (Number(before[k]) || 0);
        if (diff > 0) { gained[k] = diff; any = true; }
    }
    return any ? gained : null;
}
