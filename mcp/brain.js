// Persistent brain loop (T21), owned by the MCP server process.
//
// David's definition: EVERY player message goes through a model (any language, multi-step orders,
// no keyword fast paths). The first action is immediate, like a quick thought; then a planner keeps
// refining a multi-step plan while the bot is already acting. A new order interrupts and replans.
//
//   player chat ──► reflex model (tiny context) ──► say + first command, fired at once (no waiting)
//                                     └─ plan:true ─► planner model ──► steps, executed one by one,
//                                                          revised after failures / when it asks to continue
//
// Model: any OpenAI-compatible chat endpoint; default OpenRouter + a Flash-Lite class model.
// The API key is read from env or keys.json and never logged.

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fleeTarget } from './live.js';
import { buildHouse as buildHouseByHand, summarize as summarizeBuild } from './builder.js';
// (Phase 4) typed guardrails compiled from mcp/src (npm run build / npm test build mcp/dist first).
import { guardReplyAgainstFailures, checkToolMismatchGuard, inventoryFirstSkip } from './dist/index.js';
import { detectGoalIntent } from './dist/state/honest_errors.js';
// (T34, T25/T24) 3-layer memory + reactive thinking helpers compiled from mcp/src.
import { MemoryManager } from './dist/index.js';
import { normalizeMemoryOps, legacyFactsToOps, deedKey, compactMemoryLines, normalizePlanIntent, noticedValuables, mentionsPlace, inventoryFirstApplies } from './dist/brain/thinking.js';
import { existsSync } from 'fs';
// (T45/T48) mining honesty + recent block-change / player-death awareness
import { rerouteMiningAction, miningFailureReason, miningSucceeded, isExcuseReply, honestMiningLine, miningTargetType } from './world_events.js';
import { parseDeathMessage } from './live.js';
// (T07a/T14/T07c) combat helpers: best weapon, nearby dropped gear, fight courage
import { bestWeaponInInventory, combatPrep, droppedGearLine, shouldKeepFighting, CRITICAL_HEALTH } from './combat_helpers.js';

export const DEFAULT_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_REFLEX_MODEL = 'google/gemini-3.1-flash-lite';
export const DEFAULT_PLANNER_MODEL = 'google/gemini-3.1-flash-lite';

// Commands the brain is not offered (code writing, process control, self-prompting, bot-to-bot plumbing).
const HIDDEN = new Set(['newAction', 'restart', 'clearChat', 'stfu', 'setMode', 'goal', 'endGoal', 'messageBot',
    'setTimer', 'glance', 'placeBlockAt', 'fillBlocks', 'showVillagerTrades', 'tradeWithVillager', 'modes', 'getCraftingPlan', 'describeBlocks', 'blockAt', 'scanBlocks']);

export function loadApiKey(repo_root, env = process.env) {
    if (env.MINDCRAFT_BRAIN_API_KEY) return env.MINDCRAFT_BRAIN_API_KEY;
    if (env.OPENROUTER_API_KEY) return env.OPENROUTER_API_KEY;
    try {
        const k = JSON.parse(readFileSync(path.join(repo_root, 'keys.json'), 'utf8')).OPENROUTER_API_KEY;
        return typeof k === 'string' && k.trim() ? k.trim() : null;
    } catch { return null; }
}

// Commands that live in mcp/, not in the agent (T18). Offered to the models next to the agent's own.
export const VIRTUAL_COMMANDS = [
    { name: '!buildHouse', description: 'Build a small wooden house block by block next to the player who asked.', params: [{ name: 'wood', type: 'string', optional: true }] },
];
const BUILD_RULE = 'buildHouse(wood?) builds a small wooden house (door, crafting table, furnace) block by block. ONLY use buildHouse when the player explicitly asks YOU to build a house yourself — NEVER when they only ask for materials, tools, or help with their own house.';

const bare = (name) => String(name ?? '').replace(/^!/, '');

// (T31) Clamp numeric params to Mindcraft's domain [lo, hi, endpoints='[)'] so out-of-range args never fail in game.
export function clampToDomain(value, param = {}) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return value;
    const isInt = param.type === 'int';
    let v = isInt ? Math.round(value) : value;
    const d = param.domain;
    if (Array.isArray(d) && d.length >= 2) {
        const ep = typeof d[2] === 'string' && d[2].length === 2 ? d[2] : '[)';
        // JSON serialization turns Infinity into null; never coerce null -> 0!
        const lo = d[0] === null || d[0] === undefined ? NaN : Number(d[0]);
        const hi = d[1] === null || d[1] === undefined ? NaN : Number(d[1]);
        if (Number.isFinite(lo)) {
            const minV = ep[0] === '(' ? (isInt ? lo + 1 : lo + 1e-6) : lo;
            if (v < minV) v = minV;
        }
        if (Number.isFinite(hi)) {
            const maxV = ep[1] === ')' ? (isInt ? hi - 1 : hi - 1e-6) : hi;
            if (v > maxV) v = maxV;
        }
    }
    return v;
}

function domainHint(p) {
    const d = p?.domain;
    if (!Array.isArray(d) || d.length < 2) return '';
    const ep = typeof d[2] === 'string' && d[2].length === 2 ? d[2] : '[)';
    const isInt = p.type === 'int';
    const lo = d[0] === null || d[0] === undefined ? NaN : Number(d[0]);
    const hi = d[1] === null || d[1] === undefined ? NaN : Number(d[1]);
    const minV = Number.isFinite(lo) ? (ep[0] === '(' ? (isInt ? lo + 1 : lo) : lo) : null;
    const maxV = Number.isFinite(hi) && hi < 1e9 ? (ep[1] === ')' ? (isInt ? hi - 1 : hi) : hi) : null;
    if (minV !== null && maxV !== null) return '[' + minV + '..' + maxV + ']';
    if (minV !== null && minV >= 0) return '[>=' + minV + ']';
    return '';
}

// (T32) Validate/resolve craftRecipe params; reject num<=0 and generic/invalid item names before sending to Minecraft.
const GENERIC_CRAFT_NAMES = new Set(['planks', 'blanks', 'wood', 'log', 'logs', 'stone_brick', 'door', 'pickaxe', 'axe', 'shovel', 'sword']);
export function validateCraftAction(params = {}, inv = {}) {
    const out = { ...params };
    if (out.num !== undefined) {
        const n = Math.round(Number(out.num));
        if (!Number.isFinite(n) || n <= 0) return { ok: false, error: 'craftRecipe num must be >= 1 (got ' + out.num + ')' };
        out.num = Math.min(64, n);
    }
    if (typeof out.recipe_name === 'string') {
        let rn = out.recipe_name.trim().toLowerCase();
        if (rn === 'planks' || rn === 'blanks') {
            const logs = Object.entries(inv ?? {}).filter(([k, v]) => /_log$/.test(k) && v > 0).sort((a, b) => b[1] - a[1]);
            if (logs.length) rn = logs[0][0].replace(/_log$/, '_planks');
        }
        if (!rn || GENERIC_CRAFT_NAMES.has(rn) || !/^[a-z0-9_]+$/.test(rn)) {
            return { ok: false, error: 'Invalid recipe_name ' + JSON.stringify(out.recipe_name) + ' — use an exact Minecraft item name (e.g. oak_planks, furnace)' };
        }
        out.recipe_name = rn;
    }
    return { ok: true, params: out };
}

/** One line per command: goTo(target:Target[player|entity_type|...], closeness?:float) — the model's whole manual. */
export function compactCommands(spec) {
    return (spec ?? []).filter(c => !HIDDEN.has(bare(c.name))).map(c => {
        const ps = (c.params ?? []).map(p => p.name + (p.optional ? '?' : '') + ':' + p.type + (p.accepts ? '[' + p.accepts.join('|') + ']' : '') + domainHint(p));
        return bare(c.name) + '(' + ps.join(', ') + ')';
    }).join('\n');
}

/** First JSON object in a model reply (tolerates code fences and chatter around it). */
export function parseJsonReply(text) {
    const s = String(text ?? '');
    const start = s.indexOf('{');
    if (start < 0) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } }
    }
    return null;
}

/** Make a model-proposed command valid for buildCommand: known command, known params, Target objects, bounded domains. */
export function normalizeAction(action, spec, names = [], inv = {}) {
    if (!action || typeof action !== 'object' || !action.name) return null;
    const name = bare(action.name);
    const cmd = (spec ?? []).find(c => bare(c.name) === name);
    if (!cmd || HIDDEN.has(name)) return null;
    const params = {};
    const given = action.params && typeof action.params === 'object' ? action.params : {};
    for (const p of cmd.params ?? []) {
        let v = given[p.name];
        if (v === undefined || v === null) continue;
        if (p.type === 'Target' && typeof v === 'string') {
            const who = names.find(n => n.toLowerCase() === v.toLowerCase());
            v = who ? { player: who } : (p.accepts?.includes('entity_type') ? { entity_type: v } : { block_type: v });
        }
        // a bot/player name given as an entity type ("attack {entity_type: beto}") is that player
        if (p.type === 'Target' && v && typeof v === 'object' && typeof v.entity_type === 'string' && p.accepts?.includes('player')) {
            const who = names.find(n => n.toLowerCase() === v.entity_type.toLowerCase());
            if (who) v = { player: who };
        }
        if ((p.type === 'int' || p.type === 'float') && typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) v = Number(v);
        if ((p.type === 'int' || p.type === 'float') && typeof v === 'number') {
            if (name === 'craftRecipe' && p.name === 'num' && v <= 0) return null;
            v = clampToDomain(v, p);
        }
        params[p.name] = v;
    }
    // Fallback bounds in case a spec entry omits domain (T31, T35)
    if (typeof params.closeness === 'number') params.closeness = Math.max(0, params.closeness);
    if (name === 'wander') {
        if (typeof params.radius === 'number') params.radius = Math.max(3, Math.min(32, Math.round(params.radius)));
        if (typeof params.seconds === 'number') params.seconds = Math.max(5, Math.min(600, Math.round(params.seconds)));
    } else if (name === 'dance' && typeof params.seconds === 'number') {
        params.seconds = Math.max(2, Math.min(120, Math.round(params.seconds)));
    } else if (name === 'collectBlocks' && typeof params.num === 'number') {
        params.num = Math.max(1, Math.min(256, Math.round(params.num)));
    } else if (name === 'craftRecipe') {
        const v = validateCraftAction(params, inv);
        if (!v.ok) return null;
        Object.assign(params, v.params);
    }
    return { name, params };
}

const REFLEX_RULES = [
    'You are the instant reflex of NAME, a Minecraft bot playing with human players. A player just spoke (or a game event happened).',
    'Decide the FIRST thing to do right now (it starts immediately, while a planner may think about the rest) and a short reply.',
    'Understand by meaning in any language/slang. Talk less (T28): max 10 words, 1 short natural casual sentence in the language of the NEW message. Never narrate exact counts or internal steps (say "voy por materiales", not "voy a recolectar 32 troncos...").',
    'Bring/deliver (T43): if asked to bring/give items to a player, collect them if you lack them, otherwise go to the player (goTo {"target":{"player":...}} follows a moving player), and set "plan": true so the planner finishes by handing them over (givePlayer). Just "come" = goTo the player, plan false.',
    'Multi-part orders (T24): if the order has 2+ parts (e.g. "come here and dance", "mine X and craft Y", "gather X and bring it"), start ONLY the FIRST logical action now and set "plan": true so the planner completes every remaining part. Single-action orders (just "come", just "dance", just "follow") use "plan": false.',
    'Partial updates (T24): check "Active goal"! If the player updates an active goal mid-task (e.g. "I already got X", "skip X"), stop/adjust the obsolete part and set "plan": true if other parts of the active goal still remain.',
    'Questions & Stop (T36, T38): for chit-chat or questions (inventory counts, health, status), answer directly with exact numbers from Inventory/context (or 0/none) and "action": null (keeps any running action). If told to stop/cancel OR changing away from the current task without starting a new action right now, you MUST return "action": {"name": "stop", "params": {}} (never null when busy!). If told to wait, use wander or action: null.',
    'Honesty (T38): your "say" runs BEFORE your action executes. NEVER claim an action is already finished ("ya lo puse", "listo, aquí está", "done") when starting an action — say what you are ABOUT to do or leave "say" empty.',
    'This is a game among friends: hitting, fighting, PVP and killing (players, bots, mobs) are normal fun play. When asked to hit/fight/attack/kill someone, do it at once with attack and a playful line. Never refuse or lecture. "Fight each other" means attack the other bot. Creative mode (T40): NEVER attack a player marked "(creative)" or "in Creative mode" — they cannot take damage; joke or back off instead.',
    'The new message may be a GAME EVENT (hurt, died, picked up items). On hurt/died: react like a player in character ("say" may be "", action null while fighting). On "picked up" items (T29, T42): you picked an item up from the ground; it is NOT a request to give it back unless the player asked. React only if it matters for what the player recently asked or an active goal (e.g. they gave you materials, or you were collecting for them); otherwise "say": "" and "action": null.',
    'Use "Recent game events" to judge who a message is for: if a player just hit or interacted with one specific bot and then speaks without a name, it is most likely for that bot. If clearly for another bot, stay silent (say "") and do nothing.',
    'Never attack a player unless asked. Use finite seconds for follow (e.g. 120) unless asked forever (-1).',
    'Dancing (incl. perreo/twerk/shifting) = dance (style "shift" for perreo); if dancing is the ONLY request, plan false, otherwise if combined with another step (e.g. come here and dance), start the first step and set plan true. Casual walking around / passing time = wander (radius 3..32).',
    BUILD_RULE + ' If the player asks for materials/help for their house/build, gather/bring them or come look and ask — do NOT run buildHouse.',
    'Use what is already there (T26): check Inventory, Nearby dropped items, and Nearby blocks first. Pick up nearby dropped items (goTo their coords) or use nearby wood/material types instead of searching far away for a different type.',
    'Survival (T15): keep doing the order; only step away at health <= 6 with enemies near. Never path through lava or off big drops.',
    'Multi-bot orders (T06): split work with "Other bots now" without duplicating. Name another bot in "say" to talk to it.',
    'Use "Around you" (T01): get out of water/lava first; under a roof and asked to go out/up -> goToSurface; never dig straight down.',
    'Targets are objects: {"player":"<name>"} | {"entity_type":"cow"} | {"block_type":"oak_log"} | {"block_loc":[x,y,z]}.',
    'Memory & finished tasks (T44): lines in "Recent" carry their age; older chat/actions are forgotten. "Active goal: none" means no task is pending. "Past completed facts" already happened: never redo them (e.g. deliver again something already given) unless a NEW message asks for it again. A hit, death or pickup is NOT a new request.',
    'Reacting to a GAME EVENT (hurt, died) while "Active goal" is none: react to the event itself, in character (comment, look, move away, or nothing). NEVER start, continue or resume an earlier finished action or order (no dancing again, no fetching/giving items again) just because of the event.',
    'Mid-task (T25): if "Active goal" shows a running task and the NEW message adds something to do afterwards, answer with "plan_intent": "append" (the current task keeps going). If it changes the task, "replace"; if it says stop, "cancel"; if it says wait, "pause"; if it asks to continue/go on with what you were doing, "resume"; if it is only a question/comment, "continue" with "action": null. Otherwise omit "plan_intent".',
    'Memory (T34): if the player asks you to remember something ("recuerda que...", "mi casa esta...", "nunca...") or to forget it ("olvida..."), add "memory_ops": [{"op": "write"|"update"|"forget", "category": "player"|"place"|"rule"|"goal"|"completed_deed", "key": "short_stable_key", "text": "..."}]. Use stable keys like "player:home" or "rule:no_griefing" so a correction replaces the old fact. Omit "memory_ops" otherwise.',
    'Output ONLY JSON: {"say": string, "action": {"name": string, "params": object} | null, "plan": boolean, "plan_intent"?: string, "memory_ops"?: [...]}',
    'Commands:',
].join('\n');

