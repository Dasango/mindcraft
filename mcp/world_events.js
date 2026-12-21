// T45 / T48 pure helpers (no I/O, no model calls):
//  - T45: reroute a right-click action (useOn / activateBlock) when the order is to mine/break a block,
//         recognise mining failures hidden in Mindcraft's "Action output" text, and catch excuse replies;
//  - T48: parse the lightweight "<bot> world-event block_placed|block_broken ..." lines and keep a tiny
//         ring buffer of recent nearby block changes (zero tokens: only formatted when a player speaks).
import { detectGoalIntent, detectToolIntentMismatch } from './dist/state/honest_errors.js';

const INTERACT = new Set(['useon', 'activateblock', 'activateentity', 'useonblock', 'interactblock', 'rightclick']);
const DIG = new Set(['collectblocks', 'breakblockat', 'placeblockat']);

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** "este bloque", "ese bloque", "this block", "that one"...: the player points at a specific block. */
export function isDeicticBlockOrder(text) {
    const t = norm(text);
    return /\b(este|esta|ese|esa|aquel|aquella|esto|eso|aqui|ahi|this|that|these|those|here)\b/.test(t);
}

function coordsOf(p) {
    if (!p || typeof p !== 'object') return null;
    const c = Array.isArray(p) ? p : Array.isArray(p.block_loc) ? p.block_loc : [p.x, p.y, p.z];
    if (c.length !== 3) return null;
    const v = c.map(Number);
    return v.every(Number.isFinite) ? v.map(Math.floor) : null;
}

/** Block type the order / wrong action points at ("obsidiana" -> obsidian), if any. */
export function miningTargetType(action, orderText = '') {
    const t = action?.params?.target ?? {};
    const direct = t.block_type ?? action?.params?.type ?? action?.params?.block_type;
    if (typeof direct === 'string' && direct.trim()) return direct.trim().toLowerCase().replace(/\s+/g, '_');
    const o = norm(orderText);
    const m = /\b(obsidian[a]?|piedra|stone|madera|wood|troncos?|logs?|tierra|dirt|arena|sand|diamante|diamond|hierro|iron|carbon|coal)\b/.exec(o);
    if (!m) return null;
    const map = { obsidiana: 'obsidian', piedra: 'stone', madera: 'oak_log', wood: 'oak_log', tronco: 'oak_log', troncos: 'oak_log', log: 'oak_log', logs: 'oak_log', tierra: 'dirt', arena: 'sand', diamante: 'diamond_ore', diamond: 'diamond_ore', hierro: 'iron_ore', iron: 'iron_ore', carbon: 'coal_ore', coal: 'coal_ore' };
    return map[m[1]] ?? m[1];
}

/**
 * T45: when the (current or still-open) order is to mine/break/collect and the model chose a right-click
 * action, return the digging action that really breaks the block:
 *  - exact coordinates known (action target, or a block a player placed nearby in the last 30 s and the
 *    order says "este/ese/this bloque") -> placeBlockAt { type: 'air', x, y, z } (type "air" breaks it);
 *  - otherwise a known block type -> collectBlocks { type, num: 1 };
 *  - nothing known -> block the action (it would never break anything).
 * recentPlaced: [{ name, x, y, z, t }] newest last.
 */
export function rerouteMiningAction({ orderText = '', openMineOrder = null, action, recentPlaced = [] } = {}) {
    if (!action?.name) return { rerouted: false, action };
    const lname = String(action.name).toLowerCase();
    if (!INTERACT.has(lname)) return { rerouted: false, action };
    const current = detectToolIntentMismatch(orderText, action);
    const open = !current.mismatch && openMineOrder ? detectToolIntentMismatch(openMineOrder, action) : null;
    if (!current.mismatch && !(open?.mismatch && open.intent === 'mine')) return { rerouted: false, action };
    if (current.mismatch && current.intent !== 'mine') return { rerouted: false, action };
    const goalText = current.mismatch ? orderText : String(openMineOrder);
    const placed = Array.isArray(recentPlaced) ? recentPlaced.filter(p => p && (p.kind ?? 'placed') === 'placed') : [];
    const type = miningTargetType(action, goalText);
    const exact = coordsOf(action.params?.target) ?? coordsOf(action.params);
    let at = exact, why = exact ? 'coordinates in the action' : null;
    if (!at && placed.length && (isDeicticBlockOrder(goalText) || isDeicticBlockOrder(orderText) || !type)) {
        const match = [...placed].reverse().find(p => !type || p.name === type) ?? null;
        if (match) { at = [match.x, match.y, match.z]; why = 'block placed nearby ' + Math.max(0, Math.round((Date.now() - match.t) / 1000)) + 's ago'; }
    }
    if (at) return { rerouted: true, blocked: false, from: action.name, why, action: { name: 'placeBlockAt', params: { type: 'air', x: at[0], y: at[1], z: at[2] } } };
    if (type) return { rerouted: true, blocked: false, from: action.name, why: 'block type ' + type, action: { name: 'collectBlocks', params: { type, num: 1 } } };
    return { rerouted: false, blocked: true, from: action.name, action: null, reason: action.name + ' only right-clicks and never breaks blocks, and no block to mine could be identified' };
}

