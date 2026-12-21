// Live layer, rewritten from scratch (2026-12-16 redo).
// Pure helpers only: chat-log parsing, intent extraction, scanBlocks parsing, surface
// profile, health transitions. The bridge feeds these existing socket/log data.

const OPEN = new Set(['air', 'cave_air', 'void_air', 'unloaded']);
const CANOPY = new Set(['grass', 'fern', 'large_fern', 'tall_grass', 'short_grass']);
const isCanopy = (n) => CANOPY.has(n) || n.endsWith('_leaves') || n.endsWith('_flower') || n.endsWith('_flowers') || n.endsWith('_bush') || n.endsWith('_vine');

// ---------- chat from the bot log ----------
// Agent processes print player chat to stdout (the log this bridge spawns):
//   "<bot> received message from <user> : <text>"   <- authoritative, has the bot name
//   "received message from <src> : <text>"          <- same message again, NO bot name
// Only the first form creates an inbox entry. The second form attributed to the wrong bot
// was the live bug ("msg a beto y fueron los dos"). Whisper and public chat use the same
// line; if both bots log it, it reached both (public or whispered to both).
// Since the step-2 fix in src/agent/agent.js every agent prints each incoming player message once,
// tagged with its channel, before any gate (open chat used to be dropped unlogged with 2+ bots):
//   "<bot> chat-in public <user> : <text>"   or   "<bot> chat-in whisper <user> : <text>"
export function parseChatInLine(line) {
    const m = /^(\S+) chat-in (public|whisper) (\S+) : (.*)$/.exec(String(line ?? '').replace(/\r$/, ''));
    if (!m) return null;
    return { agent: m[1], channel: m[2], from: m[3], text: m[4] };
}

// Game events printed by the agents (step 5, T22): "<bot> game-event hurt <by> : health N",
// "<bot> game-event respawn - : respawned", and the original "Agent died:  <bot> was slain by <x>".
export function parseGameEventLine(line) {
    const s = String(line ?? '').replace(/\r$/, '');
    let m = /^(\S+) game-event (hurt|respawn) (\S+) : (.*)$/.exec(s);
    if (m) {
        const hp = /health (\d+)/.exec(m[4]);
        const xyz = (s) => { const v = (s ?? '').split(',').map(Number); return v.length === 3 && v.every(Number.isFinite) ? { x: v[0], y: v[1], z: v[2] } : null; };
        const at = / at (\S+)/.exec(m[4]), from = / from (\S+)/.exec(m[4]);
        return { agent: m[1], type: m[2] === 'hurt' ? 'game_hurt' : 'game_respawn', by: m[3] === '-' ? null : m[3], health: hp ? Number(hp[1]) : null,
            at: xyz(at?.[1]), from: xyz(from?.[1]), creative: /\bcreative\b/.test(m[4]) };
    }
    m = /^Agent died:\s+(\S+)\s+(.*)$/.exec(s);
    if (m) {
        const by = /\bby (\S+?)(?: using .*)?$/.exec(m[2]);
        return { agent: m[1], type: 'game_died', by: by ? by[1] : null, message: (m[1] + ' ' + m[2]).slice(0, 200) };
    }
    return null;
}

// (T48) Death messages of OTHER players, printed by the agent as
//   "<bot> game-event player-died - : <death message>"   (e.g. "Alejo28mil was slain by Mateo").
// Mindcraft only logged the bot's OWN death ("Agent died: ..."), so a bot never learned it killed someone.
const KILLED_BY_EN = /\b(?:was slain by|was killed by|was shot by|was blown up by|was fireballed by|was pummeled by|was impaled by|was stung by|was doomed to fall by|was skewered by|was struck down by|was squashed by|was poked to death by|was smashed by|was frozen to death by|died because of|was killed trying to hurt|was killed while trying to hurt)\s+(.+?)(?:\s+(?:using|with|whilst|while)\b.*)?$/i;
const KILLED_BY_ES = /\b(?:fue asesinado por|fue asesinada por|fue asesinado a manos de|murió a manos de|murio a manos de|fue eliminado por)\s+(.+?)(?:\s+(?:usando|con|mientras)\b.*)?$/i;
export function parseDeathMessage(message) {
    const msg = String(message ?? '').replace(/§./g, '').trim();
    const victim = /^(\S+)/.exec(msg)?.[1] ?? null;
    if (!victim) return null;
    const k = KILLED_BY_EN.exec(msg) ?? KILLED_BY_ES.exec(msg);
    let killer = k ? k[1].replace(/[.,!]+$/, '').trim() : null;
    if (killer && /^(a|an|the)\s/i.test(killer)) killer = killer.replace(/^(a|an|the)\s+/i, '');
    return { player: victim, killer: killer || null, message: msg.slice(0, 200) };
}
export function parsePlayerDeathLine(line) {
    const m = /^(\S+) game-event player-died (\S+) : (.*)$/.exec(String(line ?? '').replace(/\r$/, ''));
    if (!m) return null;
    const d = parseDeathMessage(m[3]);
    if (!d) return null;
    return { agent: m[1], type: 'game_player_died', player: d.player, killer: d.killer, message: d.message };
}