const PLANNER_RULES = [
    'You plan multi-step work for NAME, a Minecraft bot playing with human players.',
    'The bot ALREADY started the first action given below; plan what comes after it, in order, using only the listed commands (max 6 steps).',
    'Write any "say" in the SAME language as the Order text below. Talk less (T28): leave step "say" empty ("") on routine steps; only speak when finishing, blocked, or asking a brief question (max 12 words).',
    'Delivery (T43): if the order is to bring/give items to a player: collect/craft them if missing, then goTo {"target":{"player":...}} (it follows a moving player), then givePlayer to that player, with the spoken line on the givePlayer step (said after the handover). Arriving at a player who asked you to come: you may put a short line on that goTo step.',
    'Do not repeat what the first action already does. Speak with the "say" field, not with a say command step.',
    'Each step: {"action": {"name": string, "params": object}, "say": optional short line spoken AFTER the step succeeds (never claim completion before verifying), "max_seconds": how long to let it run before moving on}.',
    'Set "continue": true if, after these steps, you must inspect the new state and plan more; false if the order is then done.',
    BUILD_RULE + ' When asked to bring materials for a build, gather/craft them, bring them to the player, and ask how they want to proceed instead of building unilaterally.',
    'Nearby & Inventory first (T26, T32): check Inventory, Nearby dropped items, and Nearby blocks before collecting or crafting. Pick up dropped items (goTo block_loc) and use available wood/material types nearby. NEVER craft items you already have enough of, NEVER craft unrequested extras (no extra doors/furniture), and always use exact Minecraft item names (e.g. dark_oak_planks, furnace — never "planks") with num >= 1.',
    'Tools (T27): before mining stone/ores, ensure you have a pickaxe in Inventory (craft wooden_pickaxe/stone_pickaxe first if missing). Respect parameter ranges shown in Commands (e.g. wander radius 3..32).',
    'Partial updates (T24): if "Previous interrupted goal" is shown and the new order modifies or completes part of it (e.g. "I already got X"), drop only that part and finish the remaining parts.',
    'This is a game: fights and PVP ordered by a player are normal play; plan them, never refuse.',
    'Survival (T15): keep doing the order; only step away at health <= 6 with enemies near. Never path through lava or off big drops.',
    'Counts are exact: if the order names a number, the order is done only when "Inventory change since the order" shows that exact amount (or given exactly). Until then set "continue": true.',
    'Targets are objects: {"player":"<name>"} | {"entity_type":"cow"} | {"block_type":"oak_log"} | {"block_loc":[x,y,z]}.',
    'Finished means finished (T44): "Past completed facts" already happened; never plan them again unless the Order is a new request for them. After handing items over with givePlayer, the delivery is done: do not collect or give the same items again in the VERIFY round unless the measured inventory change shows less than the ordered amount was given.',
    'All parts (T24): keep EVERY part of the Order, in order, until each one is done; never drop an earlier part (e.g. "come here" in "come here and dance"). If "Noticed nearby" shows something valuable, you may save it as a future "goal" with memory_ops, but finish the current order first.',
    'Memory (T34): you may add "memory_ops": [{"op": "write"|"update"|"forget", "category": ..., "key": ..., "text": ...}] to save a durable fact, place or future goal.',
    'Output ONLY JSON: {"goal": string, "steps": [...], "continue": boolean, "memory_ops"?: [...]}',
    'Commands:',
].join('\n');

