import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
export const DEFAULT_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_REFLEX_MODEL = 'google/gemini-3.1-flash-lite';
export const DEFAULT_PLANNER_MODEL = 'google/gemini-3.1-flash-lite';
export const HIDDEN = new Set(['newAction', 'restart', 'clearChat', 'stfu', 'setMode', 'goal', 'endGoal', 'messageBot',
    'setTimer', 'glance', 'placeBlockAt', 'fillBlocks', 'showVillagerTrades', 'tradeWithVillager', 'modes', 'getCraftingPlan', 'describeBlocks', 'blockAt', 'scanBlocks']);
export function loadApiKey(repo_root: any, env: any = process.env) {
    if (env.MINDCRAFT_BRAIN_API_KEY)
        return env.MINDCRAFT_BRAIN_API_KEY;
    if (env.OPENROUTER_API_KEY)
        return env.OPENROUTER_API_KEY;
    try {
        const k = JSON.parse(readFileSync(path.join(repo_root, 'keys.json'), 'utf8')).OPENROUTER_API_KEY;
        return typeof k === 'string' && k.trim() ? k.trim() : null;
    }
    catch {
        return null;
    }
}
export const VIRTUAL_COMMANDS = [
    { name: '!buildHouse', description: 'Build a small wooden house block by block next to the player who asked.', params: [{ name: 'wood', type: 'string', optional: true }] },
];
export const BUILD_RULE = 'buildHouse(wood?) builds a small wooden house (door, crafting table, furnace) block by block. ONLY use buildHouse when the player explicitly asks YOU to build a house yourself — NEVER when they only ask for materials, tools, or help with their own house.';
export const bare = (name: any) => String(name ?? '').replace(/^!/, '');
export function clampToDomain(value: any, param: any = {}) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        return value;
    const isInt = param.type === 'int';
    let v = isInt ? Math.round(value) : value;
    const d = param.domain;
    if (Array.isArray(d) && d.length >= 2) {
        const ep = typeof d[2] === 'string' && d[2].length === 2 ? d[2] : '[)';
        const lo = d[0] === null || d[0] === undefined ? NaN : Number(d[0]);
        const hi = d[1] === null || d[1] === undefined ? NaN : Number(d[1]);
        if (Number.isFinite(lo)) {
            const minV = ep[0] === '(' ? (isInt ? lo + 1 : lo + 1e-6) : lo;
            if (v < minV)
                v = minV;
        }
        if (Number.isFinite(hi)) {
            const maxV = ep[1] === ')' ? (isInt ? hi - 1 : hi - 1e-6) : hi;
            if (v > maxV)
                v = maxV;
        }
    }
    return v;
}
function domainHint(p: any) {
    const d = p?.domain;
    if (!Array.isArray(d) || d.length < 2)
        return '';
    const ep = typeof d[2] === 'string' && d[2].length === 2 ? d[2] : '[)';
    const isInt = p.type === 'int';
    const lo = d[0] === null || d[0] === undefined ? NaN : Number(d[0]);
    const hi = d[1] === null || d[1] === undefined ? NaN : Number(d[1]);
    const minV = Number.isFinite(lo) ? (ep[0] === '(' ? (isInt ? lo + 1 : lo) : lo) : null;
    const maxV = Number.isFinite(hi) && hi < 1e9 ? (ep[1] === ')' ? (isInt ? hi - 1 : hi) : hi) : null;
    if (minV !== null && maxV !== null)
        return '[' + minV + '..' + maxV + ']';
    if (minV !== null && minV >= 0)
        return '[>=' + minV + ']';
    return '';
}
const GENERIC_CRAFT_NAMES = new Set(['planks', 'blanks', 'wood', 'log', 'logs', 'stone_brick', 'door', 'pickaxe', 'axe', 'shovel', 'sword']);
export function validateCraftAction(params: any = {}, inv: any = {}) {
    const out = { ...params };
    if (out.num !== undefined) {
        const n = Math.round(Number(out.num));
        if (!Number.isFinite(n) || n <= 0)
            return { ok: false, error: 'craftRecipe num must be >= 1 (got ' + out.num + ')' };
        out.num = Math.min(64, n);
    }
    if (typeof out.recipe_name === 'string') {
        let rn = out.recipe_name.trim().toLowerCase();
        if (rn === 'planks' || rn === 'blanks') {
            const logs = Object.entries(inv ?? {}).filter(([k, v]: any) => /_log$/.test(k) && v > 0).sort((a: any, b: any) => b[1] - a[1]);
            if (logs.length)
                rn = logs[0]![0].replace(/_log$/, '_planks');
        }
        if (!rn || GENERIC_CRAFT_NAMES.has(rn) || !/^[a-z0-9_]+$/.test(rn)) {
            return { ok: false, error: 'Invalid recipe_name ' + JSON.stringify(out.recipe_name) + ' — use an exact Minecraft item name (e.g. oak_planks, furnace)' };
        }
        out.recipe_name = rn;
    }
    return { ok: true, params: out };
}
export function compactCommands(spec: any) {
    return (spec ?? []).filter((c: any) => !HIDDEN.has(bare(c.name))).map((c: any) => {
        const ps = (c.params ?? []).map((p: any) => p.name + (p.optional ? '?' : '') + ':' + p.type + (p.accepts ? '[' + p.accepts.join('|') + ']' : '') + domainHint(p));
        return bare(c.name) + '(' + ps.join(', ') + ')';
    }).join('\n');
}
export function parseJsonReply(text: any) {
    const s = String(text ?? '');
    const start = s.indexOf('{');
    if (start < 0)
        return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
            if (esc)
                esc = false;
            else if (ch === '\\')
                esc = true;
            else if (ch === '"')
                inStr = false;
            continue;
        }
        if (ch === '"')
            inStr = true;
        else if (ch === '{')
            depth++;
        else if (ch === '}' && --depth === 0) {
            try {
                return JSON.parse(s.slice(start, i + 1));
            }
            catch {
                return null;
            }
        }
    }
    return null;
}
export function normalizeAction(action: any, spec: any, names: any = [], inv: any = {}) {
    if (!action || typeof action !== 'object' || !action.name)
        return null;
    const name = bare(action.name);
    const cmd = (spec ?? []).find((c: any) => bare(c.name) === name);
    if (!cmd || HIDDEN.has(name))
        return null;
    const params: Record<string, any> = {};
    const given = action.params && typeof action.params === 'object' ? action.params : {};
    for (const p of cmd.params ?? []) {
        let v = given[p.name];
        if (v === undefined || v === null)
            continue;
        if (p.type === 'Target' && typeof v === 'string') {
            const who = names.find((n: any) => n.toLowerCase() === v.toLowerCase());
            v = who ? { player: who } : (p.accepts?.includes('entity_type') ? { entity_type: v } : { block_type: v });
        }
        if (p.type === 'Target' && v && typeof v === 'object' && typeof v.entity_type === 'string' && p.accepts?.includes('player')) {
            const who = names.find((n: any) => n.toLowerCase() === v.entity_type.toLowerCase());
            if (who)
                v = { player: who };
        }
        if ((p.type === 'int' || p.type === 'float') && typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)))
            v = Number(v);
        if ((p.type === 'int' || p.type === 'float') && typeof v === 'number') {
            if (name === 'craftRecipe' && p.name === 'num' && v <= 0)
                return null;
            v = clampToDomain(v, p);
        }
        params[p.name] = v;
    }
    if (typeof params.closeness === 'number')
        params.closeness = Math.max(0, params.closeness);
    if (name === 'wander') {
        if (typeof params.radius === 'number')
            params.radius = Math.max(3, Math.min(32, Math.round(params.radius)));
        if (typeof params.seconds === 'number')
            params.seconds = Math.max(5, Math.min(600, Math.round(params.seconds)));
    }
    else if (name === 'dance' && typeof params.seconds === 'number') {
        params.seconds = Math.max(2, Math.min(120, Math.round(params.seconds)));
    }
    else if (name === 'collectBlocks' && typeof params.num === 'number') {
        params.num = Math.max(1, Math.min(256, Math.round(params.num)));
    }
    else if (name === 'craftRecipe') {
        const v = validateCraftAction(params, inv);
        if (!v.ok)
            return null;
        Object.assign(params, v.params);
    }
    return { name, params };
}
export const REFLEX_RULES = [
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
export const PLANNER_RULES = [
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
export const MEMORY_TTL = {
    chat_ms: 4 * 60 * 1000,
    event_ms: 2 * 60 * 1000,
    ephemeral_ms: 75 * 1000,
    action_ms: 3 * 60 * 1000,
    prev_plan_ms: 2 * 60 * 1000,
    facts_max: 10,
};
export const EPHEMERAL_ACTIONS = /^(dance|goTo|wander|lookAt|look|stop|moveAway|follow|glance|goToSurface|setMode)$/i;
export function ageLabel(ms: any) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 90 ? s + 's ago' : Math.round(s / 60) + 'm ago';
}
export const itemsLabel = (items: any) => Object.entries(items ?? {}).map(([k, v]: any) => v + ' ' + k).join(', ');
const JUNK_RE = /^(the command has no name|exiting\.?|restarting\.?|command '.*' does not exist\.?|.* is not a command\.?|picking up item!?|.*\bcommand (failed|executed)\b.*)$/i;
export function chatGate(recent: any, name: any, msg: any, now: any = Date.now()) {
    const text = String(msg ?? '').trim();
    if (!text)
        return { ok: false, reason: 'empty' };
    if (/^[!\/]/.test(text))
        return { ok: false, reason: 'command echo' };
    if (JUNK_RE.test(text))
        return { ok: false, reason: 'junk' };
    const norm = text.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
    for (let i = recent.length - 1; i >= 0; i--)
        if (now - recent[i].t > 30000)
            recent.splice(i, 1);
    if (recent.some((r: any) => r.name === name && r.norm === norm && now - r.t < 15000))
        return { ok: false, reason: 'repeat' };
    if (recent.some((r: any) => r.name !== name && r.norm === norm && now - r.t < 6000))
        return { ok: false, reason: 'echo of another bot' };
    if (recent.filter((r: any) => r.name === name && now - r.t < 6000).length >= 3)
        return { ok: false, reason: 'flood' };
    recent.push({ name, norm, t: now });
    return { ok: true };
}
export function restoreBrainMemory(rec: any) {
    const m = rec?.meta?.brain ?? {};
    return {
        history: Array.isArray(m.history) ? m.history.filter((x: any) => typeof x === 'string').slice(-20) : [],
        history_t: Array.isArray(m.history_t) ? m.history_t : [],
        facts: Array.isArray(m.facts) ? m.facts.filter((f: any) => f && typeof f.text === 'string').slice(-10) : [],
        saved_at: typeof m.saved_at === 'string' ? m.saved_at : null,
        last_goal: typeof m.last_goal === 'string' ? m.last_goal : null,
        personality: rec?.personality ?? null,
        notes: (Array.isArray(rec?.memory) ? rec.memory : []).slice(-5).map((n: any) => String(n?.text ?? n).slice(0, 120)),
    };
}
export function inventoryDelta(before: any = {}, after: any = {}) {
    const out: Record<string, number> = {};
    for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
        const d = (Number(after?.[k]) || 0) - (Number(before?.[k]) || 0);
        if (d)
            out[k] = d;
    }
    return out;
}
export function deltaLine(delta: any) {
    const e = Object.entries(delta ?? {});
    return e.length ? e.map(([k, v]: any) => k + ' ' + (v > 0 ? '+' : '') + v).join(', ') : 'no change';
}
export function takeLease(file: any, pid: any, now: any = Date.now(), stale_ms: any = 10000) {
    let cur = null;
    try {
        cur = JSON.parse(readFileSync(file, 'utf8'));
    }
    catch {
        cur = null;
    }
    if (cur && cur.pid !== pid && now - Number(cur.at) < stale_ms)
        return { held: false, holder: cur.pid };
    try {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ pid, at: now }));
    }
    catch {
        return { held: true, holder: pid, unwritable: true };
    }
    return { held: true, holder: pid };
}