export function parseChatLogLine(line) {
    const m = /^(\S+) received message from (\S+) : (.*)$/.exec(String(line ?? ''));
    if (!m || m[1] === 'received') return null;
    return { agent: m[1], from: m[2], text: m[3] };
}

const NOISE = [/^\(AUTO MESSAGE\)/, /You died at position/, /was slain by/, /^I'm dying!/, /^Hurt\./, /^Picking up item!/, /\badmin used\b/i, /successfully filled \d+ block/i, /^\*used \w+\*/, /^set (own game mode|the time|the difficulty|the weather) to/i, /^teleported\b/i];
export function isNoiseText(text, from) {
    if (from === 'system') return true;
    const t = String(text ?? '');
    return NOISE.some(re => re.test(t));
}

export function decodeDisconnectReason(reason) {
    if (reason instanceof Error) return reason.message || String(reason);
    const walk = (v, d = 0) => {
        if (v == null || d > 4) return '';
        if (typeof v === 'string') return v;
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        if (Array.isArray(v)) return v.map(x => walk(x, d + 1)).filter(Boolean).join(' ');
        if (typeof v === 'object') {
            for (const k of ['translate', 'text', 'fallback', 'message', 'value', 'with']) {
                const t = walk(v[k], d + 1);
                if (t) return (t + (k === 'translate' && v.with ? ' ' + walk(v.with, d + 1) : '')).trim();
            }
            try { const s = JSON.stringify(v); return s !== '{}' ? s : ''; } catch { return ''; }
        }
        return '';
    };
    return walk(reason).trim() || 'Disconnected (unreadable reason)';
}

// (T03) A disconnect reason as a sentence a player understands (Minecraft translate keys, mineflayer end
// reasons, Mindcraft's [LoginGuard] lines), plus the raw text for debugging.
const DISCONNECT_EXPLAIN = [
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
    [/spam|chat/i, 'kicked for chat spam'],
    [/outdated|version mismatch|incompatible/i, 'Minecraft version mismatch between bot and world'],
    [/server is full|server_full/i, 'the server is full'],
];
export function explainDisconnect(raw) {
    const text = decodeDisconnectReason(raw).replace(/^\s*\[LoginGuard\]\s*/, '').trim();
    for (const [re, why] of DISCONNECT_EXPLAIN) if (re.test(text)) return { reason: why, raw: text };
    return { reason: text ? 'disconnected: ' + text : 'disconnected (no reason given)', raw: text };
}

export function healthTransition(prev, cur) {
    const events = [];
    if (!cur?.gameplay) return events;
    const hp = cur.gameplay.health, prev_hp = prev?.gameplay?.health;
    if (typeof prev_hp === 'number' && hp < prev_hp)
        events.push({ type: 'bot_damaged', detail: { from_health: prev_hp, to_health: hp, possible_sources: [...(cur.nearby?.botPlayers ?? []), ...(cur.nearby?.humanPlayers ?? [])], entity_types: cur.nearby?.entityTypes ?? [] } });
    if (hp === 0) events.push({ type: 'bot_died', detail: { health: 0, heuristic: false } });
    else if (typeof prev_hp === 'number' && prev_hp > 0 && hp > prev_hp) {
        const a = prev.gameplay.position, b = cur.gameplay.position;
        if (a && b) {
            const dist = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
            if (dist > 32 && prev_hp <= 4) events.push({ type: 'bot_died', detail: { health: prev_hp, heuristic: true, note: 'low health then >32-block jump: probable death+respawn' } });
            else if (dist > 32) events.push({ type: 'bot_teleported', detail: { distance: Math.round(dist) } });
        }
    }
    return events;
}

// ---------- intent from a chat message ----------
// Removed in step 3 (T20): parseIntent was a list of Spanish keyword regexes that auto-ran actions
// ("perrea" missed, unknown text fell back to "come" = the bots followed the player). Player chat is
// now only surfaced (inbox / player_chat events / wait_for_chat); the MCP host model decides what to do.

// ---------- scanBlocks -> surface profile ----------
export function parseScanBlocks(text) {
    const s = String(text ?? '');
    const head = /Blocks from \((-?\d+), (-?\d+), (-?\d+)\) to \((-?\d+), (-?\d+), (-?\d+)\)/.exec(s);
    if (!head) return { error: 'scanBlocks header not found' };
    const [x1, y1, z1, x2, y2, z2] = head.slice(1).map(Number);
    const counts = {};
    for (const m of s.matchAll(/^- ([a-z_]+): (\d+)$/gm)) counts[m[1]] = Number(m[2]);
    const unl = /^- unloaded \(too far away to read\): (\d+)$/m.exec(s);
    if (unl) counts.unloaded = Number(unl[1]);
    const legend = {};
    const lm = /Map legend: (.*)$/m.exec(s);
    if (lm) for (const tok of lm[1].split(/\s+/)) { const eq = tok.indexOf('='); if (eq > 0) legend[tok.slice(0, eq)] = tok.slice(eq + 1).replace(/\[.*\]$/, ''); }
    if (!Object.keys(legend).length) {
        const volume = (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1);
        const only = counts.air === volume ? 'air' : counts.unloaded === volume ? 'unloaded' : null;
        if (only) {
            const layers = {};
            for (let y = y1; y <= y2; y++) layers[y] = Array.from({ length: z2 - z1 + 1 }, () => Array(x2 - x1 + 1).fill(only));
            return { origin: { x1, y1, z1, x2, y2, z2 }, layers, counts };
        }
        return { error: 'scanBlocks returned no map (too large/varied); scan a smaller box', counts, origin: { x1, y1, z1, x2, y2, z2 } };
    }
    const layers = {};
    let prev_grid = null, cur_y = null, rows = null;
    const flush = () => { if (cur_y !== null && rows) { layers[cur_y] = rows; prev_grid = rows; } rows = null; };
    for (const line of s.split('\n')) {
        const ly = /^y=(-?\d+):\s*(.*)$/.exec(line);
        if (ly) {
            flush();
            cur_y = Number(ly[1]);
            if (/all air/.test(ly[2])) { layers[cur_y] = Array.from({ length: z2 - z1 + 1 }, () => Array(x2 - x1 + 1).fill('air')); prev_grid = layers[cur_y]; cur_y = null; }
            else if (/same as/.test(ly[2])) { if (prev_grid) layers[cur_y] = prev_grid; cur_y = null; }
            else rows = [];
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

export function mergeLayers(results) {
    const valid = results.filter(r => r?.layers && r.origin);
    if (!valid.length) return {};
    const min_x = Math.min(...valid.map(r => r.origin.x1)), max_x = Math.max(...valid.map(r => r.origin.x2));
    const min_z = Math.min(...valid.map(r => r.origin.z1)), max_z = Math.max(...valid.map(r => r.origin.z2));
    const layers = {};
    const ensure = (y) => layers[y] ??= Array.from({ length: max_z - min_z + 1 }, () => Array(max_x - min_x + 1).fill('unloaded'));
    for (const r of valid) for (const [y, rows] of Object.entries(r.layers)) {
        const target = ensure(Number(y));
        rows.forEach((row, zi) => row.forEach((name, xi) => { target[r.origin.z1 - min_z + zi][r.origin.x1 - min_x + xi] = name; }));
    }
    return layers;
}

export function surfaceProfile(layers, origin) {
    const { x1, z1, x2, z2 } = origin;
    const ys = Object.keys(layers).map(Number).sort((a, b) => a - b);
    const heights = [], topBlocks = [];
    for (let z = z1; z <= z2; z++) {
        const hrow = [], trow = [];
        for (let x = x1; x <= x2; x++) {
            let top_y = null, top_name = null, any_y = null, any_name = null;
            for (const y of ys) {
                const name = layers[y]?.[z - z1]?.[x - x1];
                if (name && !OPEN.has(name)) {
                    any_y = y; any_name = name;
                    if (!isCanopy(name)) { top_y = y; top_name = name; }
                }
            }
            if (top_y === null) { top_y = any_y; top_name = any_name; }
            hrow.push(top_y); trow.push(top_name);
        }
        heights.push(hrow); topBlocks.push(trow);
    }
    const flat = heights.flat().filter(v => v !== null);
    const total = heights.flat().length;
    if (!flat.length) return { verdict: 'unknown', heights, topBlocks, reason: 'no solid block in scanned box' };
    if (flat.length < total / 2)
        return { verdict: 'unknown', reason: `only ${flat.length}/${total} columns have solid block in scanned box; raise half_height`, heights, topBlocks, min_y: Math.min(...flat), max_y: Math.max(...flat) };
    const min = Math.min(...flat), max = Math.max(...flat), range = max - min;
    let max_step = 0;
    for (let zi = 0; zi < heights.length; zi++) for (let xi = 0; xi < heights[zi].length; xi++) {
        const h = heights[zi][xi]; if (h === null) continue;
        for (const [dx, dz] of [[1, 0], [0, 1]]) {
            const n = heights[zi + dz]?.[xi + dx];
            if (n !== null && n !== undefined) max_step = Math.max(max_step, Math.abs(n - h));
        }
    }
    const verdict = range <= 1 && max_step <= 1 ? 'flat' : max_step >= 4 || range >= 8 ? 'cliff_or_mountain' : range >= 4 ? 'mountain' : 'sloped';
    return { verdict, range, min_y: min, max_y: max, mean_y: Math.round(flat.reduce((a, b) => a + b, 0) / flat.length * 100) / 100, max_adjacent_step: max_step, heights, topBlocks };
}

export function heightmapRows(profile) {
    if (!profile?.heights) return [];
    const base = profile.min_y ?? 0;
    return profile.heights.map(row => row.map(h => h === null ? '?' : String(Math.min(9, h - base))).join(''));
}

export function scanBandHeight(radius) {
    const w = 2 * radius + 1;
    return Math.max(3, Math.min(8, Math.floor(1800 / (w * w))));
}

export function wanderTarget(pos, radius = 8, rng = Math.random) {
    for (let i = 0; i < 12; i++) {
        const x = Math.floor(pos.x) + Math.round((rng() * 2 - 1) * radius);
        const z = Math.floor(pos.z) + Math.round((rng() * 2 - 1) * radius);
        if (x !== Math.floor(pos.x) || z !== Math.floor(pos.z)) return { x, y: Math.floor(pos.y), z };
    }
    return { x: Math.floor(pos.x) + radius, y: Math.floor(pos.y), z: Math.floor(pos.z) };
}

export function fleeTarget(bot_pos, threat_pos, distance = 16) {
    let dx = bot_pos.x - threat_pos.x, dz = bot_pos.z - threat_pos.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.001) { dx = 1; dz = 0; } else { dx /= len; dz /= len; }
    return { x: Math.floor(bot_pos.x + dx * distance), y: Math.floor(bot_pos.y), z: Math.floor(bot_pos.z + dz * distance) };
}

// (T29) Positive item gains between two bot state snapshots. Returns null on first snapshot or when nothing increased.
export function inventoryPickupDelta(prevState, nextState) {
    const before = prevState?.inventory?.counts;
    const after = nextState?.inventory?.counts;
    if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return null;
    const gained = {};
    let any = false;
    for (const [k, v] of Object.entries(after)) {
        const diff = (Number(v) || 0) - (Number(before[k]) || 0);
        if (diff > 0) { gained[k] = diff; any = true; }
    }
    return any ? gained : null;
}
