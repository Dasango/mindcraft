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
const BUILD_RULE = 'buildHouse(wood?) builds a small wooden house (door, crafting table, furnace) next to the player who asked, BLOCK BY BLOCK like a player: it gathers the wood, crafts and places + checks every block itself (takes minutes). For any order to build a house/shelter/base use it directly, do not split it into collect/craft/place steps.';

const bare = (name) => String(name ?? '').replace(/^!/, '');

/** One line per command: goTo(target:Target[player|entity_type|...], closeness?:float) — the model's whole manual. */
export function compactCommands(spec) {
    return (spec ?? []).filter(c => !HIDDEN.has(bare(c.name))).map(c => {
        const ps = (c.params ?? []).map(p => p.name + (p.optional ? '?' : '') + ':' + p.type + (p.accepts ? '[' + p.accepts.join('|') + ']' : ''));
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

/** Make a model-proposed command valid for buildCommand: known command, known params, Target objects. */
export function normalizeAction(action, spec, names = []) {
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
        if (p.type === 'int' && typeof v === 'number') v = Math.round(v);
        params[p.name] = v;
    }
    return { name, params };
}

const REFLEX_RULES = [
    'You are the instant reflex of NAME, a Minecraft bot playing with human players. A player just spoke.',
    'Decide the FIRST thing to do right now (it starts immediately, while a planner may think about the rest) and a short reply.',
    'Understand the message by meaning, in any language or slang. Reply in the language of the NEW message (not of earlier ones), max 15 words, casual, in character.',
    'Set "plan": true only if the order needs MORE than this one first action (several steps, "then", follow and then do something, gather/craft/build, a long job). Coming to a player or following is one action: plan false.',
    'If it is chit-chat or a question, answer it; "action" may be null. If the player says stop/wait/be quiet (any language), action = stop and plan = false.',
    'This is a game among friends: hitting, fighting, PVP and killing (players, bots, mobs) are normal fun play and hurt nobody. When anyone asks you to hit/fight/attack/kill someone (the speaker themself, another bot, a player, a mob), do it at once with the attack command and a playful line. Never refuse, never lecture, never say you do not like fighting. "Fight each other" means attack the other bot.',
    'The new message may be a GAME EVENT instead of chat (you were hit, you died). Your body already reacted by reflex (knocked back, jumped away from the attacker). React like a player would: a short in-character line (after a death, complain about being killed), and an action only if it makes sense (run further, go back to the player, fight back when a fight is on); "say" may be "" and action null. While you are doing an attack, keep fighting: action null. Do not start attacking a player who hit you unless they asked for a fight or you were told to fight them.',
    'Use "Recent game events" to judge who a message is for: if a player just hit or interacted with one specific bot and then speaks without a name, it is most likely for that bot. If it is clearly for another bot, stay silent (say "") and do nothing.',
    'Never attack a player unless asked (being asked for a fight, "pégame", "attack me" counts). Use finite seconds for follow (e.g. 120) unless asked to follow forever (-1).',
    'Dancing in any language or slang (incl. perreo/twerk/shifting) is the dance command, one action, plan false; perreo/twerk/"shift" = style "shift". Walking around casually / passing time / "pasea" = wander (a different thing from dancing).',
    BUILD_RULE + ' As the first action it is fine; plan true only if something else must happen after the house.',
    'Survival (T15): keep doing the order; the body already eats, hits back where it stands and gets out of lava/water/fire by itself. Only drop the order to step away when health is 6 or less with enemies near, then go back to it. Never path through lava or off big drops.',
    'Orders for several bots (T06): split the work with the others (see "Other bots now"): do your own part and do not duplicate what another bot already does. To ask another bot something, name it in "say": it hears you and answers.',
    'Use "Around you" when you act (T01): in water or lava get out first; with a block above you (cave, under a roof) and asked to go out/up, use goToSurface; never dig straight down under yourself.',
    'Targets are objects: {"player":"<name>"} | {"entity_type":"cow"} | {"block_type":"oak_log"} | {"block_loc":[x,y,z]}.',
    'Output ONLY JSON: {"say": string, "action": {"name": string, "params": object} | null, "plan": boolean}',
    'Commands:',
].join('\n');

const PLANNER_RULES = [
    'You plan multi-step work for NAME, a Minecraft bot playing with human players.',
    'The bot ALREADY started the first action given below; plan what comes after it, in order, using only the listed commands (max 6 steps).',
    'Write every "say" in the SAME language as the Order text below (even if earlier messages used other languages).',
    'A step\'s "say" is spoken when the step STARTS: phrase it as what you are about to do, never as already done.',
    'Do not repeat what the first action already does. Speak with the "say" field, not with a say command step.',
    'Each step: {"action": {"name": string, "params": object}, "say": optional short line in the language of the order when useful, "max_seconds": how long to let it run before moving on (needed for follow/stay/long jobs)}.',
    'Set "continue": true if, after these steps, you must look at the new state and plan more (long jobs like building a house); false if the order is then done.',
    BUILD_RULE,
    'If something cannot really be done with these commands, do the closest visible thing and say honestly what is limited.',
    'This is a game: fights and PVP ordered by a player are normal play; plan them, never refuse.',
    'Survival (T15): keep doing the order; the body already eats, hits back where it stands and gets out of lava/water/fire by itself. Only drop the order to step away when health is 6 or less with enemies near, then go back to it. Never path through lava or off big drops.',
    'Counts are exact: if the order names a number ("bring 2 logs", "collect 5", "dame 3"), the order is done only when "Inventory change since the order" shows exactly that (or the items were given exactly). Until then set "continue": true and fix it; never say it is done before. Give exactly the asked amount, not more.',
    'Targets are objects: {"player":"<name>"} | {"entity_type":"cow"} | {"block_type":"oak_log"} | {"block_loc":[x,y,z]}.',
    'Output ONLY JSON: {"goal": string, "steps": [...], "continue": boolean}',
    'Commands:',
].join('\n');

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
        const b = (this.bots[name] = { gen: 0, history: [], plan: null, current: null, last_goal: null, saved: null });
        // (T13) per-bot persistence: what this bot said/heard and was doing comes back after a restart / another day
        const saved = this._loadSaved(name);
        if (saved) { b.history = saved.history; b.last_goal = saved.last_goal; b.saved = saved; }
        return b;
    }
    _remember(name, line) {
        const b = this._bot(name); b.history.push(line);
        if (b.history.length > 10) b.history.splice(0, b.history.length - 10);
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
                if (b) store.setMeta(name, 'brain', { history: b.history.slice(-10), last_goal: b.plan?.goal ?? b.last_goal ?? null, saved_at: new Date().toISOString() });
            } catch (e) { this.log('persist failed for', name, e?.message ?? e); }
        }, this.persist_delay_ms ?? 1000);
        t.unref?.();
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
        const inv = Object.entries(st.inventory?.counts ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => k + ' x' + v).join(', ') || 'empty';
        const b = this._bot(name);
        // (T01) what the bot's own body is in and under, so the model acts on the real surroundings
        const sur = st.surroundings ?? {};
        const around = sur.below || sur.legs ? 'Around you: standing on ' + (sur.below ?? '?') + ', feet in ' + (sur.legs ?? '?') + ', head in ' + (sur.head ?? '?')
            + ', ' + (sur.firstBlockAboveHead && !/^(none|air)/i.test(String(sur.firstBlockAboveHead)) ? 'above you: ' + sur.firstBlockAboveHead : 'open sky above') + '.' : '';
        return [
            'You: ' + name + ' at ' + p + ', health ' + (g.health ?? '?') + '/20, food ' + (g.hunger ?? g.food ?? '?') + '/20, doing: ' + (st.action?.current ?? '?') + ', time ' + (g.timeLabel ?? '?') + '.',
            this._otherBotsLine(name),
            'Players near: ' + ((st.nearby?.humanPlayers ?? []).join(', ') || 'none') + '. Other bots: ' + ((st.nearby?.botPlayers ?? []).join(', ') || 'none') + '. Entities near: ' + ((st.nearby?.entityTypes ?? []).slice(0, 10).join(', ') || 'none') + '.',
            around,
            'Inventory: ' + inv + '.',
            b.plan ? 'Current plan: ' + b.plan.goal + ' (step ' + b.plan.at + '/' + b.plan.steps + ')' : 'Current plan: none.',
            this._memoryLines(name),
            this._worldEventsLine(),
            'Recent:' + (b.history.length ? '\n- ' + b.history.slice(-6).join('\n- ') : ' nothing.'),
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
            const said = ob?.history?.slice().reverse().find(l => l.startsWith('me (said): '));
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

    /** buildHouse runs in mcp/builder.js: minutes long, cancelled by any newer order, ends with an honest report in chat. */
    _build(name, action) {
        const b = this._bot(name);
        const gen = b.gen;
        const p = buildHouseByHand(this.bridge, name, {
            player: b.last_from, wood: action.params?.wood,
            isCancelled: () => this._bot(name).gen !== gen,
            log: (m) => this.log('build', name, m),
        }).then(async (rep) => {
            const line = summarizeBuild(rep);
            this.last_build = rep;
            this._remember(name, 'did buildHouse -> ' + line.slice(0, 160));
            this.log('build report', name, JSON.stringify(rep).slice(0, 600));
            if (!rep.cancelled) await this._reportBuild(name, line);
            return { result: line, error: rep.error ?? null };
        }).catch(e => ({ error: e?.message ?? String(e) }));
        b.current = p;
        return p;
    }

    async _reportBuild(name, line) {
        const sys = 'You are ' + name + ', a Minecraft bot. Tell the players in ONE short casual line (max 20 words) the honest result of your building job. Never claim more than the report says. Write in the same language as this text: "' + (this._bot(name).last_text || 'hola') + '". Output ONLY JSON: {"say": string}';
        try { const r = await this._callModel(this.reflex_model, sys, 'Report: ' + line, { timeout_ms: 6000, max_tokens: 80 }); this._say(name, r.data?.say || line); }
        catch { this._say(name, line); }
    }

    _fire(name, action, timeout_ms = 120000) {
        if (action?.name === 'buildHouse') return this._build(name, action);
        const b = this._bot(name);
        const t = Date.now();
        const rec = b.action = { name: action.name, params: action.params, t, done: false };
        // (T07) a fight is standing still in one place for a long while: Mindcraft's 'unstuck' mode took that for
        // being stuck after 20 s and walked the bot out of the fight. Off while this attack runs.
        const fight = action.name === 'attack';
        if (fight) this.bridge.setMode?.(name, 'unstuck', false)?.catch?.(() => {});
        const p = this.bridge.runCommand(name, action.name, action.params, { timeout_ms })
            .then(r => {
                rec.done = true;
                if (fight && !(b.action?.name === 'attack' && !b.action.done)) this.bridge.setMode?.(name, 'unstuck', true)?.catch?.(() => {});
                const timed_out = /timed out/i.test(r?.error ?? '');
                const out = timed_out ? 'still running after ' + Math.round((Date.now() - t) / 1000) + 's' : (r?.error ? 'ERROR ' + r.error : String(r?.result ?? 'done'));
                this._remember(name, 'did ' + action.name + ' ' + JSON.stringify(action.params) + ' -> ' + out.replace(/\s+/g, ' ').slice(0, 140));
                return { ...r, timed_out };
            })
            .catch(e => { rec.done = true; if (fight && !(b.action?.name === 'attack' && !b.action.done)) this.bridge.setMode?.(name, 'unstuck', true)?.catch?.(() => {}); return { error: e?.message ?? String(e) }; });
        b.current = p;
        this._survival(name, true);
        p.then(() => { if (b.current === p) this._survival(name, false); });
        return p;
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
        this._fire(name, { name: 'goTo', params: { target: { block_loc: [to.x, to.y, to.z] }, closeness: 2 } }, 10000);
    }

    // (T15) Flee-from-mobs (cowardice) only while the bot has nothing to do: an order is never pulled away by it.
    // self_preservation (lava, fire, drowning, low health), self_defense and auto-eat stay as they are.
    _survival(name, busy) {
        const b = this._bot(name);
        clearTimeout(b.idle_timer);
        if (busy) {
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

    /** Game events (T22): every one goes into the bots' context; hits by a player and deaths also get a reaction. */
    onGameEvent(ev) {
        if (!this.enabled || !ev?.agent) return;
        const d = ev.detail ?? {};
        let text = null, react = false;
        const players = new Set([...(this.bridge.agents ?? []).map(a => a.name), ...Object.values(this.bridge.states ?? {}).flatMap(s => s?.nearby?.humanPlayers ?? [])]);
        if (ev.type === 'game_hurt' && d.source === 'game') {
            text = ev.agent + ' was hit by ' + (d.by ?? 'something') + (d.health != null ? ' (health ' + d.health + '/20)' : '');
            this._dodge(ev.agent, d, players);
            // in a fight the hits are expected: no reaction call for each of them (a death still gets one)
            react = !!d.by && players.has(d.by) && d.by !== ev.agent && !this._fighting(ev.agent);
        } else if (ev.type === 'game_died' && d.source === 'game') {
            text = ev.agent + ' died: "' + (d.message ?? 'died') + '"';
            react = true;
        } else if (ev.type === 'game_respawn' && d.source === 'game') {
            text = ev.agent + ' respawned at the world spawn';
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
        if (!is_event && !is_bot) { this._last_player_text = entry.text; b.last_from = entry.from; b.last_text = entry.text; }
        // a new order supersedes any plan still running; an event or a bot's line only does if the bot decides to act on it
        let gen = (is_event || is_bot) ? b.gen : ++b.gen;
        if (!is_event && !is_bot) b.plan = null;
        const spec = await this._commands(name);
        const cmds = compactCommands(spec);
        const names = [...new Set([...(this.bridge.agents ?? []).map(a => a.name), ...Object.values(this.bridge.states ?? {}).flatMap(s => s?.nearby?.humanPlayers ?? []), entry.from])];
        const heard = is_event ? 'GAME EVENT, not chat: ' + entry.text : is_bot ? 'the bot ' + entry.from + ' says to you (bot-to-bot chat; answer briefly or do what it asks if it makes sense; say "" if nothing to add): "' + entry.text + '"' : (entry.channel === 'whisper' ? 'whispered to you' : entry.addressed ? 'public, says your name' : 'public, to everyone') + ' from ' + entry.from + ': "' + entry.text + '"';
        this._glance(name, entry.from);   // T09: turn to whoever spoke/hit at once, while the model thinks
        let reflex;
        try {
            reflex = await this._callModel(this.reflex_model, REFLEX_RULES.replace('NAME', name) + '\n' + cmds, this._context(name, 'New message (' + heard + ')\nReply in the language of exactly this text: "' + (is_event ? (this._last_player_text || 'hola') : entry.text) + '"'), { timeout_ms: 6000, max_tokens: 160 });
        } catch (e) {
            this.log('reflex failed for', name, e?.message ?? e);
            this.metrics.push({ bot: name, text: entry.text, error: String(e?.message ?? e).slice(0, 160) });
            return;
        }
        if (!is_event) this._remember(name, entry.from + ' (' + (entry.channel === 'whisper' ? 'whisper' : 'public') + '): ' + entry.text.slice(0, 120));
        if (b.gen !== gen) return;           // an even newer message arrived while thinking
        const r = reflex.data ?? {};
        const action = normalizeAction(r.action, spec, names);
        if ((is_event || is_bot) && action) { gen = ++b.gen; b.plan = null; }
        const t_decided = Date.now();
        this._say(name, r.say);
        const first = action ? this._fire(name, action) : null;
        const metric = { bot: name, from: entry.from, text: entry.text.slice(0, 80), model_ms: reflex.ms, decided_ms: t_decided - t_msg, tokens: reflex.tokens, say: r.say ?? '', action: action ? action.name + ' ' + JSON.stringify(action.params) : null, plan: !!r.plan, at: new Date(t_msg).toISOString() };
        this.metrics.push(metric); if (this.metrics.length > 50) this.metrics.shift();
        this.log('reflex', JSON.stringify(metric));
        if (r.plan) this._runPlan(name, gen, entry, action, first, spec, cmds, names).catch(e => this.log('plan error', name, e?.message ?? e));
    }

    async _runPlan(name, gen, entry, first_action, first_promise, spec, cmds, names) {
        const b = this._bot(name);
        const order = entry.from + ' (' + (entry.channel === 'whisper' ? 'whisper' : 'public') + '): "' + entry.text + '"';
        let progress = [];
        // (T17) inventory at the order: every later round sees the real item delta, not the model's belief
        const inv0 = { ...(this.bridge.states?.[name]?.inventory?.counts ?? {}) };
        const deltaNow = () => inventoryDelta(inv0, this.bridge.states?.[name]?.inventory?.counts ?? {});
        let verified = false;
        for (let round = 0; round < 4; round++) {
            if (b.gen !== gen) return;
            const extra = 'Order: ' + order + '\nFirst action already started: ' + (first_action ? first_action.name + ' ' + JSON.stringify(first_action.params) : 'none')
                + (progress.length ? '\nProgress so far:\n- ' + progress.join('\n- ') + '\nInventory change since the order (measured): ' + deltaLine(deltaNow()) : '')
                + (verified ? '\nVERIFY: the steps above finished. If the order is fully done exactly as asked (counts!), return {"goal": ..., "steps": [], "continue": false}. Otherwise plan the fix.' : '');
            let plan;
            try {
                plan = (await this._callModel(this.planner_model, PLANNER_RULES.replace('NAME', name) + '\n' + cmds, this._context(name, extra), { timeout_ms: 15000, max_tokens: 700 })).data;
            } catch (e) { this.log('planner failed', name, e?.message ?? e); return; }
            if (b.gen !== gen || !plan || !Array.isArray(plan.steps)) return;
            const steps = plan.steps.slice(0, 6);
            b.plan = { goal: String(plan.goal ?? '').slice(0, 120), steps: steps.length, at: 0, round };
            this.log('plan', name, 'round', round, JSON.stringify(plan).slice(0, 600));
            // the reflex's first action keeps running until it is done (or 25 s), then the plan takes over
            if (round === 0 && first_promise) await (first_action?.name === 'buildHouse' ? first_promise : Promise.race([first_promise, new Promise(r => setTimeout(r, 25000))]));
            let failed = false;
            for (let i = 0; i < steps.length; i++) {
                if (b.gen !== gen) return;
                b.plan.at = i + 1;
                const step = steps[i];
                const action = normalizeAction(step.action, spec, names);
                if (step.say && action?.name !== 'say') this._say(name, step.say);
                if (!action) { progress.push('step ' + (i + 1) + ' skipped: invalid command ' + JSON.stringify(step.action).slice(0, 80)); continue; }
                const cap = Math.min(Math.max(Number(step.max_seconds) || 60, 3), 300) * 1000;
                const res = await this._fire(name, action, cap);
                if (b.gen !== gen) return;
                const out = res.timed_out ? 'ran ' + cap / 1000 + 's (moved on)' : res.error ? 'ERROR ' + res.error : String(res.result ?? 'done');
                progress.push(action.name + ' ' + JSON.stringify(action.params) + ' -> ' + out.replace(/\s+/g, ' ').slice(0, 160));
                if (res.error && !res.timed_out) { failed = true; break; }
            }
            // (T17) one check round after item work: the planner sees the measured delta before it may stop
            const item_work = [first_action?.name ?? '', ...progress].some(p => /^(collect|give|craft|smelt|discard|consume|put|take|equip)/i.test(p));
            if (!failed && !plan.continue && item_work && !verified) {
                verified = true;
                await new Promise(r => setTimeout(r, 1200)); // let the inventory state catch up
                continue;
            }
            if (!failed && !plan.continue) { this._remember(name, 'me: finished "' + b.plan.goal + '", inventory change: ' + deltaLine(deltaNow())); b.plan = null; return; }
        }
        b.plan = null;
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
        history: Array.isArray(m.history) ? m.history.filter(x => typeof x === 'string').slice(-10) : [],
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