const MINE_FAIL_RES = [
    [/don't have right tools to break ([\w]+)|do not have right tools to break ([\w]+)/i, (m) => 'no tengo la herramienta adecuada para romper ' + (m[1] ?? m[2]) + ' (la obsidiana necesita pico de diamante o netherita)'],
    [/no visible surface ([\w]+) nearby/i, (m) => 'no veo ningún bloque de ' + m[1] + ' en la superficie cerca (los que hay están enterrados o bajo el agua)'],
    [/no (?:more )?([\w]+) nearby to collect/i, (m) => 'no encontré ningún bloque de ' + m[1] + ' cerca'],
    [/could not (?:reach|get to)[^.]*/i, (m) => m[0]],
    [/cannot break|can't break|unable to break/i, () => 'no se pudo romper el bloque'],
    [/skipping block at [^ ]+ because it is (air|water|lava)/i, (m) => 'en esas coordenadas ya no hay bloque (' + m[1] + ')'],
    [/left \d+ [\w]+ alone[^.]*died[^.]*|too far under water/i, (m) => m[0]],
];

/**
 * T45: a mining/digging command whose Mindcraft output says it failed (Mindcraft returns these as normal
 * result text, not as an error). Returns a short factual reason or null.
 */
export function miningFailureReason(actionName, resultText) {
    const name = String(actionName ?? '').toLowerCase();
    const text = String(resultText ?? '');
    if (!text) return null;
    const digging = DIG.has(name) || name === 'digdown';
    for (const [re, fmt] of MINE_FAIL_RES) {
        const m = re.exec(text);
        if (!m) continue;
        if (!digging && !/right tools/.test(m[0])) continue;
        let reason = fmt(m);
        if (/obsidian/i.test(reason) === false && /obsidian/i.test(text) && /right tools/.test(m[0])) reason += '';
        return reason.replace(/\s+/g, ' ').trim().slice(0, 180);
    }
    if (name === 'useon' && /used \w+ on /i.test(text)) return 'useOn solo hizo clic derecho y no rompió el bloque';
    return null;
}

export function miningSucceeded(actionName, resultText) {
    const name = String(actionName ?? '').toLowerCase();
    const text = String(resultText ?? '');
    if (!(DIG.has(name) || name === 'digdown')) return false;
    if (miningFailureReason(name, text)) return false;
    if (name === 'placeblockat') return /broke [\w]+ at/i.test(text);
    return /\b(collected|mined|broke|picked up [1-9])\b/i.test(text);
}

const EXCUSE_RE = /(tarda|tardar|es (muy |tan |demasiado )?dur[oa]|durisim|es que|estoy en ello|ten paciencia|paciencia|espera un poco|dame un (segundo|momento)|ya casi|poco a poco|voy a darle|un momento|takes? (a while|time|long)|it'?s (very |really |too )?hard|be patient|hold on|almost done|working on it|give me a (second|moment))/i;

/** T45: a reply that stalls / makes an excuse instead of saying what happened. */
export function isExcuseReply(say) {
    return EXCUSE_RE.test(norm(say));
}

/** T45: factual Spanish line for a mining attempt that did not break the block. */
export function honestMiningLine(issue) {
    const what = issue?.target ? 'el bloque de ' + issue.target : 'el bloque';
    return 'No pude picar ' + what + ': ' + String(issue?.reason ?? 'la acción no lo rompió') + '.';
}

/* ---------------- T48 block-change lines + ring buffer ---------------- */

const BLOCK_NOISE = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'bubble_column', 'fire', 'soul_fire',
    'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern', 'snow', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass',
    'vine', 'sugar_cane', 'dead_bush', 'wheat', 'nether_portal']);

export function parseBlockChangeLine(line) {
    const m = /^(\S+) world-event (block_placed|block_broken) ([a-z0-9_]+) (-?\d+),(-?\d+),(-?\d+)\s*$/.exec(String(line ?? '').replace(/\r$/, ''));
    if (!m) return null;
    return { agent: m[1], kind: m[2] === 'block_placed' ? 'placed' : 'broken', name: m[3], x: Number(m[4]), y: Number(m[5]), z: Number(m[6]) };
}

/** Tiny in-memory ring buffer: max 15 entries, TTL 30 s, same coords replaced, noise dropped. */
export class RecentBlockChanges {
    constructor({ max = 15, ttl_ms = 30000 } = {}) { this.max = max; this.ttl_ms = ttl_ms; this.items = []; }
    add(change, now = Date.now()) {
        if (!change || !change.name || BLOCK_NOISE.has(change.name)) return false;
        if (![change.x, change.y, change.z].every(Number.isFinite)) return false;
        this.items = this.items.filter(c => !(c.agent === change.agent && c.x === change.x && c.y === change.y && c.z === change.z));
        this.items.push({ agent: change.agent, kind: change.kind, name: change.name, x: change.x, y: change.y, z: change.z, t: now });
        this._prune(now);
        return true;
    }
    _prune(now) {
        this.items = this.items.filter(c => now - c.t <= this.ttl_ms);
        if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    }
    recent(agent, now = Date.now(), kind = null) {
        this._prune(now);
        return this.items.filter(c => (!agent || c.agent === agent) && (!kind || c.kind === kind)).map(c => ({ ...c }));
    }
    /** Context line for the brain, built only when a player speaks. */
    promptLine(agent, now = Date.now(), limit = 4) {
        const placed = this.recent(agent, now, 'placed').slice(-limit);
        if (!placed.length) return '';
        return 'Recent nearby blocks placed: ' + placed.map(c => c.name + ' at (' + c.x + ', ' + c.y + ', ' + c.z + ') (' + Math.max(0, Math.round((now - c.t) / 1000)) + 's ago)').join(', ')
            + '. If a player says "pica este bloque" / "rompe ese bloque", they most likely mean the most recently placed one: break it at those exact coordinates.';
    }
}

export { detectGoalIntent };