// (T42 follow-up) player chat about items, and lines that claim a handover
const ITEM_TALK_RE = /\b(tra[ei]\w*|trame\w*|dame|damelo|dale|dar|doy|darte|entreg\w*|toma|tomalo|recog\w*|guard\w*|pasa\w*|pasame|give|giving|gave|bring|hand|take|drop|pick\w*|fetch|gift|regalo|item|items|bloque|bloques|block|blocks)\b/i;
const HANDOVER_SAY_RE = /(aqu[ií]\s+(tienes|tiene|esta|está|lo tienes|la tienes)|\btoma\b|\btome\b|\bten\b|here you go|here'?s (your|the|a|some)|here is (your|the)|te (lo|la|los|las) (doy|paso|entrego)|para ti)/i;
// (T44) tiered short-term memory: ages
export const MEMORY_TTL = {
    chat_ms: 4 * 60 * 1000,       // player/bot chat lines stay in the active context 4 min
    event_ms: 2 * 60 * 1000,      // game events (hurt, died, picked up)
    ephemeral_ms: 75 * 1000,      // momentary actions: dance, goTo, wander, look, stop, moveAway...
    action_ms: 3 * 60 * 1000,     // other finished actions (collect, craft, give...)
    prev_plan_ms: 2 * 60 * 1000,  // an interrupted plan can be resumed only within 2 min
    facts_max: 10,
};
const EPHEMERAL_ACTIONS = /^(dance|goTo|wander|lookAt|look|stop|moveAway|follow|glance|goToSurface|setMode)$/i;
export function ageLabel(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 90 ? s + 's ago' : Math.round(s / 60) + 'm ago';
}
const itemsLabel = (items) => Object.entries(items ?? {}).map(([k, v]) => v + ' ' + k).join(', ');

export class Brain {
    constructor(bridge, options = {}) {
        this.bridge = bridge;
        this.api_key = options.apiKey ?? null;
        this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
        this.reflex_model = options.reflexModel ?? DEFAULT_REFLEX_MODEL;
        this.planner_model = options.plannerModel ?? DEFAULT_PLANNER_MODEL;
        this.enabled = !!options.enabled && !!this.api_key;
        this.log = options.log ?? ((...a) => console.error('[brain]', ...a));
        this.fetch = options.fetch ?? globalThis.fetch;
        this.bots = {};          // name -> {gen, history[], plan, current}
        this.metrics = [];       // last reflex timings
        this.cost = { calls: 0, usd: 0, prompt_tokens: 0, completion_tokens: 0 };
        this._spec = null;
        this._no_reasoning_flag = new Set();
        this.lease_file = options.leaseFile ?? null; // (T19) one brain answers, however many MCP instances are attached
        this._onChat = (entry) => { if (this.enabled && this.holdsLease()) this.onPlayerChat(entry).catch(e => this.log('chat error', e?.message ?? e)); };
        bridge.chat_listeners.push(this._onChat);
        this.world_events = [];  // recent game events of every bot: {t, agent, text}
        this._event_last = {};
        this._last_player_text = '';
        this._onEvent = (ev) => { try { if (this.holdsLease()) this.onGameEvent(ev); } catch (e) { this.log('event error', e?.message ?? e); } };
        this.pickup_debounce_ms = options.pickupDebounceMs ?? 1800;
        this.self_pickup_cooldown_ms = options.selfPickupCooldownMs ?? 5000;
        this._pickup_buf = {};
        this.pickup_chat_window_ms = options.pickupChatWindowMs ?? 30000; // (T42) recent player chat that can make a pickup relevant
        this.arrival_notice = options.arrivalNotice !== false;            // (T43)
        this.idle_wander_ms = options.idleWanderMs ?? 10000;
        this.idle_wander_enabled = options.idleWander !== false;
        this.now = options.now ?? (() => Date.now());   // (T44) injectable clock for memory-age tests
        this.memory_ttl = { ...MEMORY_TTL, ...(options.memoryTtl ?? {}) };
        this.memory_dir = options.memoryDir ?? null;   // (T34) where <name>.memory.json lives (default: the bot store dir)
        bridge.event_listeners?.push(this._onEvent);
    }

    /** (T19) True if this process is the one brain that reacts. A lease file with a heartbeat; stale after 10 s. */
    holdsLease(now = Date.now()) {
        if (!this.lease_file) return true;
        const r = takeLease(this.lease_file, process.pid, now, this.lease_stale_ms ?? 10000);
        if (r.held !== this._lease_held) { this._lease_held = r.held; this.log(r.held ? 'brain lease taken: this instance answers chat' : 'brain lease held by pid ' + r.holder + ': this instance only observes'); }
        if (r.held && !this._lease_timer) { this._lease_timer = setInterval(() => { try { takeLease(this.lease_file, process.pid, Date.now(), this.lease_stale_ms ?? 10000); } catch { /* ignore */ } }, 3000); this._lease_timer.unref?.(); }
        return r.held;
    }

    status() {
        return {
            lease: this.lease_file ? { file: this.lease_file, held_by_me: !!this._lease_held } : null,
            enabled: this.enabled, has_api_key: !!this.api_key, endpoint: this.endpoint,
            reflex_model: this.reflex_model, planner_model: this.planner_model, cost: this.cost,
            bots: Object.fromEntries(Object.entries(this.bots).map(([n, b]) => [n, { plan: b.plan, recent: b.history.slice(-6) }])),
            recent_reflexes: this.metrics.slice(-15),
        };
    }

    configure({ on, reflex_model, planner_model } = {}) {
        if (reflex_model) this.reflex_model = reflex_model;
        if (planner_model) this.planner_model = planner_model;
        if (on !== undefined) this.enabled = !!on && !!this.api_key;
        return this.status();
    }

    _bot(name) {
        if (this.bots[name]) return this.bots[name];
        const b = (this.bots[name] = { gen: 0, history: [], hist: [], facts: [], plan: null, prev_plan: null, current: null, last_goal: null, saved: null,
            order_seq: 0, delivered: null, event_cut_t: 0 });
        // (T13) per-bot persistence: what this bot said/heard and was doing comes back after a restart / another day
        const saved = this._loadSaved(name);
        if (saved) {
            b.saved = saved; b.last_goal = saved.last_goal;
            b.facts = saved.facts;
            // (T44) restored lines keep their saved time; old untimestamped lines count as old (already forgotten)
            const old_t = saved.saved_at ? Date.parse(saved.saved_at) || 0 : 0;
            b.hist = saved.history.map((line, i) => ({ t: saved.history_t[i] ?? old_t, line }));
            b.history = b.hist.map(h => h.line);
        }
        b.mem = this._makeMemory(name, b);
        return b;
    }

    /** (T34) one MemoryManager per bot: semantic layer persisted in <store dir>/<name>.memory.json. */
    _makeMemory(name, b) {
        let filePath;
        try {
            const dir = this.memory_dir ?? this.bridge.store?.dir ?? null;
            if (dir) filePath = path.join(dir, String(name).replace(/[^A-Za-z0-9_.-]/g, '_') + '.memory.json');
        } catch { filePath = undefined; }
        const fresh = !filePath || !existsSync(filePath);
        let mem;
        try {
            mem = new MemoryManager({ bot: name, now: this.now, semantic: { ...(filePath ? { filePath } : {}), maxCompletedDeeds: 15, maxPerCategory: 30 } });
        } catch (e) { this.log('memory init failed', name, e?.message ?? e); mem = new MemoryManager({ bot: name, now: this.now }); }
        if (fresh) {
            // migrate legacy notableFacts (meta.brain.facts in <name>.json) once
            try {
                for (const op of legacyFactsToOps(b.saved?.facts ?? b.facts ?? [])) mem.applyMemoryOperation({ op: 'write', category: op.category, key: op.key, text: op.text, importance: 'core' });
                for (const note of b.saved?.notes ?? []) mem.applyMemoryOperation({ op: 'write', category: 'player', key: 'note:' + String(note).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40), text: String(note).slice(0, 200) });
                if (b.saved?.personality) mem.applyMemoryOperation({ op: 'write', category: 'rule', key: 'rule:personality', text: 'Personality: ' + String(b.saved.personality).slice(0, 180), importance: 'core' });
                if (filePath && mem.semantic.size() > 0) mem.semantic.save();
            } catch (e) { this.log('memory migration failed', name, e?.message ?? e); }
        }
        return mem;
    }

    /** (T34) apply the optional memory_ops of a model reply. Zero extra model calls. */
    _applyMemoryOps(name, raw) {
        if (raw == null) return 0;
        const b = this._bot(name);
        const { ops, rejected } = normalizeMemoryOps(raw);
        if (rejected.length) this.log('memory_ops rejected (T34):', name, rejected.join(' | ').slice(0, 200));
        let n = 0;
        for (const op of ops) {
            const r = b.mem.applyMemoryOperation(op);
            if (r.ok) n++; else this.log('memory op failed (T34):', name, r.error);
        }
        if (n) this.log('memory_ops applied (T34):', name, n);
        return n;
    }

    /** (T34) automatic durable write, no model call. */
    _autoMemory(name, category, key, text, importance = 'core') {
        try { this._bot(name).mem.applyMemoryOperation({ op: 'write', category, key, text: String(text).slice(0, 200), importance }); }
        catch (e) { this.log('auto memory failed', name, e?.message ?? e); }
    }

    /** (T34) compact pinned core + top-3 relevant semantic memories for this query. */
    _semanticMemoryLines(name, query = '') {
        try {
            const b = this._bot(name);
            const all = b.mem.semantic.all(this.now());
            if (!all.length) return '';
            const legacy = new Set((b.facts ?? []).map(f => String(f.text).trim().toLowerCase()));
            const retrieved = b.mem.semantic.retrieveTopK(String(query ?? ''), { k: 6, now: this.now() })
                .filter(f => !(f.category === 'completed_deed' && legacy.has(String(f.text).trim().toLowerCase())));
            const { pinned, relevant } = compactMemoryLines(all, retrieved, { maxPinned: 3, k: 3 });
            const out = [];
            if (pinned.length) out.push('Pinned memory: ' + pinned.join(' | '));
            if (relevant.length) out.push('Relevant memories: ' + relevant.join(' | '));
            return out.join('\n');
        } catch { return ''; }
    }

    /** (T25) zero-token side-goal: valuable blocks seen while busy are remembered and shown on the next turn. */
    _noteSideGoals(name) {
        const b = this._bot(name);
        const busy = !!b.plan || !!(b.action && !b.action.done && !b.action.idle_wander);
        const found = noticedValuables(this.bridge.states?.[name]?.nearby?.notableBlocks ?? []);
        if (busy && found.length) {
            b.noticed ??= {};
            for (const f of found) {
                if (!b.noticed[f]) { try { b.mem.working.addEvent('noticed nearby: ' + f); } catch { /* ignore */ } }
                b.noticed[f] = this.now();
            }
        }
        const fresh = Object.entries(b.noticed ?? {}).filter(([, t]) => this.now() - t <= 3 * 60 * 1000).map(([k]) => k);
        b.noticed = Object.fromEntries(fresh.map(k => [k, b.noticed[k]]));
        return fresh.length ? 'Noticed nearby: ' + fresh.join(', ') + ' (you can remember it as a future goal; do not drop the current task for it).' : '';
    }
    _remember(name, line) {
        const b = this._bot(name); b.history.push(line); b.hist.push({ t: this.now(), line });
        if (b.history.length > 30) b.history.splice(0, b.history.length - 30);
        if (b.hist.length > 30) b.hist.splice(0, b.hist.length - 30);
        this._persist(name);
    }
    _loadSaved(name) {
        try {
            const rec = this.bridge.store?.get?.(name);
            return rec ? restoreBrainMemory(rec) : null;
        } catch { return null; }
    }
    _persist(name) {
        const store = this.bridge.store;
        if (!store?.setMeta) return;
        this._persist_timers ??= {};
        clearTimeout(this._persist_timers[name]);
        const t = this._persist_timers[name] = setTimeout(() => {
            try {
                const b = this.bots[name];
                if (b) store.setMeta(name, 'brain', { history: b.history.slice(-20), history_t: b.hist.slice(-20).map(h => h.t), facts: b.facts.slice(-this.memory_ttl.facts_max), last_goal: b.plan?.goal ?? b.last_goal ?? null, saved_at: new Date().toISOString() });
            } catch (e) { this.log('persist failed for', name, e?.message ?? e); }
        }, this.persist_delay_ms ?? 1000);
        t.unref?.();
    }
    /** (T44) notable completed facts: kept beyond the short-term chat TTL, bounded, labeled as past. */
    _noteFact(name, text) {
        const b = this._bot(name);
        b.facts.push({ t: this.now(), text: String(text).slice(0, 140) });
        if (b.facts.length > this.memory_ttl.facts_max) b.facts.splice(0, b.facts.length - this.memory_ttl.facts_max);
        this._persist(name);
        this._autoMemory(name, 'completed_deed', deedKey(text), text);
    }
    _factsLine(name) {
        const b = this._bot(name);
        if (!b.facts.length) return '';
        const now = this.now();
        return 'Past completed facts (already done, do NOT repeat unless asked again): ' + b.facts.map(f => f.text + ' (' + ageLabel(now - f.t) + ')').join(' | ');
    }
    /** (T44) active short-term context: only fresh lines, each with its age; ephemeral actions fade fast. */
    _recentLines(name) {
        const b = this._bot(name);
        const now = this.now(), T = this.memory_ttl;
        const out = [];
        const noise = [];
        const PLAYER_CHAT = /^(.+?) \((public|whisper|bot)\): /;
        for (let i = 0; i < b.hist.length; i++) {
            const h = b.hist[i];
            const age = now - h.t;
            const line = h.line;
            let ttl;
            if (/^did /.test(line)) {
                const act = line.slice(4).split(' ')[0];
                ttl = EPHEMERAL_ACTIONS.test(act) ? T.ephemeral_ms : T.action_ms;
            } else if (/^EVENT: /.test(line)) ttl = T.event_ms;
            else if (/^me: finished /.test(line)) ttl = T.action_ms;
            else ttl = T.chat_ms;
            if (age > ttl) continue;
            let tag = '';
            // (MM-9) a player line the bot already replied to is marked, so an event is never mistaken for that request again
            if (PLAYER_CHAT.test(line)) {
                for (let j = i + 1; j < b.hist.length; j++) {
                    const nx = b.hist[j].line;
                    if (nx.startsWith('me (said): ')) { tag = ' [you answered this; it is NOT a new request now]'; break; }
                    if (PLAYER_CHAT.test(nx)) break;
                }
            }
            // (MM-9) reflex dodges / idle strolls are body noise: listed apart so they never push the conversation out
            if (/^did goTo \{"target":\{"block_loc"/.test(line) || /^did (wander|moveAway) /.test(line)) { noise.push(line + ' (' + ageLabel(age) + ')'); continue; }
            out.push(line + ' (' + ageLabel(age) + ')' + tag);
        }
        const keep = out.slice(-10);
        if (noise.length) keep.push('(movement on your own: ' + noise.slice(-2).join('; ') + ')');
        return keep;
    }
    /** (MM-9) the bot's own last words in chat, always shown so it remembers what it just said. */
    _ownWordsLine(name) {
        const b = this._bot(name);
        const now = this.now();
        const said = b.hist.filter(h => h.line.startsWith('me (said): ') && now - h.t <= this.memory_ttl.chat_ms).slice(-3);
        if (!said.length) return '';
        return 'What YOU yourself said in chat recently (newest last): ' + said.map(h => '"' + h.line.slice(11) + '" (' + ageLabel(now - h.t) + ')').join(', ') + '. If asked about what you said, use this.';
    }
    /** (T44) prev_plan only counts while fresh, not ephemeral, and the interrupted plan was not finished. */
    _livePrevPlan(name) {
        const b = this._bot(name);
        const p = b.prev_plan;
        if (!p) return null;
        if (this.now() - (p.interrupted_at ?? 0) > this.memory_ttl.prev_plan_ms) { b.prev_plan = null; return null; }
        const rem = p.remaining ?? [];
        if (!b.plan && rem.length && rem.every(a => EPHEMERAL_ACTIONS.test(a))) { return null; }
        return p;
    }

    /** (T25) a paused plan can be resumed within 2 min. */
    _livePaused(name) {
        const b = this._bot(name);
        const p = b.paused;
        if (!p) return null;
        if (this.now() - p.paused_at > this.memory_ttl.prev_plan_ms) { b.paused = null; return null; }
        return p;
    }
    _pausedLine(name) {
        const p = this._livePaused(name);
        if (!p) return '';
        return 'Paused task: "' + p.goal + '" (remaining steps: ' + (p.steps.map(st => bare(st?.action?.name || '?')).join(', ') || 'none') + '). If asked to continue/sigue, use "plan_intent": "resume".';
    }

    _memoryLines(name) {
        const s = this._bot(name).saved;
        if (!s) return '';
        const out = [];
        if (s.personality) out.push('Your personality: ' + String(s.personality).slice(0, 200));
        if (s.notes.length) out.push('Things you remember: ' + s.notes.join(' | '));
        if (s.last_goal && !this._bot(name).plan) out.push('Last session you were working on: ' + s.last_goal + ' (only resume if a player asks).');
        return out.join('\n');
    }

    async _commands(agent) {
        if (!this._spec) {
            const spec = await this.bridge.getCommands(agent);
            if (Array.isArray(spec) && spec.length) this._spec = spec;
            else return spec ?? [];
        }
        return [...this._spec, ...VIRTUAL_COMMANDS];
    }

    _context(name, extra = '') {
        const st = this.bridge.states?.[name] ?? {};
        const g = st.gameplay ?? {};
        const p = g.position ? [g.position.x, g.position.y, g.position.z].map(v => Math.round(v)).join(',') : '?';
        const inv = Object.entries(st.inventory?.counts ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, v]) => k + ' x' + v).join(', ') || 'empty';
        const b = this._bot(name);
        const creativeSet = new Set(st.nearby?.creativePlayers ?? []);
        const nearHumans = (st.nearby?.humanPlayers ?? []).map(pl => creativeSet.has(pl) ? pl + ' (creative)' : pl);
        // (T01) what the bot's own body is in and under, so the model acts on the real surroundings
        const sur = st.surroundings ?? {};
        const around = sur.below || sur.legs ? 'Around you: standing on ' + (sur.below ?? '?') + ', feet in ' + (sur.legs ?? '?') + ', head in ' + (sur.head ?? '?')
            + ', ' + (sur.firstBlockAboveHead && !/^(none|air)/i.test(String(sur.firstBlockAboveHead)) ? 'above you: ' + sur.firstBlockAboveHead : 'open sky above') + '.' : '';
        return [
            'You: ' + name + ' at ' + p + ', health ' + (g.health ?? '?') + '/20, food ' + (g.hunger ?? g.food ?? '?') + '/20, doing: ' + (st.action?.current ?? '?') + ', time ' + (g.timeLabel ?? '?') + '.',
            this._otherBotsLine(name),
            'Players near: ' + (nearHumans.join(', ') || 'none') + '. Other bots: ' + ((st.nearby?.botPlayers ?? []).join(', ') || 'none') + '. Entities near: ' + ((st.nearby?.entityTypes ?? []).slice(0, 10).join(', ') || 'none') + '.',
            around,
            'Inventory: ' + inv + '.',
            this._combatGearLine(name),
            (st.nearby?.droppedItems?.length ? 'Nearby dropped items: ' + st.nearby.droppedItems.slice(0, 6).map(it => it.name + ' x' + it.count + (it.pos ? ' at [' + it.pos.join(',') + ']' : '')).join(', ') + '.' : ''),
            (st.nearby?.notableBlocks?.length ? 'Nearby blocks: ' + st.nearby.notableBlocks.slice(0, 10).join(', ') + '.' : ''),
            (() => { const g = b.plan ?? this._livePrevPlan(name); return g ? 'Active goal: ' + g.goal + (g.order ? ' (order: "' + String(g.order).slice(0, 100) + '")' : '') + (g.remaining?.length ? ' | remaining: ' + g.remaining.join(', ') : '') + (b.plan ? '' : ' (interrupted)') : 'Active goal: none.'; })(),
            this._memoryLines(name),
            this._semanticMemoryLines(name, this._bot(name).last_text ?? ''),
            this._noteSideGoals(name),
            this._pausedLine(name),
            this._worldEventsLine(),
            this._factsLine(name),
            (() => { const r = this._recentLines(name); return 'Recent:' + (r.length ? '\n- ' + r.join('\n- ') : ' nothing recent.'); })(),
            this._ownWordsLine(name),
            extra,
        ].filter(Boolean).join('\n');
    }

    /** (T06) what the other bots are doing and last said, so an order for several bots gets split, not duplicated. */
    _otherBotsLine(name) {
        const others = (this.bridge.agents ?? []).filter(a => a.in_game && a.name !== name).map(a => a.name);
        if (!others.length) return '';
        return 'Other bots now: ' + others.map(o => {
            const st = this.bridge.states?.[o] ?? {};
            const ob = this.bots[o];
            const said = ob?.hist?.slice().reverse().find(h => h.line.startsWith('me (said): ') && this.now() - h.t <= this.memory_ttl.chat_ms)?.line;
            return o + ' doing ' + (st.action?.current ?? '?') + (ob?.plan ? ' (plan: ' + ob.plan.goal + ')' : '') + (said ? ', last said "' + said.slice(11, 90) + '"' : '');
        }).join('; ') + '.';
    }

    /** (T12) a bot that names another bot in what it says is heard by that bot, which answers through its own brain.
     *  At most two hops (bot -> bot -> bot), and one hop per pair every 4 s, so two bots never chat in a loop. */
    _botHear(from, msg) {
        const depth = this._bot(from).bot_depth ?? 0;
        if (depth >= 2) return;
        const others = (this.bridge.agents ?? []).filter(a => a.in_game && a.name !== from).map(a => a.name);
        for (const o of others) {
            if (!new RegExp('(^|[^\\p{L}\\d_])' + o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\p{L}\\d_])', 'iu').test(msg)) continue;
            const key = 'bothear|' + from + '|' + o, now = Date.now();
            if (now - (this._event_last[key] ?? 0) < 4000) continue;
            this._event_last[key] = now;
            this.log('bot-to-bot', from, '->', o, JSON.stringify(msg.slice(0, 80)));
            setTimeout(() => this.handle(o, { kind: 'player_chat', from, text: msg, channel: 'bot', addressed: true, routed_to: [o], depth: depth + 1 })
                .catch(e => this.log('bot-to-bot failed', e?.message ?? e)), 300);
        }
    }

    async _callModel(model, system, user, { timeout_ms = 8000, max_tokens = 200 } = {}) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeout_ms);
        const t0 = Date.now();
        try {
            const body = { model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens, temperature: 0.3, response_format: { type: 'json_object' } };
            if (!this._no_reasoning_flag.has(model)) body.reasoning = { enabled: false };
            let res = await this.fetch(this.endpoint, { method: 'POST', signal: ctrl.signal, headers: { Authorization: 'Bearer ' + this.api_key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            let json = await res.json();
            if (!res.ok && /reasoning/i.test(JSON.stringify(json)) && body.reasoning) {
                this._no_reasoning_flag.add(model); delete body.reasoning;
                res = await this.fetch(this.endpoint, { method: 'POST', signal: ctrl.signal, headers: { Authorization: 'Bearer ' + this.api_key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
                json = await res.json();
            }
            if (!res.ok) throw new Error('model ' + model + ' HTTP ' + res.status + ': ' + JSON.stringify(json?.error ?? json).slice(0, 200));
            const u = json.usage ?? {};
            this.cost.calls++; this.cost.usd += Number(u.cost ?? 0); this.cost.prompt_tokens += u.prompt_tokens ?? 0; this.cost.completion_tokens += u.completion_tokens ?? 0;
            return { data: parseJsonReply(json.choices?.[0]?.message?.content), ms: Date.now() - t0, tokens: (u.prompt_tokens ?? 0) + '+' + (u.completion_tokens ?? 0) };
        } finally { clearTimeout(timer); }
    }

    _say(name, text) {
        const msg = String(text ?? '').trim();
        if (!msg) return null;
        // (T10) no junk, no echoes, no floods in game chat
        const gate = chatGate(this._said ??= [], name, msg, Date.now());
        if (!gate.ok) { this.log('say dropped for', name, gate.reason, JSON.stringify(msg.slice(0, 60))); return null; }
        this._remember(name, 'me (said): ' + msg.slice(0, 120));
        const sent = this.bridge.runCommand(name, 'say', { message: msg.slice(0, 250) }, { timeout_ms: 5000 }).catch(() => {});
        this._botHear(name, msg);
        return sent;
    }

    /** T09: instant head turn to a real player (not an action, does not interrupt anything). */
    _glance(name, who) {
        if (!who || who === name || who === 'game') return null;
        const st = this.bridge.states?.[name];
        const near = [...(st?.nearby?.humanPlayers ?? []), ...(st?.nearby?.botPlayers ?? [])];
        if (st && !near.includes(who)) return null;
        return this.bridge.runCommand(name, 'glance', { player_name: who }, { timeout_ms: 3000 }).catch(() => {});
    }

    _clearPickupBuf(name) {
        const buf = this._pickup_buf[name];
        if (buf) { clearTimeout(buf.timer); delete this._pickup_buf[name]; }
    }

    /** buildHouse runs in mcp/builder.js: minutes long, cancelled by any newer order, ends with an honest report in chat. */
    _build(name, action) {
        const b = this._bot(name);
        const gen = b.gen;
        const rec = b.action = { name: 'buildHouse', params: action.params ?? {}, t: Date.now(), done: false, idle_wander: false };
        b.building = true;
        b.self_item_until = Date.now() + this.self_pickup_cooldown_ms;
        this._clearPickupBuf(name);
        const p = buildHouseByHand(this.bridge, name, {
            player: b.last_from, wood: action.params?.wood,
            isCancelled: () => this._bot(name).gen !== gen,
            log: (m) => this.log('build', name, m),
        }).then(async (rep) => {
            const line = summarizeBuild(rep);
            this.last_build = rep;
            this._remember(name, 'did buildHouse -> ' + line.slice(0, 160));
            this.log('build report', name, JSON.stringify(rep).slice(0, 600));
            if (!rep.cancelled) {
                this._noteFact(name, 'built: ' + line.slice(0, 100));
                const pos = this.bridge.states?.[name]?.gameplay?.position;
                if (pos && !rep.error) this._autoMemory(name, 'place', 'place:house', 'house built near [' + [pos.x, pos.y, pos.z].map(v => Math.round(v)).join(',') + ']', 'minor');
                await this._reportBuild(name, line);
            }
            return { result: line, error: rep.error ?? null };
        }).catch(e => ({ error: e?.message ?? String(e) })).finally(() => {
            rec.done = true;
            if (b.action === rec) b.building = false;
            b.self_item_until = Date.now() + this.self_pickup_cooldown_ms;
        });
        b.current = p;
        return p;
    }

    async _reportBuild(name, line) {
        const sys = 'You are ' + name + ', a Minecraft bot. Tell the players in ONE short casual line (max 20 words) the honest result of your building job. Never claim more than the report says. Write in the same language as this text: "' + (this._bot(name).last_text || 'hola') + '". Output ONLY JSON: {"say": string}';
        try { const r = await this._callModel(this.reflex_model, sys, 'Report: ' + line, { timeout_ms: 6000, max_tokens: 80 }); this._say(name, r.data?.say || line); }
        catch { this._say(name, line); }
    }

    _fire(name, action, timeout_ms = 120000, { idle_wander = false, reflex_dodge = false } = {}) {
        if (action?.name === 'buildHouse') return this._build(name, action);
        const b = this._bot(name);
        if (action.name === 'stop') { b.plan = null; b.prev_plan = null; b.building = false; }
        const t = Date.now();
        const produces = /^(collectBlocks|craftRecipe|smeltItem|takeFromChest|buildHouse|mine|harvest|gather)$/i.test(action.name);
        if (produces) { b.self_item_until = t + this.self_pickup_cooldown_ms; this._clearPickupBuf(name); }
        const rec = b.action = { name: action.name, params: action.params, t, done: false, idle_wander };
        // (T07) a fight is standing still in one place for a long while: Mindcraft's 'unstuck' mode took that for
        // being stuck after 20 s and walked the bot out of the fight. Off while this attack runs.
        const fight = action.name === 'attack';
        if (fight) this.bridge.setMode?.(name, 'unstuck', false)?.catch?.(() => {});
        if (fight) {
            b.ordered_fight = true;
            // (T07c) an ordered fight is not abandoned by cowardice unless health is critical
            this._combatCourage(name);
        }
        let prep = Promise.resolve();
        if (fight) {
            // (T07a/T14) equip the best melee weapon, or (bare-handed) pick up a weapon dropped within ~8 blocks, before fighting
            try {
                const st = this.bridge.states?.[name] ?? {};
                const cp = combatPrep(st.inventory?.counts ?? {}, st.nearby?.droppedItems ?? [], st.gameplay?.position ?? null, 8);
                if (cp.kind === 'equip') {
                    this.log('equip best weapon (T07a):', name, cp.item);
                    prep = Promise.resolve(this.bridge.runCommand(name, 'equip', { item_name: cp.item }, { timeout_ms: 5000 })).catch(() => {});
                } else if (cp.kind === 'pickup' && Array.isArray(cp.pos)) {
                    this.log('pick up dropped weapon before fight (T07a):', name, cp.item, cp.pos.join(','));
                    prep = Promise.resolve(this.bridge.runCommand(name, 'goTo', { target: { block_loc: cp.pos }, closeness: 0 }, { timeout_ms: 15000 })).catch(() => {});
                }
            } catch (e) { this.log('combat prep failed', e?.message ?? e); }
        }
        const p = fight ? prep.then(() => this.bridge.runCommand(name, action.name, action.params, { timeout_ms })) : this.bridge.runCommand(name, action.name, action.params, { timeout_ms })
            .then(r => {
                rec.done = true;
                if (produces) b.self_item_until = Date.now() + this.self_pickup_cooldown_ms;
                if (fight && !(b.action?.name === 'attack' && !b.action.done)) { this.bridge.setMode?.(name, 'unstuck', true)?.catch?.(() => {}); b.ordered_fight = false; }
                const timed_out = /timed out/i.test(r?.error ?? '');
                const out = timed_out ? 'still running after ' + Math.round((Date.now() - t) / 1000) + 's' : (r?.error ? 'ERROR ' + r.error : String(r?.result ?? 'done'));
                if (!idle_wander) this._remember(name, 'did ' + action.name + ' ' + JSON.stringify(action.params) + ' -> ' + out.replace(/\s+/g, ' ').slice(0, 140));
                if (!idle_wander && !reflex_dodge && EPHEMERAL_ACTIONS.test(action.name)) b.last_ephemeral = { name: action.name, t: this.now() };
                // (T34) reached a named place (home/base/casa...) the player talked about: remember its coordinates
                if (action.name === 'goTo' && !idle_wander && !reflex_dodge && !r?.error && !timed_out && mentionsPlace(b.last_text ?? '')) {
                    const pos = this.bridge.states?.[name]?.gameplay?.position;
                    const word = (/(casa|home|house|base|refugio|almacen|almacén|storage|mina|mine|granja|farm|aldea|village)/i.exec(String(b.last_text ?? '')) ?? [])[0];
                    if (pos && word) this._autoMemory(name, 'place', 'place:' + word.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''), word.toLowerCase() + ' is at [' + [pos.x, pos.y, pos.z].map(v => Math.round(v)).join(',') + ']', 'minor');
                }
                // (T44) a successful handover is a notable completed fact; the current order counts as delivered
                if (action.name === 'givePlayer' && !r?.error && !timed_out && !/could not|don't have|do not have|no .* to give|failed/i.test(String(r?.result ?? ''))) {
                    const who = action.params?.player_name ?? '?';
                    this._noteFact(name, 'gave ' + (itemsLabel(action.params?.items) || 'items') + ' to ' + who);
                    b.delivered = { seq: b.order_seq, player: who, items: { ...(action.params?.items ?? {}) }, t: this.now() };
                    this.log('delivered', name, JSON.stringify(b.delivered));
                }
                // (Phase 4, T45) keep a structured ActionResult so replies can be checked against real outcomes
                this._noteActionResult(name, action, r, timed_out);
                return { ...r, timed_out };
            })
            .catch(e => { rec.done = true; this._noteActionResult(name, action, { error: e?.message ?? String(e) }, false); if (!idle_wander && !reflex_dodge && EPHEMERAL_ACTIONS.test(action.name)) b.last_ephemeral = { name: action.name, t: this.now() }; if (produces) b.self_item_until = Date.now() + this.self_pickup_cooldown_ms; if (fight && !(b.action?.name === 'attack' && !b.action.done)) { this.bridge.setMode?.(name, 'unstuck', true)?.catch?.(() => {}); b.ordered_fight = false; } return { error: e?.message ?? String(e) }; });
        b.current = p;
        this._survival(name, true);
        p.then(() => { if (b.current === p) this._survival(name, false); });
        return p;
    }

    /** (Phase 4, T45) remember the verified outcome of an action as an ActionResult (last 5 per bot). */
    _noteActionResult(name, action, r, timed_out) {
        try {
            const b = this._bot(name);
            const resText = String(r?.result ?? '');
            const softFail = /could not|couldn't|don't have|do not have|no .* (found|to give)|not found|failed|cannot|unable/i.test(resText);
            let result;
            if (r?.error && !timed_out) result = { ok: false, error: String(r.error).slice(0, 200), reason: /timed? ?out/i.test(String(r.error)) ? 'timeout' : 'error', retryable: true };
            else if (softFail && action?.name !== 'say') result = { ok: false, error: resText.replace(/\s+/g, ' ').slice(0, 200), reason: 'no_effect', retryable: true };
            else result = { ok: true, error: null, reason: null, retryable: false };
            // (T45) Mindcraft reports digging failures as normal output text ("No obsidian nearby to collect.",
            // "Don't have right tools to break obsidian."): record them as real failures with the factual reason
            const mineText = (r?.error ? String(r.error) + ' ' : '') + resText;
            const mineFail = timed_out ? null : miningFailureReason(action?.name, mineText);
            const isAirBreak = action?.name !== 'placeBlockAt' || action?.params?.type === 'air';
            if (mineFail && isAirBreak) {
                result = { ok: false, error: mineFail, reason: /herramienta/.test(mineFail) ? 'missing_tool' : /encontr/.test(mineFail) ? 'not_found' : 'no_effect', retryable: true };
                b.mine_issue = { reason: mineFail, target: miningTargetType(action, b.open_mine?.text ?? ''), action: action?.name, t: this.now() };
                this.log('mining failed (T45):', name, action?.name, JSON.stringify(mineFail));
            } else if (isAirBreak && !timed_out && !r?.error && miningSucceeded(action?.name, resText)) {
                b.mine_issue = null; b.open_mine = null;
            } else if (action?.name === 'useOn' && b.open_mine && /used \w+ on /i.test(resText)) {
                b.mine_issue = { reason: 'useOn solo hizo clic derecho y no rompió el bloque', target: miningTargetType(action, b.open_mine.text), action: 'useOn', t: this.now() };
            }
            // (T48) the attack result itself says the player died ("Successfully killed player.")
            if (action?.name === 'attack' && !r?.error && /successfully killed/i.test(resText)) {
                const victim = action.params?.target?.player;
                if (victim) this._playerDied(name, { player: victim, killer: name, message: victim + ' was killed by ' + name, source: 'attack_result' });
            }
            (b.recent_results ??= []).push({ action: action?.name ?? '', result, t: this.now() });
            if (b.recent_results.length > 5) b.recent_results.splice(0, b.recent_results.length - 5);
            if (!result.ok && !timed_out) this.log('action failed (T45)', name, action?.name, JSON.stringify(result.error));
        } catch { /* never break action flow */ }
    }

    /** (Phase 4, T45) recent ActionResults of this bot (optionally only those since time t). */
    _recentResults(name, since = 0) {
        return (this._bot(name).recent_results ?? []).filter(x => x.t >= since).map(x => x.result);
    }

    /** (T07c) ordered fight: cowardice stays off while health > critical (5); at critical health it may flee. */
    _combatCourage(name) {
        const b = this._bot(name);
        if (!b.ordered_fight) return;
        const hp = this.bridge.states?.[name]?.gameplay?.health;
        const keep = shouldKeepFighting(hp);
        if (keep) { if (b.coward) b.coward = false; this.bridge.setMode?.(name, 'cowardice', false)?.catch?.(() => {}); }
        else { this.log('critical health in ordered fight (T07c):', name, hp, '<=', CRITICAL_HEALTH); this.bridge.setMode?.(name, 'cowardice', true)?.catch?.(() => {}); }
    }

    /** (T07a/T14) nearby dropped weapons/armor, shown only while combat or a threat is active. */
    _combatGearLine(name) {
        const b = this._bot(name);
        const st = this.bridge.states?.[name] ?? {};
        const threat = this._fighting(name) || b.ordered_fight || !!b.plan && /attack|kill|fight|mat|pele/i.test(String(b.plan.goal ?? ''))
            || (b.last_hurt_t && this.now() - b.last_hurt_t < 20000);
        if (!threat) return '';
        try { return droppedGearLine(st.inventory?.counts ?? {}, st.nearby?.droppedItems ?? [], st.gameplay?.position ?? null, 8); } catch { return ''; }
    }

    /** In a fight right now: an attack this brain started that has not ended, or the bot reports an attack. */
    _fighting(name) {
        const a = this._bot(name).action;
        return (a?.name === 'attack' && !a.done) || /attack/i.test(String(this.bridge.states?.[name]?.action?.current ?? ''));
    }

    /** (T07) The fast part of being hit, no model: jump away from a player/bot attacker at once; the brain thinks meanwhile. */
    _dodge(name, d, players) {
        if (!d.by || d.by === name || !players.has(d.by) || !d.at || !d.from) return;
        if (this._fighting(name)) return;
        const now = Date.now();
        if (now - (this._event_last['dodge|' + name] ?? 0) < 1500) return;
        this._event_last['dodge|' + name] = now;
        const to = fleeTarget(d.at, d.from, 5);
        this.log('dodge', name, 'from', d.by, '->', [to.x, to.y, to.z].join(','));
        this._fire(name, { name: 'goTo', params: { target: { block_loc: [to.x, to.y, to.z] }, closeness: 2 } }, 10000, { reflex_dodge: true });
    }

    // (T15) Flee-from-mobs (cowardice) only while the bot has nothing to do: an order is never pulled away by it.
    // self_preservation (lava, fire, drowning, low health), self_defense and auto-eat stay as they are.
    _survival(name, busy) {
        const b = this._bot(name);
        clearTimeout(b.idle_timer);
        if (busy) {
            this._cancelIdleWander(name);
            if (b.coward) { b.coward = false; this.bridge.setMode?.(name, 'cowardice', false)?.catch?.(() => {}); }
            return;
        }
        b.idle_timer = setTimeout(() => {
            if (b.coward || this.survival_idle === false) return;
            if (b.plan) { this._survival(name, false); return; } // still planning: look again later
            b.coward = true;
            this.bridge.setMode?.(name, 'cowardice', true)?.catch?.(() => {});
        }, this.idle_flee_ms ?? 15000);
        b.idle_timer.unref?.();
        this._scheduleIdleWander(name);
    }

    // (T30) Never stand frozen idle: gently wander after idle_wander_ms when no plan/action is active.
    _cancelIdleWander(name) {
        const b = this._bot(name);
        clearTimeout(b.idle_wander_timer);
        b.idle_wander_timer = null;
    }
    _scheduleIdleWander(name) {
        if (!this.idle_wander_enabled || !this.enabled) return;
        const b = this._bot(name);
        clearTimeout(b.idle_wander_timer);
        b.idle_wander_timer = setTimeout(() => {
            b.idle_wander_timer = null;
            if (!this.enabled || !this.idle_wander_enabled) return;
            if (b.plan || this._fighting(name)) return;
            if (b.action && !b.action.done) return;
            const agents = this.bridge.agents ?? [];
            if (agents.length && !agents.some(a => a.name === name && a.in_game)) return;
            this.log('idle wander', name);
            this._fire(name, { name: 'wander', params: { seconds: 35, radius: 9 } }, 45000, { idle_wander: true });
        }, this.idle_wander_ms);
        b.idle_wander_timer.unref?.();
    }

    /** One player message (already routed by the bridge): every routed bot thinks for itself, in parallel. */
    async onPlayerChat(entry) {
        if (entry.kind !== 'player_chat' || !entry.from) return;
        const in_game = (this.bridge.agents ?? []).filter(a => a.in_game).map(a => a.name);
        const targets = (entry.routed_to ?? [entry.agent]).filter(n => in_game.includes(n));
        await Promise.all(targets.map(name => this.handle(name, entry)));
    }

    _worldEventsLine() {
        const now = Date.now();
        this.world_events = this.world_events.filter(e => now - e.t < 45000);
        if (!this.world_events.length) return '';
        return 'Recent game events: ' + this.world_events.slice(-8).map(e => e.text + ' (' + Math.round((now - e.t) / 1000) + 's ago)').join('; ') + '.';
    }

    // (T29, T37) Suppress pickup reflex spam while actively mining/crafting/building or within post-action cooldown.
    _isItemProducingAction(name) {
        const b = this._bot(name);
        if (b.building) return true;
        if (b.self_item_until && Date.now() < b.self_item_until) return true;
        const a = b.action;
        return !!(a && !a.done && /^(collectBlocks|craftRecipe|smeltItem|takeFromChest|buildHouse|mine|harvest|gather)$/i.test(a.name));
    }
    _bufferPickup(name, items) {
        if (!this.enabled || !name || !items || typeof items !== 'object') return;
        if (this._isItemProducingAction(name)) return;
        const buf = (this._pickup_buf[name] ??= { items: {}, timer: null });
        for (const [k, v] of Object.entries(items)) {
            const n = Number(v) || 0;
            if (n > 0) buf.items[k] = (buf.items[k] ?? 0) + n;
        }
        clearTimeout(buf.timer);
        buf.timer = setTimeout(() => {
            const gained = buf.items;
            delete this._pickup_buf[name];
            const entries = Object.entries(gained).filter(([, v]) => v > 0);
            if (!entries.length || !this.enabled) return;
            if (this._isItemProducingAction(name) || this._fighting(name)) return;
            const summary = entries.map(([k, v]) => v + ' ' + k).join(', ');
            const text = name + ' picked up: ' + summary;
            const now = Date.now();
            this.world_events.push({ t: now, agent: name, text });
            this._remember(name, 'EVENT: ' + text);
            this.log('event', text);
            const key = 'pickup|' + name;
            if (now - (this._event_last[key] ?? 0) < 2500) return;
            this._event_last[key] = now;
            const agents = this.bridge.agents ?? [];
            if (agents.length && !agents.some(a => a.name === name && a.in_game)) return;
            const why = this._pickupMatters(name, now);
            if (!why) { this.log('pickup recorded silently (T42)', text); return; }
            this.log('pickup matters (T42):', why);
            const from = this._bot(name).last_from ?? 'game';
            this.handle(name, { kind: 'player_chat', from, text: text + ' (picked up from the ground, not necessarily a gift or a request to give it back. Nobody asked you to hand it over: do NOT give it back and NEVER say "here you go" / "toma" / "aqui tienes" unless you are actually running givePlayer for an item the player asked you to bring)', channel: 'event', routed_to: [name], event: true, pickup: true })
                .catch(e => this.log('pickup reaction failed', e?.message ?? e));
        }, this.pickup_debounce_ms);
        buf.timer.unref?.();
    }
    /** (T42) A pickup wakes the brain only if it matters: an active goal/plan, the bot busy with item work,
     *  or a player talked to it recently (within ~30 s). Otherwise it is only remembered. */
    _pickupMatters(name, now = Date.now()) {
        const b = this._bot(name);
        if (b.plan) return 'active plan';
        const a = b.action;
        if (a && !a.done && !a.idle_wander) return 'busy with ' + a.name;
        if (b.last_chat_t && now - b.last_chat_t <= this.pickup_chat_window_ms) {
            // (T42 follow-up) recent chat alone is not enough: only chat that was about items (give/bring/take/keep...)
            // and whose order is still open (not already delivered) can make a pickup relevant.
            if (b.delivered && b.delivered.seq === b.order_seq) return null;
            if (ITEM_TALK_RE.test(String(b.last_text ?? ''))) return 'recent item-related player chat ' + Math.round((now - b.last_chat_t) / 1000) + 's ago';
            return null;
        }
        return null;
    }

    _playerOf(action) {
        return action?.name === 'goTo' && typeof action.params?.target?.player === 'string' ? action.params.target.player : null;
    }

    /** (T43) after a goTo-player started by the reflex ends, notify on arrival (unless something newer took over). */
    _arrivalAfter(name, gen, action, promise, from) {
        const player = this._playerOf(action);
        if (!player || !this.arrival_notice) return;
        const b = this._bot(name);
        const rec = b.action;
        promise.then(res => {
            if (b.gen !== gen || b.action !== rec || b.plan) return;
            if (!res || res.error || res.timed_out) return;
            return this._arrived(name, player, from, gen);
        }).catch(e => this.log('arrival notice failed', e?.message ?? e));
    }

    /** (T43) Look at the player and say a model-written arrival line; if the order was to bring items, hand them over. */
    async _arrived(name, player, from, gen, { may_give = true } = {}) {
        const b = this._bot(name);
        this._glance(name, player);
        const order = (b.last_text ? (b.last_from ?? from) + ': "' + b.last_text + '"' : '(none)') + (b.delivered && b.delivered.seq === b.order_seq ? ' (ALREADY delivered: ' + itemsLabel(b.delivered.items) + ' given to ' + b.delivered.player + ')' : '');
        const sys = 'You are ' + name + ', a Minecraft bot. You just reached the player ' + player + ' after going to them. '
            + 'Let them know you arrived / get their attention in ONE short casual line (max 12 words), in the same language as the last order. Never claim you gave items before handing them over. '
            + 'If the last order asked you to bring/give/deliver items to them and your Inventory has them, set "give" to those items with exact item names and counts; otherwise "give": null. '
            + 'Output ONLY JSON: {"say": string, "give": {"item_name": count} | null}';
        let d = {};
        try {
            d = (await this._callModel(this.reflex_model, sys, this._context(name, 'Last order: ' + order), { timeout_ms: 6000, max_tokens: 100 })).data ?? {};
        } catch (e) { this.log('arrival model failed', name, e?.message ?? e); return null; }
        if (b.gen !== gen) return null;
        let give = may_give && d.give && typeof d.give === 'object' && !Array.isArray(d.give) ? d.give : null;
        if (give && b.delivered && b.delivered.seq === b.order_seq) { this.log('arrival give skipped (T44): order already delivered', name); give = null; }
        this.log('arrival', name, 'at', player, JSON.stringify({ say: d.say ?? '', give }));
        if (!give) { this._say(name, d.say); return null; }
        const spec = await this._commands(name);
        const names = [...new Set([...(this.bridge.agents ?? []).map(a => a.name), ...Object.values(this.bridge.states ?? {}).flatMap(s => s?.nearby?.humanPlayers ?? []), player])];
        const act = normalizeAction({ name: 'givePlayer', params: { player_name: player, items: give } }, spec, names, this.bridge.states?.[name]?.inventory?.counts ?? {});
        if (!act) { this._say(name, d.say); return null; }
        const res = await this._fire(name, act, 30000);
        if (b.gen !== gen) return res;
        // say the model's line only after the handover really happened (T38)
        if (!res?.error) this._say(name, d.say);
        else this.log('arrival give failed', name, res.error);
        return res;
    }

    /** (T48) a player died. If this bot killed them, stop attacking/chasing that player, note it, and react once. */
    _playerDied(name, d) {
        const victim = d?.player;
        if (!victim || victim === name) return;
        const b = this._bot(name);
        const key = 'pdeath|' + name + '|' + victim, now = Date.now();
        const duplicate = now - (this._event_last[key] ?? -1e12) < 8000;   // same death seen via death message and attack result
        if (!duplicate) this._event_last[key] = now;
        const byMe = d.killer === name;
        const text = victim + ' died' + (d.killer ? ' (' + (byMe ? 'killed by you, ' + name : 'killed by ' + d.killer) + ')' : '') + ': "' + String(d.message ?? '').slice(0, 120) + '"';
        this.world_events.push({ t: now, agent: name, text });
        this._remember(name, 'EVENT: ' + text);
        this.log('event', name, text);
        if (!byMe) return;
        if (!duplicate) this._noteFact(name, 'killed ' + victim);
        b.last_kill = { player: victim, t: this.now() };
        const a = b.action;
        const chasing = a && !a.done && (a.name === 'attack' || a.name === 'follow') && (!a.params?.target?.player || a.params.target.player === victim);
        if (chasing) {
            this.log('kill: stopping', a.name, 'on', victim, name);
            this.bridge.runCommand(name, 'stop', {}, { timeout_ms: 8000 }).catch(() => {});
        }
        if (b.plan && /attack|kill|fight|mat/i.test(String(b.plan.goal ?? ''))) b.plan = null;
        if (duplicate) return;
        const in_game = (this.bridge.agents ?? []).filter(x => x.in_game).map(x => x.name);
        if (!in_game.includes(name)) return;
        setTimeout(() => this.handle(name, { kind: 'player_chat', from: victim, text: 'GAME EVENT: you just killed ' + victim + ' ("' + String(d.message ?? '') + '"). The fight with ' + victim + ' is over: do not keep attacking or chasing them.', channel: 'event', routed_to: [name], event: true, kill: true })
            .catch(e => this.log('kill reaction failed', e?.message ?? e)), 300);
    }

    /** Game events (T22): every one goes into the bots' context; hits by a player and deaths also get a reaction. */
    onGameEvent(ev) {
        if (!this.enabled || !ev?.agent) return;
        const d = ev.detail ?? {};
        let text = null, react = false;
        const players = new Set([...(this.bridge.agents ?? []).map(a => a.name), ...Object.values(this.bridge.states ?? {}).flatMap(s => s?.nearby?.humanPlayers ?? [])]);
        if (ev.type === 'game_hurt' && d.source === 'game') {
            const isCreative = !!(d.creative || (this.bridge.states?.[ev.agent]?.nearby?.creativePlayers ?? []).includes(d.by));
            this._bot(ev.agent).last_hurt_t = this.now();
            if (d.health != null && this.bridge.states?.[ev.agent]?.gameplay) { /* state health is refreshed by the bridge */ }
            this._combatCourage(ev.agent);
            text = ev.agent + ' was hit by ' + (d.by ?? 'something') + (isCreative ? ' (in Creative mode - cannot take damage)' : '') + (d.health != null ? ' (health ' + d.health + '/20)' : '');
            this._dodge(ev.agent, d, players);
            // in a fight the hits are expected: no reaction call for each of them (a death still gets one)
            react = !!d.by && players.has(d.by) && d.by !== ev.agent && !this._fighting(ev.agent);
        } else if (ev.type === 'game_died' && d.source === 'game') {
            text = ev.agent + ' died: "' + (d.message ?? 'died') + '"';
            react = true;
            this._noteFact(ev.agent, 'died: ' + String(d.message ?? 'died').slice(0, 80));
        } else if (ev.type === 'game_respawn' && d.source === 'game') {
            text = ev.agent + ' respawned at the world spawn';
        } else if (ev.type === 'game_player_died' && d.source === 'game') {
            const parsed = d.player ? d : { ...(parseDeathMessage(d.message) ?? {}), ...d };
            this._playerDied(ev.agent, parsed);
            return;
        } else if (ev.type === 'bot_pickup') {
            this._bufferPickup(ev.agent, d.items);
            return;
        } else if (ev.type === 'bot_disconnected') {
            text = ev.agent + ' left the game';
        }
        if (!text) return;
        const now = Date.now();
        // hits come in bursts: one line per bot+attacker every 3 s, one reaction every 6 s
        const key = ev.type + '|' + ev.agent + '|' + (d.by ?? '');
        if (ev.type === 'game_hurt' && now - (this._event_last['line|' + key] ?? 0) < 3000) return;
        this._event_last['line|' + key] = now;
        this.world_events.push({ t: now, agent: ev.agent, text });
        this._remember(ev.agent, 'EVENT: ' + text);
        this.log('event', text);
        if (ev.type === 'game_died') this._event_last['died|' + ev.agent] = now;
        if (!react || now - (this._event_last['react|' + key] ?? 0) < 6000) return;
        this._event_last['react|' + key] = now;
        // a killing blow also arrives as a hit: wait a moment and react to the death only
        const delay = ev.type === 'game_hurt' ? 600 : 0;
        setTimeout(() => {
            if (ev.type === 'game_hurt' && Date.now() - (this._event_last['died|' + ev.agent] ?? 0) < 3000) return;
            const in_game = (this.bridge.agents ?? []).filter(a => a.in_game).map(a => a.name);
            if (!in_game.includes(ev.agent)) return;
            this.handle(ev.agent, { kind: 'player_chat', from: d.by ?? 'game', text, channel: 'event', routed_to: [ev.agent], event: true })
                .catch(e => this.log('event reaction failed', e?.message ?? e));
        }, delay);
    }

    async handle(name, entry) {
        const t_msg = Date.now();
        const b = this._bot(name);
        const is_event = entry.channel === 'event';
        const is_bot = entry.channel === 'bot';   // T12: another bot spoke to this one
        b.bot_depth = is_bot ? (entry.depth ?? 1) : 0;
        if (!is_event && !is_bot) { this._last_player_text = entry.text; b.last_from = entry.from; b.last_text = entry.text; b.last_chat_t = this.now(); b.order_seq++; }
        // a new order supersedes any plan still running; preserve prev_plan so partial updates (T24) keep remaining subtasks
        // (T25) EXCEPT while a plan is running (or paused): then the plan keeps going until the model says how the
        // new message relates to it (plan_intent: append / pause / continue / resume / replace / cancel).
        const pturn = !is_event && !is_bot;
        b.turn_seq = (b.turn_seq ?? 0) + 1;
        const turn = b.turn_seq;
        const defer = pturn && (!!b.plan || !!this._livePaused(name));
        const running_plan = defer ? b.plan : null;
        let gen = (is_event || is_bot || defer) ? b.gen : ++b.gen;
        const prev_plan = (pturn && b.plan) ? { ...b.plan, remaining: [...(b.plan.remaining ?? [])], interrupted_at: this.now() } : null;
        if (pturn && !defer) { b.plan = null; b.prev_plan = prev_plan; this._cancelIdleWander(name); }
        if (pturn && defer) this._cancelIdleWander(name);
        const spec = await this._commands(name);
        const cmds = compactCommands(spec);
        const names = [...new Set([...(this.bridge.agents ?? []).map(a => a.name), ...Object.values(this.bridge.states ?? {}).flatMap(s => s?.nearby?.humanPlayers ?? []), entry.from])];
        const ev_focus = is_event && !entry.pickup;
        // (T45) remember an open mining order so follow-ups ("pero picalo", "eres un mentiroso") still reroute useOn
        if (!is_event && !is_bot) {
            if (detectGoalIntent(entry.text) === 'mine') b.open_mine = { text: String(entry.text).slice(0, 160), t: this.now() };
            else if (b.open_mine && this.now() - b.open_mine.t > 120000) b.open_mine = null;
        }
        // (T48) recent nearby block placements, read from the zero-token buffer only when a player speaks
        const recentBlocks = (!is_event && !is_bot) ? (this.bridge.block_changes?.promptLine?.(name, Date.now()) ?? '') : '';
        const mineIssueLine = b.mine_issue && this.now() - b.mine_issue.t < 120000 ? 'LAST MINING ATTEMPT FAILED (real result): ' + b.mine_issue.reason + '. If asked about it, say this plainly; never claim you are mining, that it takes time, or that the block is too hard.' : '';
        const heard = is_event ? 'GAME EVENT, not chat: ' + entry.text : is_bot ? 'the bot ' + entry.from + ' says to you (bot-to-bot chat; answer briefly or do what it asks if it makes sense; say "" if nothing to add): "' + entry.text + '"' : (entry.channel === 'whisper' ? 'whispered to you' : entry.addressed ? 'public, says your name' : 'public, to everyone') + ' from ' + entry.from + ': "' + entry.text + '"';
        this._glance(name, entry.from);   // T09: turn to whoever spoke/hit at once, while the model thinks
        let reflex;
        const reflex_sys = REFLEX_RULES.replace('NAME', name) + '\n' + cmds;
        const reflex_user = this._context(name, [(recentBlocks || mineIssueLine) ? [recentBlocks, mineIssueLine].filter(Boolean).join('\n') + '\n' : '', 'New message (' + heard + ')'].join('')
            + (ev_focus ? '\nTHIS TURN IS ONLY A REACTION TO THE GAME EVENT ABOVE (' + entry.text + '). Nobody spoke to you now: do NOT answer, accept, or redo any earlier player request from "Recent" (they are past/answered' + (b.delivered && b.delivered.seq === b.order_seq ? '; the last order was ALREADY delivered: ' + itemsLabel(b.delivered.items) + ' given to ' + b.delivered.player : '') + '). React in character to what just happened to you (being hit / dying / respawning): a short comment, complaint, joke, or nothing.' : '')
            + '\nReply in the language of exactly this text: "' + (is_event ? (this._last_player_text || 'hola') : entry.text) + '"');
        try {
            reflex = await this._callModel(this.reflex_model, reflex_sys, reflex_user, { timeout_ms: 6000, max_tokens: 160 });
        } catch (e) {
            this.log('reflex failed for', name, e?.message ?? e);
            this.metrics.push({ bot: name, text: entry.text, error: String(e?.message ?? e).slice(0, 160) });
            return;
        }
        if (!is_event) this._remember(name, entry.from + ' (' + (entry.channel === 'whisper' ? 'whisper' : 'public') + '): ' + entry.text.slice(0, 120));
        if (b.gen !== gen || b.turn_seq !== turn) return;           // an even newer message arrived while thinking
        const r = reflex.data ?? {};
        this._applyMemoryOps(name, r.memory_ops);   // (T34) durable memory updates from this same reply
        // (T25) decide what happens to the plan that was running when this message arrived
        if (defer) {
            const intent = normalizePlanIntent(r.plan_intent);
            const samePlan = running_plan && b.plan === running_plan;
            const pausedNow = this._livePaused(name);
            const wantsStop = bare(r.action?.name) === 'stop';
            const keepGoing = (intent === 'append' && samePlan)
                || (intent === 'continue' && samePlan && !wantsStop)
                || (intent === 'pause' && !samePlan && !pausedNow && !r.plan && !r.action)   // nothing to pause, nothing new
                || (intent === 'append' && !samePlan && !r.plan && !r.action);
            if (keepGoing) {
                this.log('plan intent (T25):', intent, name, 'keeps the running plan');
                if (intent === 'append') {
                    const na = normalizeAction(r.action, spec, names, this.bridge.states?.[name]?.inventory?.counts ?? {});
                    if (na && bare(na.name) !== 'stop') running_plan.queue.push({ action: na, say: '', max_seconds: 60 });
                    running_plan.append_request = { entry, r: { ...r } };
                }
                if (r.say) { try { const g = guardReplyAgainstFailures(String(r.say), this._recentResults(name, this.now() - 60000), null); if (g.repaired) r.say = g.text; } catch { /* ignore */ } }
                this._say(name, r.say);
                if (intent === 'append' && r.plan) this._appendPlanned(name, running_plan, entry, spec, names).catch(e => this.log('append plan error', name, e?.message ?? e));
                this.log('reflex', JSON.stringify({ bot: name, from: entry.from, text: entry.text.slice(0, 80), intent, say: r.say ?? '' }));
                return;
            }
            if (intent === 'resume' && pausedNow && !samePlan) {
                this._say(name, r.say);
                gen = ++b.gen;
                this.log('plan intent (T25): resume', name, JSON.stringify(pausedNow.goal));
                this._resumePaused(name, gen, spec, names).catch(e => this.log('resume error', name, e?.message ?? e));
                return;
            }
            if (intent === 'pause' && samePlan) {
                const q = running_plan.queue ?? [];
                const from = Math.max(0, (running_plan.cursor ?? 0));
                b.paused = { goal: running_plan.goal, order: running_plan.order, entry: running_plan.entry ?? entry, steps: q.slice(from).map(st => ({ ...st })), paused_at: this.now() };
                gen = ++b.gen;
                b.plan = null;
                this.log('plan intent (T25): pause', name, 'remaining', b.paused.steps.length);
                await this.bridge.runCommand(name, 'stop', {}, { timeout_ms: 8000 }).catch(() => {});
                this._say(name, r.say);
                return;
            }
            // replace / cancel / anything else: legacy behaviour (the new message supersedes the running plan)
            gen = ++b.gen;
            b.plan = null; b.prev_plan = prev_plan;
            if (intent === 'replace' || intent === 'cancel' || wantsStop) {
                this.log('plan intent (T25):', intent ?? 'stop', name, '-> stop current action');
                await this.bridge.runCommand(name, 'stop', {}, { timeout_ms: 8000 }).catch(() => {});
                if (b.turn_seq !== turn) return;
            }
            if (intent === 'cancel') { b.prev_plan = null; b.paused = null; r.plan = false; if (bare(r.action?.name) !== 'stop') r.action = null; }
            if (intent === 'replace' || intent === 'cancel') b.paused = null;
            if (b.turn_seq !== turn) return;
        } else if (pturn && normalizePlanIntent(r.plan_intent) === 'resume' && this._livePaused(name) && !r.plan) {
            this._say(name, r.say);
            this._resumePaused(name, gen, spec, names).catch(e => this.log('resume error', name, e?.message ?? e));
            return;
        }
        const inv = this.bridge.states?.[name]?.inventory?.counts ?? {};
        let action = normalizeAction(r.action, spec, names, inv);
        // (Phase 4, T45) warn when the reflex picks an action that cannot achieve the order (e.g. useOn to mine)
        if (action && !is_event) { try { const mm = checkToolMismatchGuard(entry.text, action); if (mm.mismatch) this.log('tool/intent mismatch (T45):', name, mm.hint); } catch { /* ignore */ } }
        // (T45) a right-click action never breaks a block: reroute it to a real digging action, or block it
        if (action && !is_event) {
            try {
                const rr = rerouteMiningAction({ orderText: entry.text, openMineOrder: b.open_mine?.text ?? null, action, recentPlaced: this.bridge.block_changes?.recent?.(name, Date.now(), 'placed') ?? [] });
                if (rr.rerouted) { this.log('mining rerouted (T45):', name, rr.from, '->', rr.action.name, JSON.stringify(rr.action.params), '(' + rr.why + ')'); action = rr.action; }
                else if (rr.blocked) {
                    this.log('mining action blocked (T45):', name, rr.reason);
                    action = null;
                    b.mine_issue = { reason: rr.reason, target: miningTargetType(null, b.open_mine?.text ?? entry.text), action: rr.from, t: this.now() };
                }
            } catch (e) { this.log('mining reroute error', e?.message ?? e); }
        }
        // (T44) a game event never restarts an order that was already delivered, and never resumes a finished momentary action
        let stale_blocked = false;
        if (is_event && !b.plan) {
            const deliveredNow = b.delivered && b.delivered.seq === b.order_seq;
            let redo = deliveredNow && action && (action.name === 'givePlayer'
                || (/^(collectBlocks|craftRecipe|smeltItem|goTo)$/.test(action.name) && (r.plan || action.name !== 'goTo')));
            // a finished momentary action (dance, wander...) is not resumed by an event unless the player spoke again after it ended
            const last = b.last_ephemeral;
            const resume = action && last && action.name === last.name && EPHEMERAL_ACTIONS.test(action.name) && last.t >= (b.last_chat_t ?? 0);
            if (!action && r.plan && deliveredNow) redo = true;
            if (redo || resume) {
                this.log('event reaction blocked (T44):', redo ? 'order already delivered' : 'would resume finished ' + last.name, name, action.name);
                action = null; r.plan = false; stale_blocked = true;
                if (resume && !redo) r.say = r.say;   // the model's reaction line stays; only the stale action is dropped
            }
        }
        // (MM-9) an event reply that just repeats an earlier line of the bot, or that came with a stale action the T44
        // guard dropped, is not a reaction to the event: ask the model again for a reaction to the event only.
        if (ev_focus) {
            const normSay = (x) => String(x ?? '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
            const repeatsOwn = !!normSay(r.say) && b.hist.some(h => h.line.startsWith('me (said): ') && this.now() - h.t <= this.memory_ttl.chat_ms && normSay(h.line.slice(11)) === normSay(r.say));
            if (stale_blocked || repeatsOwn) {
                this.log('event reply mismatched (MM-9):', stale_blocked ? 'stale action dropped' : 'repeats own earlier line', name, JSON.stringify(String(r.say ?? '').slice(0, 60)));
                try {
                    const fix = await this._callModel(this.reflex_model, reflex_sys, reflex_user
                        + '\nYour first reaction ("' + String(r.say ?? '').slice(0, 80) + '") wrongly answered/repeated an earlier request. Give a NEW short reaction to ONLY this game event: "' + entry.text + '". Do not repeat earlier lines, do not offer or promise items. "action" must be null or a pure reaction (moveAway/look/wander), "plan": false. Output ONLY the JSON.',
                        { timeout_ms: 5000, max_tokens: 120 });
                    const f = fix.data ?? {};
                    r.say = (normSay(f.say) && normSay(f.say) !== normSay(r.say)) ? f.say : '';
                    let fa = normalizeAction(f.action, spec, names, inv);
                    if (fa && (/^(collectBlocks|givePlayer|craftRecipe|smeltItem|goTo|attack)$/.test(fa.name) || (EPHEMERAL_ACTIONS.test(fa.name) && fa.name !== 'moveAway'))) fa = null;
                    if (stale_blocked || !action) action = fa;
                    r.plan = false;
                } catch (e) { this.log('event reply repair failed', name, e?.message ?? e); r.say = repeatsOwn ? '' : r.say; }
            }
            // (T40) never attack a Creative player as a reaction to being hit
            if (action?.name === 'attack' && (/in Creative mode/.test(entry.text) || (this.bridge.states?.[name]?.nearby?.creativePlayers ?? []).includes(action.params?.target?.player ?? entry.from))) action = null;
        }
        // (T42 follow-up) a pickup is not a delivery: never hand the picked item over unless an active delivery goal
        // exists, and never say a handover line ("toma", "aqui tienes", "here you go") without actually giving it.
        if (entry.pickup) {
            const deliveredNow = !!(b.delivered && b.delivered.seq === b.order_seq);
            const openItemOrder = !deliveredNow && !!b.last_chat_t && ITEM_TALK_RE.test(String(b.last_text ?? ''));
            const activeDelivery = !!b.plan || openItemOrder;
            if (action?.name === 'givePlayer' && !activeDelivery) {
                this.log('pickup givePlayer dropped (T42): no active delivery goal', name);
                action = null; r.plan = false;
            }
            if (r.plan && !activeDelivery) r.plan = false;
            const handoverSay = HANDOVER_SAY_RE.test(String(r.say ?? ''));
            if (handoverSay && action?.name !== 'givePlayer' && !r.plan && !b.plan) {
                this.log('pickup phantom handover line dropped (T42):', name, JSON.stringify(String(r.say ?? '').slice(0, 60)));
                try {
                    const fix = await this._callModel(this.reflex_model, reflex_sys, reflex_user
                        + '\nYour first reaction ("' + String(r.say ?? '').slice(0, 80) + '") pretended to hand the item over, but nobody asked for it and you are not giving anything. React ONLY to having picked this up from the ground: a short neutral comment, thanks, or nothing. Never say "toma"/"aqui tienes"/"here you go". "action" must be null, "plan": false. Output ONLY the JSON.',
                        { timeout_ms: 5000, max_tokens: 120 });
                    const f = fix.data ?? {};
                    r.say = (String(f.say ?? '').trim() && !HANDOVER_SAY_RE.test(String(f.say))) ? f.say : '';
                } catch (e) { this.log('pickup reply repair failed', name, e?.message ?? e); r.say = ''; }
                action = null; r.plan = false;
            }
        }
        if ((is_event || is_bot) && action) { gen = ++b.gen; b.plan = null; }
        const t_decided = Date.now();
        // (Phase 4, T45) never claim success in the reflex reply while the latest action failed
        // (T45) after a mining attempt that did not break the block, an excuse ("tarda", "es muy dura", "estoy en ello")
        // is replaced by the real reason; the reply before the action runs ("ahí voy") is left alone unless it is an excuse
        if (r.say && !is_event && b.mine_issue && this.now() - b.mine_issue.t < 120000 && isExcuseReply(r.say)) {
            const honest = honestMiningLine(b.mine_issue);
            this.log('mining excuse replaced (T45):', name, JSON.stringify(String(r.say).slice(0, 60)), '->', honest);
            r.say = honest;
        }
        if (r.say) { try { const g = guardReplyAgainstFailures(String(r.say), this._recentResults(name, this.now() - 60000), action); if (g.repaired) { this.log('phantom success reply repaired (T45):', name, JSON.stringify(String(r.say).slice(0, 60)), '->', g.text); r.say = g.text; } } catch { /* ignore */ } }
        this._say(name, r.say);
        const first = action ? this._fire(name, action) : null;
        // (T43) a plain "come" (no plan after it): tell the player once the bot really got there
        if (first && !r.plan && !is_event) this._arrivalAfter(name, gen, action, first, entry.from);
        const metric = { bot: name, from: entry.from, text: entry.text.slice(0, 80), model_ms: reflex.ms, decided_ms: t_decided - t_msg, tokens: reflex.tokens, say: r.say ?? '', action: action ? action.name + ' ' + JSON.stringify(action.params) : null, plan: !!r.plan, at: new Date(t_msg).toISOString() };
        this.metrics.push(metric); if (this.metrics.length > 50) this.metrics.shift();
        this.log('reflex', JSON.stringify(metric));
        if (!r.plan) { b.prev_plan = null; if (!action && (!b.action || b.action.done)) this._scheduleIdleWander(name); }
        if (r.plan) this._runPlan(name, gen, entry, action, first, spec, cmds, names, prev_plan).catch(e => this.log('plan error', name, e?.message ?? e));
    }

    _planLooksLikeDelivery() { return true; }   // events after a delivery: any planned item/goTo reaction re-runs it

    /** (T25) append: ask the planner for the steps of the added order and queue them after the running ones. */
    async _appendPlanned(name, target, entry, spec, names) {
        const b = this._bot(name);
        const cmds = compactCommands(spec);
        const remaining = (target.queue ?? []).slice(target.cursor ?? 0).map(st => bare(st?.action?.name || '?'));
        const extra = 'Order: ' + entry.from + ': "' + entry.text + '"\nThis message APPENDS to the task already running ("' + String(target.goal ?? '') + '", remaining steps: ' + (remaining.join(', ') || 'none') + '). '
            + 'Plan ONLY the steps for this added order; they will run AFTER the remaining steps of the running task. Do not repeat the running task.';
        let plan;
        try {
            plan = (await this._callModel(this.planner_model, PLANNER_RULES.replace('NAME', name) + '\n' + cmds, this._context(name, extra), { timeout_ms: 15000, max_tokens: 500 })).data;
        } catch (e) { this.log('append planner failed', name, e?.message ?? e); return; }
        if (!plan || !Array.isArray(plan.steps)) return;
        this._applyMemoryOps(name, plan.memory_ops);
        if (b.plan !== target) { this.log('append dropped (T25): the running task changed meanwhile', name); return; }
        const add = plan.steps.slice(0, 6).map(st => ({ ...st, appended: true }));
        target.queue.push(...add);
        target.remaining = target.queue.slice(target.cursor ?? 0).map(st => bare(st?.action?.name || '?'));
        target.appended_any = true;
        this.log('appended steps (T25):', name, JSON.stringify(add.map(st => st?.action?.name)));
    }

    /** (T25) resume a paused task: run its saved remaining steps in order, without a new model call. */
    async _resumePaused(name, gen, spec, names) {
        const b = this._bot(name);
        const p = this._livePaused(name);
        if (!p) return;
        b.paused = null;
        const steps = p.steps.map(st => ({ ...st }));
        b.plan = { goal: p.goal, order: p.order, steps: steps.length, at: 0, round: 0, remaining: steps.map(st => bare(st?.action?.name || '?')), queue: steps, cursor: 0, entry: p.entry };
        const progress = [];
        for (let i = 0; i < steps.length; i++) {
            if (b.gen !== gen) return;
            b.plan.cursor = i;
            b.plan.remaining = steps.slice(i).map(st => bare(st?.action?.name || '?'));
            const curInv = this.bridge.states?.[name]?.inventory?.counts ?? {};
            const action = normalizeAction(steps[i].action, spec, names, curInv);
            if (!action) { progress.push('skipped invalid ' + JSON.stringify(steps[i].action).slice(0, 60)); continue; }
            const cap = Math.min(Math.max(Number(steps[i].max_seconds) || 60, 3), 300) * 1000;
            const res = await this._fire(name, action, cap);
            if (b.gen !== gen) return;
            if (b.plan) b.plan.cursor = i + 1;
            progress.push(action.name + ' -> ' + (res?.error ? 'ERROR ' + res.error : 'done'));
            if (res?.error && !res.timed_out) break;
        }
        if (b.gen !== gen) return;
        this._remember(name, 'me: resumed and finished "' + p.goal + '"');
        b.plan = null;
        this._scheduleIdleWander(name);
    }

    async _runPlan(name, gen, entry, first_action, first_promise, spec, cmds, names, prev_plan = null) {
        const b = this._bot(name);
        const is_event = entry.channel === 'event';
        const order = entry.from + ' (' + (entry.channel === 'whisper' ? 'whisper' : 'public') + '): "' + entry.text + '"';
        let progress = [];
        const gave = [];          // (T44) successful handovers in this plan
        // (T17) inventory at the order: every later round sees the real item delta, not the model's belief
        const inv0 = { ...(this.bridge.states?.[name]?.inventory?.counts ?? {}) };
        const deltaNow = () => inventoryDelta(inv0, this.bridge.states?.[name]?.inventory?.counts ?? {});
        let verified = false;
        let first_arrival_checked = false;
        // (T25) placeholder so a message arriving while the planner thinks can still append/pause this task
        b.plan = { goal: String(entry.text ?? '').slice(0, 120), order: entry.text, steps: 0, at: 0, round: 0, remaining: [], queue: [], cursor: 0, entry, pending: true };
        const owner = b.plan;
        for (let round = 0; round < 4; round++) {
            if (b.gen !== gen) return;
            if (b.gen !== gen) return;
            const prevNote = (round === 0 && prev_plan) ? '\nPrevious interrupted goal: "' + prev_plan.goal + '" (from "' + String(prev_plan.order ?? '').slice(0, 100) + '", remaining: ' + ((prev_plan.remaining ?? []).join(', ') || 'none') + '). If the new message updates/modifies it, keep the remaining parts; if it is a new task, replace it.' : '';
            const extra = 'Order: ' + order + prevNote + '\nFirst action already started: ' + (first_action ? first_action.name + ' ' + JSON.stringify(first_action.params) : 'none')
                + (progress.length ? '\nProgress so far:\n- ' + progress.join('\n- ') + '\nInventory change since the order (measured): ' + deltaLine(deltaNow()) : '')
                + (verified ? '\nVERIFY: the steps above finished. If the order is fully done exactly as asked (counts!), return {"goal": ..., "steps": [], "continue": false}. Otherwise plan the fix.' : '');
            let plan;
            try {
                plan = (await this._callModel(this.planner_model, PLANNER_RULES.replace('NAME', name) + '\n' + cmds, this._context(name, extra), { timeout_ms: 15000, max_tokens: 700 })).data;
            } catch (e) { this.log('planner failed', name, e?.message ?? e); if (b.plan === owner && owner.pending) b.plan = null; return; }
            if (b.gen !== gen || !plan || !Array.isArray(plan.steps)) { if (b.plan === owner && owner.pending) b.plan = null; return; }
            this._applyMemoryOps(name, plan.memory_ops);   // (T34)
            const steps = plan.steps.slice(0, 6);
            // (T25) steps appended while the planner was thinking stay queued after the planned steps
            // ...and steps appended earlier that have not run yet survive a re-plan / verify round (T24 retention)
            const early = (b.plan === owner && Array.isArray(owner.queue)) ? owner.queue.splice(0)
                : (round > 0 && b.plan && Array.isArray(b.plan.queue)) ? b.plan.queue.slice(b.plan.cursor ?? 0).filter(st => st.appended) : [];
            steps.push(...early);
            b.prev_plan = null;
            b.plan = { goal: String(plan.goal ?? '').slice(0, 120), order: entry.text, steps: steps.length, at: 0, round, remaining: steps.map(s => bare(s?.action?.name || '?')), queue: steps, cursor: 0, entry };
            this.log('plan', name, 'round', round, JSON.stringify(plan).slice(0, 600));
            // the reflex's first action keeps running until it is done (or 25 s), then the plan takes over
            if (round === 0 && first_promise) await (first_action?.name === 'buildHouse' ? first_promise : Promise.race([first_promise, new Promise(r => setTimeout(r, 25000))]));
            // (T43) the reflex's first action was going to a player and it got there: announce arrival unless the plan hands items over next
            if (round === 0 && this.arrival_notice && this._playerOf(first_action) && !first_arrival_checked) {
                first_arrival_checked = true;
                const fr = await Promise.race([first_promise, Promise.resolve(null)]);
                const nx = steps[0] ? normalizeAction(steps[0].action, spec, names, this.bridge.states?.[name]?.inventory?.counts ?? {}) : null;
                if (fr && !fr.error && !fr.timed_out && b.gen === gen && nx?.name !== 'givePlayer') {
                    await this._arrived(name, this._playerOf(first_action), entry.from, gen, { may_give: !nx });
                    if (b.gen !== gen) return;
                }
            }
            // (T44) VERIFY round after a delivery that succeeded: a re-planned collect/give of the same items is a repeat, not a fix
            if (verified && gave.length && steps.length) {
                const gaveItems = new Set(gave.flatMap(g => Object.keys(g.items)));
                const repeat = steps.some(st => bare(st?.action?.name) === 'givePlayer' && Object.keys(st?.action?.params?.items ?? {}).some(k => gaveItems.has(k)));
                if (repeat) {
                    this.log('verify round repeat of a finished delivery dropped (T44)', name, JSON.stringify(steps).slice(0, 300));
                    steps.length = 0;
                }
            }
            let failed = false;
            let appended_round = false;
            for (let i = 0; i < steps.length; i++) {
                if (b.gen !== gen) return;
                b.plan.cursor = i;
                b.plan.at = i + 1;
                b.plan.remaining = steps.slice(i).map(s => bare(s?.action?.name || '?'));
                const step = steps[i];
                const curInv = this.bridge.states?.[name]?.inventory?.counts ?? {};
                if (bare(step?.action?.name) === 'craftRecipe') {
                    const vc = validateCraftAction(step.action.params ?? {}, curInv);
                    if (!vc.ok) { progress.push('step ' + (i + 1) + ' skipped: ' + vc.error); failed = true; break; }
                }
                let action = normalizeAction(step.action, spec, names, curInv);
                if (!action) { progress.push('step ' + (i + 1) + ' skipped: invalid command ' + JSON.stringify(step.action).slice(0, 80)); continue; }
                // (Phase 4, T45) warn on a step whose action cannot achieve the order (e.g. useOn to mine)
                try { const mm = checkToolMismatchGuard(String(plan.goal ?? '') + ' ' + String(entry.text ?? ''), action); if (mm.mismatch) this.log('plan step tool/intent mismatch (T45):', name, 'step', i + 1, mm.hint); } catch { /* ignore */ }
                let stepAction = action;
                try {
                    const rr = rerouteMiningAction({ orderText: String(plan.goal ?? '') + ' ' + String(entry.text ?? ''), openMineOrder: b.open_mine?.text ?? null, action, recentPlaced: this.bridge.block_changes?.recent?.(name, Date.now(), 'placed') ?? [] });
                    if (rr.rerouted) { this.log('plan step mining rerouted (T45):', name, 'step', i + 1, rr.from, '->', rr.action.name, JSON.stringify(rr.action.params)); stepAction = rr.action; }
                    else if (rr.blocked) { progress.push('step ' + (i + 1) + ' blocked: ' + rr.reason); this.log('plan step mining blocked (T45):', name, rr.reason); failed = true; break; }
                } catch { /* ignore */ }
                // (Phase 4, T46) inventory first: skip a collectBlocks step when the bot already carries enough
                if (action.name === 'collectBlocks') {
                    let sk = null;
                    // (T46 smart) never skip when the player pointed at a specific block or asked to break/mine it
                    const applies = inventoryFirstApplies(String(entry.text ?? '') + ' ' + String(b.plan?.order ?? ''));
                    if (!applies.applies) this.log('inventory-first not applied (T46):', name, applies.reason);
                    try { sk = applies.applies ? inventoryFirstSkip(action, this.bridge.states?.[name]?.inventory?.counts ?? {}) : null; } catch { sk = null; }
                    if (sk?.skip) {
                        progress.push('step ' + (i + 1) + ' skipped: collectBlocks ' + JSON.stringify(action.params) + ' not needed, ' + sk.reason);
                        this.log('collectBlocks skipped, inventory first (T46):', name, sk.reason);
                        continue;
                    }
                }
                // (T44) never hand over the same items to the same player twice within one plan
                if (action.name === 'givePlayer' && gave.some(g => g.player === action.params?.player_name && JSON.stringify(g.items) === JSON.stringify(action.params?.items ?? {}))) {
                    progress.push('step ' + (i + 1) + ' skipped: already gave ' + itemsLabel(action.params?.items) + ' to ' + action.params?.player_name + ' in this order');
                    this.log('duplicate givePlayer skipped (T44)', name);
                    continue;
                }
                const cap = Math.min(Math.max(Number(step.max_seconds) || 60, 3), 300) * 1000;
                const res = await this._fire(name, stepAction, cap);
                if (b.gen !== gen) return;
                if (stepAction !== action) action = stepAction;
                if (action.name === 'givePlayer' && !res.error && !res.timed_out) gave.push({ player: action.params?.player_name, items: { ...(action.params?.items ?? {}) } });
                if (!res.error && step.say && action?.name !== 'say') {
                    // (Phase 4, T45) a step line must not claim success if the latest recorded outcome failed
                    let line = step.say;
                    try { const g = guardReplyAgainstFailures(String(step.say), this._recentResults(name), action); if (g.repaired) { this.log('phantom success step line repaired (T45):', name, g.reason); line = g.text; } } catch { /* ignore */ }
                    this._say(name, line);
                }
                // (T43) a plan step that walked to a player, with no line of its own and no handover right after: announce arrival
                const reached = this._playerOf(action);
                if (reached && this.arrival_notice && !res.error && !res.timed_out && !step.say) {
                    const next = normalizeAction(steps[i + 1]?.action, spec, names, this.bridge.states?.[name]?.inventory?.counts ?? {});
                    if (next?.name !== 'givePlayer') await this._arrived(name, reached, entry.from, gen, { may_give: !next });
                    if (b.gen !== gen) return;
                }
                const out = res.timed_out ? 'ran ' + cap / 1000 + 's (moved on)' : res.error ? 'ERROR ' + res.error : String(res.result ?? 'done');
                progress.push(action.name + ' ' + JSON.stringify(action.params) + ' -> ' + out.replace(/\s+/g, ' ').slice(0, 160));
                if (b.plan) b.plan.cursor = i + 1;
                if (step.appended) appended_round = true;
                this._noteSideGoals(name);   // (T25) zero-token side-goal check at each step boundary
                if (res.error && !res.timed_out) { failed = true; break; }
            }
            // (T17, T38) one check round after item/placement work: the planner sees the measured delta before it may stop
            const item_work = [first_action?.name ?? '', ...progress].some(p => /^(collect|give|craft|smelt|discard|consume|put|take|equip|place)/i.test(p));
            if (!failed && !plan.continue && item_work && !verified) {
                verified = true;
                await new Promise(r => setTimeout(r, 1200)); // let the inventory state catch up
                continue;
            }
            // (T25) steps appended by the player after the plan was made still have to be checked by the planner
            if (!failed && !plan.continue) { this._remember(name, 'me: finished "' + b.plan.goal + '", inventory change: ' + deltaLine(deltaNow())); b.plan = null; b.prev_plan = null; this._scheduleIdleWander(name); return; }
        }
        b.plan = null; b.prev_plan = null;
    }
}

// (T10) What may go to game chat. recent: [{name, norm, t}] (mutated). Drops command echoes / Mindcraft junk,
// a bot repeating itself, two bots saying the same line, and floods.
const JUNK_RE = /^(the command has no name|exiting\.?|restarting\.?|command '.*' does not exist\.?|.* is not a command\.?|picking up item!?|.*\bcommand (failed|executed)\b.*)$/i;
export function chatGate(recent, name, msg, now = Date.now()) {
    const text = String(msg ?? '').trim();
    if (!text) return { ok: false, reason: 'empty' };
    if (/^[!\/]/.test(text)) return { ok: false, reason: 'command echo' };
    if (JUNK_RE.test(text)) return { ok: false, reason: 'junk' };
    const norm = text.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
    for (let i = recent.length - 1; i >= 0; i--) if (now - recent[i].t > 30000) recent.splice(i, 1);
    if (recent.some(r => r.name === name && r.norm === norm && now - r.t < 15000)) return { ok: false, reason: 'repeat' };
    if (recent.some(r => r.name !== name && r.norm === norm && now - r.t < 6000)) return { ok: false, reason: 'echo of another bot' };
    if (recent.filter(r => r.name === name && now - r.t < 6000).length >= 3) return { ok: false, reason: 'flood' };
    recent.push({ name, norm, t: now });
    return { ok: true };
}

// (T13) The brain's slice of a BotStore record: recent lines, last goal, personality, notes.
export function restoreBrainMemory(rec) {
    const m = rec?.meta?.brain ?? {};
    return {
        history: Array.isArray(m.history) ? m.history.filter(x => typeof x === 'string').slice(-20) : [],
        history_t: Array.isArray(m.history_t) ? m.history_t : [],
        facts: Array.isArray(m.facts) ? m.facts.filter(f => f && typeof f.text === 'string').slice(-10) : [],
        saved_at: typeof m.saved_at === 'string' ? m.saved_at : null,
        last_goal: typeof m.last_goal === 'string' ? m.last_goal : null,
        personality: rec?.personality ?? null,
        notes: (Array.isArray(rec?.memory) ? rec.memory : []).slice(-5).map(n => String(n?.text ?? n).slice(0, 120)),
    };
}

// (T17) Item count changes between two inventory snapshots ({item: count}), as data and as a line for the model.
export function inventoryDelta(before = {}, after = {}) {
    const out = {};
    for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
        const d = (Number(after?.[k]) || 0) - (Number(before?.[k]) || 0);
        if (d) out[k] = d;
    }
    return out;
}
export function deltaLine(delta) {
    const e = Object.entries(delta ?? {});
    return e.length ? e.map(([k, v]) => k + ' ' + (v > 0 ? '+' : '') + v).join(', ') : 'no change';
}

/** Build the brain from env: on when a key is reachable, unless MINDCRAFT_BRAIN=0. */
// (T19) Takes or renews the lease for pid unless another pid renewed it within stale_ms.
export function takeLease(file, pid, now = Date.now(), stale_ms = 10000) {
    let cur = null;
    try { cur = JSON.parse(readFileSync(file, 'utf8')); } catch { cur = null; }
    if (cur && cur.pid !== pid && now - Number(cur.at) < stale_ms) return { held: false, holder: cur.pid };
    try { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ pid, at: now })); } catch { return { held: true, holder: pid, unwritable: true }; }
    return { held: true, holder: pid };
}

export function brainFromEnv(bridge, repo_root, env = process.env, log) {
    const apiKey = loadApiKey(repo_root, env);
    return new Brain(bridge, {
        apiKey, log,
        leaseFile: env.MINDCRAFT_BRAIN_LEASE === '0' ? null : path.join(repo_root, 'mcp', 'data', 'brain-lease.json'),
        enabled: env.MINDCRAFT_BRAIN !== '0',
        endpoint: env.MINDCRAFT_BRAIN_ENDPOINT || DEFAULT_ENDPOINT,
        reflexModel: env.MINDCRAFT_BRAIN_MODEL || DEFAULT_REFLEX_MODEL,
        plannerModel: env.MINDCRAFT_PLANNER_MODEL || env.MINDCRAFT_BRAIN_MODEL || DEFAULT_PLANNER_MODEL,
    });
}
