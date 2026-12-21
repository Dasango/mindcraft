import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fleeTarget, parseDeathMessage } from '../live/index.js';
import { buildHouse as buildHouseByHand, summarize as summarizeBuild } from '../builder/house.js';
import { inventoryFirstSkip } from './planner.js';
import { MemoryManager } from '../memory/index.js';
import { normalizeMemoryOps, legacyFactsToOps, deedKey, compactMemoryLines, normalizePlanIntent, noticedValuables } from './thinking.js';
import { miningFailureCode, miningSucceeded } from '../world/events.js';
import { bestWeaponInInventory, combatPrep, droppedGearLine, shouldKeepFighting, CRITICAL_HEALTH } from '../combat/helpers.js';
import { DEFAULT_ENDPOINT, DEFAULT_REFLEX_MODEL, DEFAULT_PLANNER_MODEL, HIDDEN, VIRTUAL_COMMANDS, BUILD_RULE, bare, EPHEMERAL_ACTIONS, itemsLabel, REFLEX_RULES, PLANNER_RULES, loadApiKey, clampToDomain, validateCraftAction, compactCommands, parseJsonReply, normalizeAction, MEMORY_TTL, ageLabel, chatGate, restoreBrainMemory, inventoryDelta, deltaLine, takeLease, } from './helpers.js';
export class Brain {
    _event_last: any;
    _last_player_text: any;
    _lease_held: any;
    _lease_timer: any;
    _no_reasoning_flag: any;
    _onChat: any;
    _onEvent: any;
    _pickup_buf: any;
    _spec: any;
    api_key: any;
    arrival_notice: any;
    bots: any;
    bridge: any;
    cost: any;
    enabled: any;
    endpoint: any;
    fetch: any;
    idle_wander_enabled: any;
    idle_wander_ms: any;
    last_build: any;
    lease_file: any;
    lease_stale_ms: any;
    _persist_timers: any;
    persist_delay_ms: any;
    _said: any;
    idle_flee_ms: any;
    log: any;
    memory_dir: any;
    memory_ttl: any;
    metrics: any;
    now: any;
    pickup_chat_window_ms: any;
    pickup_debounce_ms: any;
    planner_model: any;
    reflex_model: any;
    self_pickup_cooldown_ms: any;
    survival_idle: any;
    world_events: any;
    constructor(bridge: any, options: any = {}) {
        this.bridge = bridge;
        this.api_key = options.apiKey ?? null;
        this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
        this.reflex_model = options.reflexModel ?? DEFAULT_REFLEX_MODEL;
        this.planner_model = options.plannerModel ?? DEFAULT_PLANNER_MODEL;
        this.enabled = !!options.enabled && !!this.api_key;
        this.log = options.log ?? ((...a: any) => console.error('[brain]', ...a));
        this.fetch = options.fetch ?? globalThis.fetch;
        this.bots = {};
        this.metrics = [];
        this.cost = { calls: 0, usd: 0, prompt_tokens: 0, completion_tokens: 0 };
        this._spec = null;
        this._no_reasoning_flag = new Set();
        this.lease_file = options.leaseFile ?? null;
        this._onChat = (entry: any) => { if (this.enabled && this.holdsLease())
            this.onPlayerChat(entry).catch((e: any) => this.log('chat error', e?.message ?? e)); };
        bridge.chat_listeners.push(this._onChat);
        this.world_events = [];
        this._event_last = {};
        this._last_player_text = '';
        this._onEvent = (ev: any) => { try {
            if (this.holdsLease())
                this.onGameEvent(ev);
        }
        catch (e: any) {
            this.log('event error', e?.message ?? e);
        } };
        this.pickup_debounce_ms = options.pickupDebounceMs ?? 1800;
        this.self_pickup_cooldown_ms = options.selfPickupCooldownMs ?? 5000;
        this._pickup_buf = {};
        this.pickup_chat_window_ms = options.pickupChatWindowMs ?? 30000;
        this.arrival_notice = options.arrivalNotice !== false;
        this.idle_wander_ms = options.idleWanderMs ?? 10000;
        this.idle_wander_enabled = options.idleWander !== false;
        this.now = options.now ?? (() => Date.now());
        this.memory_ttl = { ...MEMORY_TTL, ...(options.memoryTtl ?? {}) };
        this.memory_dir = options.memoryDir ?? null;
        bridge.event_listeners?.push(this._onEvent);
    }
    holdsLease(now: any = Date.now()) {
        if (!this.lease_file)
            return true;
        const r = takeLease(this.lease_file, process.pid, now, this.lease_stale_ms ?? 10000);
        if (r.held !== this._lease_held) {
            this._lease_held = r.held;
            this.log(r.held ? 'brain lease taken: this instance answers chat' : 'brain lease held by pid ' + r.holder + ': this instance only observes');
        }
        if (r.held && !this._lease_timer) {
            this._lease_timer = setInterval(() => { try {
                takeLease(this.lease_file, process.pid, Date.now(), this.lease_stale_ms ?? 10000);
            }
            catch { } }, 3000);
            this._lease_timer.unref?.();
        }
        return r.held;
    }
    status() {
        return {
            lease: this.lease_file ? { file: this.lease_file, held_by_me: !!this._lease_held } : null,
            enabled: this.enabled, has_api_key: !!this.api_key, endpoint: this.endpoint,
            reflex_model: this.reflex_model, planner_model: this.planner_model, cost: this.cost,
            bots: Object.fromEntries(Object.entries(this.bots).map(([n, b]: any) => [n, { plan: b.plan, recent: b.history.slice(-6) }])),
            recent_reflexes: this.metrics.slice(-15),
        };
    }
    configure({ on, reflex_model, planner_model }: any = {}) {
        if (reflex_model)
            this.reflex_model = reflex_model;
        if (planner_model)
            this.planner_model = planner_model;
        if (on !== undefined)
            this.enabled = !!on && !!this.api_key;
        return this.status();
    }
    _bot(name: any) {
        if (this.bots[name])
            return this.bots[name];
        const b: any = (this.bots[name] = { gen: 0, history: [], hist: [], facts: [], plan: null, prev_plan: null, current: null, last_goal: null, saved: null,
            order_seq: 0, delivered: null, event_cut_t: 0 });
        const saved = this._loadSaved(name);
        if (saved) {
            b.saved = saved;
            b.last_goal = saved.last_goal;
            b.facts = saved.facts;
            const old_t = saved.saved_at ? Date.parse(saved.saved_at) || 0 : 0;
            b.hist = saved.history.map((line: any, i: any) => ({ t: saved.history_t[i] ?? old_t, line }));
            b.history = b.hist.map((h: any) => h.line);
        }
        b.mem = this._makeMemory(name, b);
        return b;
    }
    _makeMemory(name: any, b: any) {
        let filePath;
        try {
            const dir = this.memory_dir ?? this.bridge.store?.dir ?? null;
            if (dir)
                filePath = path.join(dir, String(name).replace(/[^A-Za-z0-9_.-]/g, '_') + '.memory.json');
        }
        catch {
            filePath = undefined;
        }
        const fresh = !filePath || !existsSync(filePath);
        let mem;
        try {
            mem = new MemoryManager({ bot: name, now: this.now, semantic: { ...(filePath ? { filePath } : {}), maxCompletedDeeds: 15, maxPerCategory: 30 } });
        }
        catch (e: any) {
            this.log('memory init failed', name, e?.message ?? e);
            mem = new MemoryManager({ bot: name, now: this.now });
        }
        if (fresh) {
            try {
                for (const op of legacyFactsToOps(b.saved?.facts ?? b.facts ?? []))
                    mem.applyMemoryOperation({ op: 'write', category: op.category, key: op.key, text: op.text, importance: 'core' });
                for (const note of b.saved?.notes ?? [])
                    mem.applyMemoryOperation({ op: 'write', category: 'player', key: 'note:' + String(note).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 40), text: String(note).slice(0, 200) });
                if (b.saved?.personality)
                    mem.applyMemoryOperation({ op: 'write', category: 'rule', key: 'rule:personality', text: 'Personality: ' + String(b.saved.personality).slice(0, 180), importance: 'core' });
                if (filePath && mem.semantic.size() > 0)
                    mem.semantic.save();
            }
            catch (e: any) {
                this.log('memory migration failed', name, e?.message ?? e);
            }
        }
        return mem;
    }
    _applyMemoryOps(name: any, raw: any) {
        if (raw == null)
            return 0;
        const b = this._bot(name);
        const { ops, rejected } = normalizeMemoryOps(raw);
        if (rejected.length)
            this.log('memory_ops rejected (T34):', name, rejected.join(' | ').slice(0, 200));
        let n = 0;
        for (const op of ops) {
            const r = b.mem.applyMemoryOperation(op);
            if (r.ok)
                n++;
            else
                this.log('memory op failed (T34):', name, r.error);
        }
        if (n)
            this.log('memory_ops applied (T34):', name, n);
        return n;
    }
    _autoMemory(name: any, category: any, key: any, text: any, importance: any = 'core') {
        try {
            this._bot(name).mem.applyMemoryOperation({ op: 'write', category, key, text: String(text).slice(0, 200), importance });
        }
        catch (e: any) {
            this.log('auto memory failed', name, e?.message ?? e);
        }
    }
    _semanticMemoryLines(name: any, query: any = '') {
        try {
            const b = this._bot(name);
            const all = b.mem.semantic.all(this.now());
            if (!all.length)
                return '';
            const legacy = new Set((b.facts ?? []).map((f: any) => String(f.text).trim().toLowerCase()));
            const retrieved = b.mem.semantic.retrieveTopK(String(query ?? ''), { k: 6, now: this.now() })
                .filter((f: any) => !(f.category === 'completed_deed' && legacy.has(String(f.text).trim().toLowerCase())));
            const { pinned, relevant } = compactMemoryLines(all, retrieved, { maxPinned: 3, k: 3 });
            const out = [];
            if (pinned.length)
                out.push('Pinned memory: ' + pinned.join(' | '));
            if (relevant.length)
                out.push('Relevant memories: ' + relevant.join(' | '));
            return out.join('\n');
        }
        catch {
            return '';
        }
    }
    _noteSideGoals(name: any) {
        const b = this._bot(name);
        const busy = !!b.plan || !!(b.action && !b.action.done && !b.action.idle_wander);
        const found = noticedValuables(this.bridge.states?.[name]?.nearby?.notableBlocks ?? []);
        if (busy && found.length) {
            b.noticed ??= {};
            for (const f of found) {
                if (!b.noticed[f]) {
                    try {
                        b.mem.working.addEvent('noticed nearby: ' + f);
                    }
                    catch { }
                }
                b.noticed[f] = this.now();
            }
        }
        const fresh = Object.entries(b.noticed ?? {}).filter(([, t]: any) => this.now() - t <= 3 * 60 * 1000).map(([k]: any) => k);
        b.noticed = Object.fromEntries(fresh.map((k: any) => [k, b.noticed[k]]));
        return fresh.length ? 'Noticed nearby: ' + fresh.join(', ') + ' (you can remember it as a future goal; do not drop the current task for it).' : '';
    }
    _remember(name: any, line: any) {
        const b = this._bot(name);
        b.history.push(line);
        b.hist.push({ t: this.now(), line });
        if (b.history.length > 30)
            b.history.splice(0, b.history.length - 30);
        if (b.hist.length > 30)
            b.hist.splice(0, b.hist.length - 30);
        this._persist(name);
    }
    _loadSaved(name: any) {
        try {
            const rec = this.bridge.store?.get?.(name);
            return rec ? restoreBrainMemory(rec) : null;
        }
        catch {
            return null;
        }
    }
    _persist(name: any) {
        const store = this.bridge.store;
        if (!store?.setMeta)
            return;
        this._persist_timers ??= {};
        clearTimeout(this._persist_timers[name]);
        const t = this._persist_timers[name] = setTimeout(() => {
            try {
                const b = this.bots[name];
                if (b)
                    store.setMeta(name, 'brain', { history: b.history.slice(-20), history_t: b.hist.slice(-20).map((h: any) => h.t), facts: b.facts.slice(-this.memory_ttl.facts_max), last_goal: b.plan?.goal ?? b.last_goal ?? null, saved_at: new Date().toISOString() });
            }
            catch (e: any) {
                this.log('persist failed for', name, e?.message ?? e);
            }
        }, this.persist_delay_ms ?? 1000);
        t.unref?.();
    }
    _noteFact(name: any, text: any) {
        const b = this._bot(name);
        b.facts.push({ t: this.now(), text: String(text).slice(0, 140) });
        if (b.facts.length > this.memory_ttl.facts_max)
            b.facts.splice(0, b.facts.length - this.memory_ttl.facts_max);
        this._persist(name);
        this._autoMemory(name, 'completed_deed', deedKey(text), text);
    }
    _factsLine(name: any) {
        const b = this._bot(name);
        if (!b.facts.length)
            return '';
        const now = this.now();
        return 'Past completed facts (already done, do NOT repeat unless asked again): ' + b.facts.map((f: any) => f.text + ' (' + ageLabel(now - f.t) + ')').join(' | ');
    }
    _recentLines(name: any) {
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
            }
            else if (/^EVENT: /.test(line))
                ttl = T.event_ms;
            else if (/^me: finished /.test(line))
                ttl = T.action_ms;
            else
                ttl = T.chat_ms;
            if (age > ttl)
                continue;
            let tag = '';
            if (PLAYER_CHAT.test(line)) {
                for (let j = i + 1; j < b.hist.length; j++) {
                    const nx = b.hist[j].line;
                    if (nx.startsWith('me (said): ')) {
                        tag = ' [you answered this; it is NOT a new request now]';
                        break;
                    }
                    if (PLAYER_CHAT.test(nx))
                        break;
                }
            }
            if (/^did goTo \{"target":\{"block_loc"/.test(line) || /^did (wander|moveAway) /.test(line)) {
                noise.push(line + ' (' + ageLabel(age) + ')');
                continue;
            }
            out.push(line + ' (' + ageLabel(age) + ')' + tag);
        }
        const keep = out.slice(-10);
        if (noise.length)
            keep.push('(movement on your own: ' + noise.slice(-2).join('; ') + ')');
        return keep;
    }
    _ownWordsLine(name: any) {
        const b = this._bot(name);
        const now = this.now();
        const said = b.hist.filter((h: any) => h.line.startsWith('me (said): ') && now - h.t <= this.memory_ttl.chat_ms).slice(-3);
        if (!said.length)
            return '';
        return 'What YOU yourself said in chat recently (newest last): ' + said.map((h: any) => '"' + h.line.slice(11) + '" (' + ageLabel(now - h.t) + ')').join(', ') + '. If asked about what you said, use this.';
    }
    _livePrevPlan(name: any) {
        const b = this._bot(name);
        const p = b.prev_plan;
        if (!p)
            return null;
        if (this.now() - (p.interrupted_at ?? 0) > this.memory_ttl.prev_plan_ms) {
            b.prev_plan = null;
            return null;
        }
        const rem = p.remaining ?? [];
        if (!b.plan && rem.length && rem.every((a: any) => EPHEMERAL_ACTIONS.test(a))) {
            return null;
        }
        return p;
    }
    _livePaused(name: any) {
        const b = this._bot(name);
        const p = b.paused;
        if (!p)
            return null;
        if (this.now() - p.paused_at > this.memory_ttl.prev_plan_ms) {
            b.paused = null;
            return null;
        }
        return p;
    }
    _pausedLine(name: any) {
        const p = this._livePaused(name);
        if (!p)
            return '';
        return 'Paused task: "' + p.goal + '" (remaining steps: ' + (p.steps.map((st: any) => bare(st?.action?.name || '?')).join(', ') || 'none') + '). If asked to continue/sigue, use "plan_intent": "resume".';
    }
    _memoryLines(name: any) {
        const s = this._bot(name).saved;
        if (!s)
            return '';
        const out = [];
        if (s.personality)
            out.push('Your personality: ' + String(s.personality).slice(0, 200));
        if (s.notes.length)
            out.push('Things you remember: ' + s.notes.join(' | '));
        if (s.last_goal && !this._bot(name).plan)
            out.push('Last session you were working on: ' + s.last_goal + ' (only resume if a player asks).');
        return out.join('\n');
    }
    async _commands(agent: any) {
        if (!this._spec) {
            const spec = await this.bridge.getCommands(agent);
            if (Array.isArray(spec) && spec.length)
                this._spec = spec;
            else
                return spec ?? [];
        }
        return [...this._spec, ...VIRTUAL_COMMANDS];
    }
    _context(name: any, extra: any = '') {
        const st = this.bridge.states?.[name] ?? {};
        const g = st.gameplay ?? {};
        const p = g.position ? [g.position.x, g.position.y, g.position.z].map((v: any) => Math.round(v)).join(',') : '?';
        const inv = Object.entries(st.inventory?.counts ?? {}).sort((a: any, b: any) => b[1] - a[1]).slice(0, 20).map(([k, v]: any) => k + ' x' + v).join(', ') || 'empty';
        const b = this._bot(name);
        const creativeSet = new Set(st.nearby?.creativePlayers ?? []);
        const nearHumans = (st.nearby?.humanPlayers ?? []).map((pl: any) => creativeSet.has(pl) ? pl + ' (creative)' : pl);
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
            (st.nearby?.droppedItems?.length ? 'Nearby dropped items: ' + st.nearby.droppedItems.slice(0, 6).map((it: any) => it.name + ' x' + it.count + (it.pos ? ' at [' + it.pos.join(',') + ']' : '')).join(', ') + '.' : ''),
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
    _otherBotsLine(name: any) {
        const others = (this.bridge.agents ?? []).filter((a: any) => a.in_game && a.name !== name).map((a: any) => a.name);
        if (!others.length)
            return '';
        return 'Other bots now: ' + others.map((o: any) => {
            const st = this.bridge.states?.[o] ?? {};
            const ob = this.bots[o];
            const said = ob?.hist?.slice().reverse().find((h: any) => h.line.startsWith('me (said): ') && this.now() - h.t <= this.memory_ttl.chat_ms)?.line;
            return o + ' doing ' + (st.action?.current ?? '?') + (ob?.plan ? ' (plan: ' + ob.plan.goal + ')' : '') + (said ? ', last said "' + said.slice(11, 90) + '"' : '');
        }).join('; ') + '.';
    }
    _botHear(from: any, msg: any) {
        const depth = this._bot(from).bot_depth ?? 0;
        if (depth >= 2)
            return;
        const others = (this.bridge.agents ?? []).filter((a: any) => a.in_game && a.name !== from).map((a: any) => a.name);
        for (const o of others) {
            if (!new RegExp('(^|[^\\p{L}\\d_])' + o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^\\p{L}\\d_])', 'iu').test(msg))
                continue;
            const key = 'bothear|' + from + '|' + o, now = Date.now();
            if (now - (this._event_last[key] ?? 0) < 4000)
                continue;
            this._event_last[key] = now;
            this.log('bot-to-bot', from, '->', o, JSON.stringify(msg.slice(0, 80)));
            setTimeout(() => this.handle(o, { kind: 'player_chat', from, text: msg, channel: 'bot', addressed: true, routed_to: [o], depth: depth + 1 })
                .catch((e: any) => this.log('bot-to-bot failed', e?.message ?? e)), 300);
        }
    }
    async _callModel(model: any, system: any, user: any, { timeout_ms = 8000, max_tokens = 200 }: any = {}) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeout_ms);
        const t0 = Date.now();
        try {
            const body: any = { model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens, temperature: 0.3, response_format: { type: 'json_object' } };
            if (!this._no_reasoning_flag.has(model))
                body.reasoning = { enabled: false };
            let res = await this.fetch(this.endpoint, { method: 'POST', signal: ctrl.signal, headers: { Authorization: 'Bearer ' + this.api_key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            let json = await res.json();
            if (!res.ok && /reasoning/i.test(JSON.stringify(json)) && body.reasoning) {
                this._no_reasoning_flag.add(model);
                delete body.reasoning;
                res = await this.fetch(this.endpoint, { method: 'POST', signal: ctrl.signal, headers: { Authorization: 'Bearer ' + this.api_key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
                json = await res.json();
            }
            if (!res.ok)
                throw new Error('model ' + model + ' HTTP ' + res.status + ': ' + JSON.stringify(json?.error ?? json).slice(0, 200));
            const u = json.usage ?? {};
            this.cost.calls++;
            this.cost.usd += Number(u.cost ?? 0);
            this.cost.prompt_tokens += u.prompt_tokens ?? 0;
            this.cost.completion_tokens += u.completion_tokens ?? 0;
            return { data: parseJsonReply(json.choices?.[0]?.message?.content), ms: Date.now() - t0, tokens: (u.prompt_tokens ?? 0) + '+' + (u.completion_tokens ?? 0) };
        }
        finally {
            clearTimeout(timer);
        }
    }
    _say(name: any, text: any) {
        const msg = String(text ?? '').trim();
        if (!msg)
            return null;
        const gate = chatGate(this._said ??= [], name, msg, Date.now());
        if (!gate.ok) {
            this.log('say dropped for', name, gate.reason, JSON.stringify(msg.slice(0, 60)));
            return null;
        }
        this._remember(name, 'me (said): ' + msg.slice(0, 120));
        const sent = this.bridge.runCommand(name, 'say', { message: msg.slice(0, 250) }, { timeout_ms: 5000 }).catch(() => { });
        this._botHear(name, msg);
        return sent;
    }
    _glance(name: any, who: any) {
        if (!who || who === name || who === 'game')
            return null;
        const st = this.bridge.states?.[name];
        const near = [...(st?.nearby?.humanPlayers ?? []), ...(st?.nearby?.botPlayers ?? [])];
        if (st && !near.includes(who))
            return null;
        return this.bridge.runCommand(name, 'glance', { player_name: who }, { timeout_ms: 3000 }).catch(() => { });
    }
    _clearPickupBuf(name: any) {
        const buf = this._pickup_buf[name];
        if (buf) {
            clearTimeout(buf.timer);
            delete this._pickup_buf[name];
        }
    }
    _build(name: any, action: any) {
        const b = this._bot(name);
        const gen = b.gen;
        const rec = b.action = { name: 'buildHouse', params: action.params ?? {}, t: Date.now(), done: false, idle_wander: false };
        b.building = true;
        b.self_item_until = Date.now() + this.self_pickup_cooldown_ms;
        this._clearPickupBuf(name);
        const p = buildHouseByHand(this.bridge, name, {
            player: b.last_from, wood: action.params?.wood,
            isCancelled: () => this._bot(name).gen !== gen,
            log: (m: any) => this.log('build', name, m),
        }).then(async (rep: any) => {
            const line = summarizeBuild(rep);
            this.last_build = rep;
            this._remember(name, 'did buildHouse -> ' + line.slice(0, 160));
            this.log('build report', name, JSON.stringify(rep).slice(0, 600));
            if (!rep.cancelled) {
                this._noteFact(name, 'built: ' + line.slice(0, 100));
                const pos = this.bridge.states?.[name]?.gameplay?.position;
                if (pos && !rep.error)
                    this._autoMemory(name, 'place', 'place:house', 'house built near [' + [pos.x, pos.y, pos.z].map((v: any) => Math.round(v)).join(',') + ']', 'minor');
                await this._reportBuild(name, line);
            }
            return { result: line, error: rep.error ?? null };
        }).catch((e: any) => ({ error: e?.message ?? String(e) })).finally(() => {
            rec.done = true;
            if (b.action === rec)
                b.building = false;
            b.self_item_until = Date.now() + this.self_pickup_cooldown_ms;
        });
        b.current = p;
        return p;
    }
    async _reportBuild(name: any, line: any) {
        const sys = 'You are ' + name + ', a Minecraft bot. Tell the players in ONE short casual line (max 20 words) the honest result of your building job. Never claim more than the report says. Write in the same language as this text: "' + (this._bot(name).last_text || 'hola') + '". Output ONLY JSON: {"say": string}';
        try {
            const r = await this._callModel(this.reflex_model, sys, 'Report: ' + line, { timeout_ms: 6000, max_tokens: 80 });
            this._say(name, r.data?.say || line);
        }
        catch {
            this._say(name, line);
        }
    }
    _fire(name: any, action: any, timeout_ms: any = 120000, { idle_wander = false, reflex_dodge = false }: any = {}) {
        if (action?.name === 'buildHouse')
            return this._build(name, action);
        const b = this._bot(name);
        if (action.name === 'stop') {
            b.plan = null;
            b.prev_plan = null;
            b.building = false;
        }
        const t = Date.now();
        const produces = /^(collectBlocks|craftRecipe|smeltItem|takeFromChest|buildHouse|mine|harvest|gather)$/i.test(action.name);
        if (produces) {
            b.self_item_until = t + this.self_pickup_cooldown_ms;
            this._clearPickupBuf(name);
        }
        const rec = b.action = { name: action.name, params: action.params, t, done: false, idle_wander };
        const fight = action.name === 'attack';
        if (fight)
            this.bridge.setMode?.(name, 'unstuck', false)?.catch?.(() => { });
        if (fight) {
            b.ordered_fight = true;
            this._combatCourage(name);
        }
        let prep = Promise.resolve();
        if (fight) {
            try {
                const st = this.bridge.states?.[name] ?? {};
                const cp = combatPrep(st.inventory?.counts ?? {}, st.nearby?.droppedItems ?? [], st.gameplay?.position ?? null, 8);
                if (cp.kind === 'equip') {
                    this.log('equip best weapon (T07a):', name, cp.item);
                    prep = Promise.resolve(this.bridge.runCommand(name, 'equip', { item_name: cp.item }, { timeout_ms: 5000 })).catch(() => { });
                }
                else if (cp.kind === 'pickup' && Array.isArray(cp.pos)) {
                    this.log('pick up dropped weapon before fight (T07a):', name, cp.item, cp.pos.join(','));
                    prep = Promise.resolve(this.bridge.runCommand(name, 'goTo', { target: { block_loc: cp.pos }, closeness: 0 }, { timeout_ms: 15000 })).catch(() => { });
                }
            }
            catch (e: any) {
                this.log('combat prep failed', e?.message ?? e);
            }
        }
        const p = fight ? prep.then(() => this.bridge.runCommand(name, action.name, action.params, { timeout_ms })) : this.bridge.runCommand(name, action.name, action.params, { timeout_ms })
            .then((r: any) => {
            rec.done = true;
            if (produces)
                b.self_item_until = Date.now() + this.self_pickup_cooldown_ms;
            if (fight && !(b.action?.name === 'attack' && !b.action.done)) {
                this.bridge.setMode?.(name, 'unstuck', true)?.catch?.(() => { });
                b.ordered_fight = false;
            }
            const timed_out = /timed out/i.test(r?.error ?? '');
            const out = timed_out ? 'still running after ' + Math.round((Date.now() - t) / 1000) + 's' : (r?.error ? 'ERROR ' + r.error : String(r?.result ?? 'done'));
            if (!idle_wander)
                this._remember(name, 'did ' + action.name + ' ' + JSON.stringify(action.params) + ' -> ' + out.replace(/\s+/g, ' ').slice(0, 140));
            if (!idle_wander && !reflex_dodge && EPHEMERAL_ACTIONS.test(action.name))
                b.last_ephemeral = { name: action.name, t: this.now() };
            if (action.name === 'givePlayer' && !r?.error && !timed_out && !/could not|don't have|do not have|no .* to give|failed/i.test(String(r?.result ?? ''))) {
                const who = action.params?.player_name ?? '?';
                this._noteFact(name, 'gave ' + (itemsLabel(action.params?.items) || 'items') + ' to ' + who);
                b.delivered = { seq: b.order_seq, player: who, items: { ...(action.params?.items ?? {}) }, t: this.now() };
                this.log('delivered', name, JSON.stringify(b.delivered));
            }
            this._noteActionResult(name, action, r, timed_out);
            return { ...r, timed_out };
        })
            .catch((e: any) => { rec.done = true; this._noteActionResult(name, action, { error: e?.message ?? String(e) }, false); if (!idle_wander && !reflex_dodge && EPHEMERAL_ACTIONS.test(action.name))
            b.last_ephemeral = { name: action.name, t: this.now() }; if (produces)
            b.self_item_until = Date.now() + this.self_pickup_cooldown_ms; if (fight && !(b.action?.name === 'attack' && !b.action.done)) {
            this.bridge.setMode?.(name, 'unstuck', true)?.catch?.(() => { });
            b.ordered_fight = false;
        } return { error: e?.message ?? String(e) }; });
        b.current = p;
        this._survival(name, true);
        p.then(() => { if (b.current === p)
            this._survival(name, false); });
        return p;
    }
    _noteActionResult(name: any, action: any, r: any, timed_out: any) {
        try {
            const b = this._bot(name);
            const resText = String(r?.result ?? '');
            const softFail = /could not|couldn't|don't have|do not have|no .* (found|to give)|not found|failed|cannot|unable/i.test(resText);
            let result;
            if (r?.error && !timed_out)
                result = { ok: false, error: String(r.error).slice(0, 200), reason: /timed? ?out/i.test(String(r.error)) ? 'timeout' : 'error', retryable: true };
            else if (softFail && action?.name !== 'say')
                result = { ok: false, error: resText.replace(/\s+/g, ' ').slice(0, 200), reason: 'no_effect', retryable: true };
            else
                result = { ok: true, error: null, reason: null, retryable: false };
            const mineText = (r?.error ? String(r.error) + ' ' : '') + resText;
            const mineFail = timed_out ? null : miningFailureCode(action?.name, mineText);
            const isAirBreak = action?.name !== 'placeBlockAt' || action?.params?.type === 'air';
            if (mineFail && isAirBreak) {
                result = { ok: false, error: mineFail.raw, reason: mineFail.code, retryable: mineFail.code !== 'missing_tool' };
                this.log('mining failed:', name, action?.name, mineFail.code);
            }
            if (action?.name === 'attack' && !r?.error && /successfully killed/i.test(resText)) {
                const victim = action.params?.target?.player;
                if (victim)
                    this._playerDied(name, { player: victim, killer: name, message: victim + ' was killed by ' + name, source: 'attack_result' });
            }
            (b.recent_results ??= []).push({ action: action?.name ?? '', result, t: this.now() });
            if (b.recent_results.length > 5)
                b.recent_results.splice(0, b.recent_results.length - 5);
            if (!result.ok && !timed_out)
                this.log('action failed (T45)', name, action?.name, JSON.stringify(result.error));
        }
        catch { }
    }
    _recentResults(name: any, since: any = 0) {
        return (this._bot(name).recent_results ?? []).filter((x: any) => x.t >= since).map((x: any) => x.result);
    }
    _combatCourage(name: any) {
        const b = this._bot(name);
        if (!b.ordered_fight)
            return;
        const hp = this.bridge.states?.[name]?.gameplay?.health;
        const keep = shouldKeepFighting(hp);
        if (keep) {
            if (b.coward)
                b.coward = false;
            this.bridge.setMode?.(name, 'cowardice', false)?.catch?.(() => { });
        }
        else {
            this.log('critical health in ordered fight (T07c):', name, hp, '<=', CRITICAL_HEALTH);
            this.bridge.setMode?.(name, 'cowardice', true)?.catch?.(() => { });
        }
    }
    _combatGearLine(name: any) {
        const b = this._bot(name);
        const st = this.bridge.states?.[name] ?? {};
        const threat = this._fighting(name) || b.ordered_fight || !!b.plan && /attack|kill|fight|mat|pele/i.test(String(b.plan.goal ?? ''))
            || (b.last_hurt_t && this.now() - b.last_hurt_t < 20000);
        if (!threat)
            return '';
        try {
            return droppedGearLine(st.inventory?.counts ?? {}, st.nearby?.droppedItems ?? [], st.gameplay?.position ?? null, 8);
        }
        catch {
            return '';
        }
    }
    _fighting(name: any) {
        const a = this._bot(name).action;
        return (a?.name === 'attack' && !a.done) || /attack/i.test(String(this.bridge.states?.[name]?.action?.current ?? ''));
    }
    _dodge(name: any, d: any, players: any) {
        if (!d.by || d.by === name || !players.has(d.by) || !d.at || !d.from)
            return;
        if (this._fighting(name))
            return;
        const now = Date.now();
        if (now - (this._event_last['dodge|' + name] ?? 0) < 1500)
            return;
        this._event_last['dodge|' + name] = now;
        const to = fleeTarget(d.at, d.from, 5);
        this.log('dodge', name, 'from', d.by, '->', [to.x, to.y, to.z].join(','));
        this._fire(name, { name: 'goTo', params: { target: { block_loc: [to.x, to.y, to.z] }, closeness: 2 } }, 10000, { reflex_dodge: true });
    }
    _survival(name: any, busy: any) {
        const b = this._bot(name);
        clearTimeout(b.idle_timer);
        if (busy) {
            this._cancelIdleWander(name);
            if (b.coward) {
                b.coward = false;
                this.bridge.setMode?.(name, 'cowardice', false)?.catch?.(() => { });
            }
            return;
        }
        b.idle_timer = setTimeout(() => {
            if (b.coward || this.survival_idle === false)
                return;
            if (b.plan) {
                this._survival(name, false);
                return;
            }
            b.coward = true;
            this.bridge.setMode?.(name, 'cowardice', true)?.catch?.(() => { });
        }, this.idle_flee_ms ?? 15000);
        b.idle_timer.unref?.();
        this._scheduleIdleWander(name);
    }
    _cancelIdleWander(name: any) {
        const b = this._bot(name);
        clearTimeout(b.idle_wander_timer);
        b.idle_wander_timer = null;
    }
    _scheduleIdleWander(name: any) {
        if (!this.idle_wander_enabled || !this.enabled)
            return;
        const b = this._bot(name);
        clearTimeout(b.idle_wander_timer);
        b.idle_wander_timer = setTimeout(() => {
            b.idle_wander_timer = null;
            if (!this.enabled || !this.idle_wander_enabled)
                return;
            if (b.plan || this._fighting(name))
                return;
            if (b.action && !b.action.done)
                return;
            const agents = this.bridge.agents ?? [];
            if (agents.length && !agents.some((a: any) => a.name === name && a.in_game))
                return;
            this.log('idle wander', name);
            this._fire(name, { name: 'wander', params: { seconds: 35, radius: 9 } }, 45000, { idle_wander: true });
        }, this.idle_wander_ms);
        b.idle_wander_timer.unref?.();
    }
    async onPlayerChat(entry: any) {
        if (entry.kind !== 'player_chat' || !entry.from)
            return;
        const in_game = (this.bridge.agents ?? []).filter((a: any) => a.in_game).map((a: any) => a.name);
        const targets = (entry.routed_to ?? [entry.agent]).filter((n: any) => in_game.includes(n));
        await Promise.all(targets.map((name: any) => this.handle(name, entry)));
    }
    _worldEventsLine() {
        const now = Date.now();
        this.world_events = this.world_events.filter((e: any) => now - e.t < 45000);
        if (!this.world_events.length)
            return '';
        return 'Recent game events: ' + this.world_events.slice(-8).map((e: any) => e.text + ' (' + Math.round((now - e.t) / 1000) + 's ago)').join('; ') + '.';
    }
    _isItemProducingAction(name: any) {
        const b = this._bot(name);
        if (b.building)
            return true;
        if (b.self_item_until && Date.now() < b.self_item_until)
            return true;
        const a = b.action;
        return !!(a && !a.done && /^(collectBlocks|craftRecipe|smeltItem|takeFromChest|buildHouse|mine|harvest|gather)$/i.test(a.name));
    }
    _bufferPickup(name: any, items: any) {
        if (!this.enabled || !name || !items || typeof items !== 'object')
            return;
        if (this._isItemProducingAction(name))
            return;
        const buf = (this._pickup_buf[name] ??= { items: {}, timer: null });
        for (const [k, v] of Object.entries(items)) {
            const n = Number(v) || 0;
            if (n > 0)
                buf.items[k] = (buf.items[k] ?? 0) + n;
        }
        clearTimeout(buf.timer);
        buf.timer = setTimeout(() => {
            const gained = buf.items;
            delete this._pickup_buf[name];
            const entries = Object.entries(gained).filter(([, v]: any) => v > 0);
            if (!entries.length || !this.enabled)
                return;
            if (this._isItemProducingAction(name) || this._fighting(name))
                return;
            const summary = entries.map(([k, v]: any) => v + ' ' + k).join(', ');
            const text = name + ' picked up: ' + summary;
            const now = Date.now();
            this.world_events.push({ t: now, agent: name, text });
            this._remember(name, 'EVENT: ' + text);
            this.log('event', text);
            const key = 'pickup|' + name;
            if (now - (this._event_last[key] ?? 0) < 2500)
                return;
            this._event_last[key] = now;
            const agents = this.bridge.agents ?? [];
            if (agents.length && !agents.some((a: any) => a.name === name && a.in_game))
                return;
            const why = this._pickupMatters(name, now);
            if (!why) {
                this.log('pickup recorded silently (T42)', text);
                return;
            }
            this.log('pickup matters (T42):', why);
            const from = this._bot(name).last_from ?? 'game';
            this.handle(name, { kind: 'player_chat', from, text: text + ' (picked up from the ground, not necessarily a gift or a request to give it back. Nobody asked you to hand it over: do NOT give it back and NEVER say "here you go" / "toma" / "aqui tienes" unless you are actually running givePlayer for an item the player asked you to bring)', channel: 'event', routed_to: [name], event: true, pickup: true })
                .catch((e: any) => this.log('pickup reaction failed', e?.message ?? e));
        }, this.pickup_debounce_ms);
        buf.timer.unref?.();
    }
    _pickupMatters(name: any, now: any = Date.now()) {
        const b = this._bot(name);
        if (b.plan)
            return 'active plan';
        const a = b.action;
        if (a && !a.done && !a.idle_wander)
            return 'busy with ' + a.name;
        if (b.last_chat_t && now - b.last_chat_t <= this.pickup_chat_window_ms) {
            if (b.delivered && b.delivered.seq === b.order_seq)
                return null;
            return 'recent player chat ' + Math.round((now - b.last_chat_t) / 1000) + 's ago';
        }
        return null;
    }
    _playerOf(action: any) {
        return action?.name === 'goTo' && typeof action.params?.target?.player === 'string' ? action.params.target.player : null;
    }
    _arrivalAfter(name: any, gen: any, action: any, promise: any, from: any) {
        const player = this._playerOf(action);
        if (!player || !this.arrival_notice)
            return;
        const b = this._bot(name);
        const rec = b.action;
        promise.then((res: any) => {
            if (b.gen !== gen || b.action !== rec || b.plan)
                return;
            if (!res || res.error || res.timed_out)
                return;
            return this._arrived(name, player, from, gen);
        }).catch((e: any) => this.log('arrival notice failed', e?.message ?? e));
    }
    async _arrived(name: any, player: any, from: any, gen: any, { may_give = true }: any = {}) {
        const b = this._bot(name);
        this._glance(name, player);
        const order = (b.last_text ? (b.last_from ?? from) + ': "' + b.last_text + '"' : '(none)') + (b.delivered && b.delivered.seq === b.order_seq ? ' (ALREADY delivered: ' + itemsLabel(b.delivered.items) + ' given to ' + b.delivered.player + ')' : '');
        const sys = 'You are ' + name + ', a Minecraft bot. You just reached the player ' + player + ' after going to them. '
            + 'Let them know you arrived / get their attention in ONE short casual line (max 12 words), in the same language as the last order. Never claim you gave items before handing them over. '
            + 'If the last order asked you to bring/give/deliver items to them and your Inventory has them, set "give" to those items with exact item names and counts; otherwise "give": null. '
            + 'Output ONLY JSON: {"say": string, "give": {"item_name": count} | null}';
        let d: any = {};
        try {
            d = (await this._callModel(this.reflex_model, sys, this._context(name, 'Last order: ' + order), { timeout_ms: 6000, max_tokens: 100 })).data ?? {};
        }
        catch (e: any) {
            this.log('arrival model failed', name, e?.message ?? e);
            return null;
        }
        if (b.gen !== gen)
            return null;
        let give = may_give && d.give && typeof d.give === 'object' && !Array.isArray(d.give) ? d.give : null;
        if (give && b.delivered && b.delivered.seq === b.order_seq) {
            this.log('arrival give skipped (T44): order already delivered', name);
            give = null;
        }
        this.log('arrival', name, 'at', player, JSON.stringify({ say: d.say ?? '', give }));
        if (!give) {
            this._say(name, d.say);
            return null;
        }
        const spec = await this._commands(name);
        const names = [...new Set([...(this.bridge.agents ?? []).map((a: any) => a.name), ...Object.values(this.bridge.states ?? {}).flatMap((s: any) => s?.nearby?.humanPlayers ?? []), player])];
        const act = normalizeAction({ name: 'givePlayer', params: { player_name: player, items: give } }, spec, names, this.bridge.states?.[name]?.inventory?.counts ?? {});
        if (!act) {
            this._say(name, d.say);
            return null;
        }
        const res = await this._fire(name, act, 30000);
        if (b.gen !== gen)
            return res;
        if (!res?.error)
            this._say(name, d.say);
        else
            this.log('arrival give failed', name, res.error);
        return res;
    }
    _playerDied(name: any, d: any) {
        const victim = d?.player;
        if (!victim || victim === name)
            return;
        const b = this._bot(name);
        const key = 'pdeath|' + name + '|' + victim, now = Date.now();
        const duplicate = now - (this._event_last[key] ?? -1e12) < 8000;
        if (!duplicate)
            this._event_last[key] = now;
        const byMe = d.killer === name;
        const text = victim + ' died' + (d.killer ? ' (' + (byMe ? 'killed by you, ' + name : 'killed by ' + d.killer) + ')' : '') + ': "' + String(d.message ?? '').slice(0, 120) + '"';
        this.world_events.push({ t: now, agent: name, text });
        this._remember(name, 'EVENT: ' + text);
        this.log('event', name, text);
        if (!byMe)
            return;
        if (!duplicate)
            this._noteFact(name, 'killed ' + victim);
        b.last_kill = { player: victim, t: this.now() };
        const a = b.action;
        const chasing = a && !a.done && (a.name === 'attack' || a.name === 'follow') && (!a.params?.target?.player || a.params.target.player === victim);
        if (chasing) {
            this.log('kill: stopping', a.name, 'on', victim, name);
            this.bridge.runCommand(name, 'stop', {}, { timeout_ms: 8000 }).catch(() => { });
        }
        if (b.plan && /attack|kill|fight|mat/i.test(String(b.plan.goal ?? '')))
            b.plan = null;
        if (duplicate)
            return;
        const in_game = (this.bridge.agents ?? []).filter((x: any) => x.in_game).map((x: any) => x.name);
        if (!in_game.includes(name))
            return;
        setTimeout(() => this.handle(name, { kind: 'player_chat', from: victim, text: 'GAME EVENT: you just killed ' + victim + ' ("' + String(d.message ?? '') + '"). The fight with ' + victim + ' is over: do not keep attacking or chasing them.', channel: 'event', routed_to: [name], event: true, kill: true })
            .catch((e: any) => this.log('kill reaction failed', e?.message ?? e)), 300);
    }
    onGameEvent(ev: any) {
        if (!this.enabled || !ev?.agent)
            return;
        const d = ev.detail ?? {};
        let text = null, react = false;
        const players = new Set([...(this.bridge.agents ?? []).map((a: any) => a.name), ...Object.values(this.bridge.states ?? {}).flatMap((s: any) => s?.nearby?.humanPlayers ?? [])]);
        if (ev.type === 'game_hurt' && d.source === 'game') {
            const isCreative = !!(d.creative || (this.bridge.states?.[ev.agent]?.nearby?.creativePlayers ?? []).includes(d.by));
            this._bot(ev.agent).last_hurt_t = this.now();
            if (d.health != null && this.bridge.states?.[ev.agent]?.gameplay) { }
            this._combatCourage(ev.agent);
            text = ev.agent + ' was hit by ' + (d.by ?? 'something') + (isCreative ? ' (in Creative mode - cannot take damage)' : '') + (d.health != null ? ' (health ' + d.health + '/20)' : '');
            this._dodge(ev.agent, d, players);
            react = !!d.by && players.has(d.by) && d.by !== ev.agent && !this._fighting(ev.agent);
        }
        else if (ev.type === 'game_died' && d.source === 'game') {
            text = ev.agent + ' died: "' + (d.message ?? 'died') + '"';
            react = true;
            this._noteFact(ev.agent, 'died: ' + String(d.message ?? 'died').slice(0, 80));
        }
        else if (ev.type === 'game_respawn' && d.source === 'game') {
            text = ev.agent + ' respawned at the world spawn';
        }
        else if (ev.type === 'game_player_died' && d.source === 'game') {
            const parsed = d.player ? d : { ...(parseDeathMessage(d.message) ?? {}), ...d };
            this._playerDied(ev.agent, parsed);
            return;
        }
        else if (ev.type === 'bot_pickup') {
            this._bufferPickup(ev.agent, d.items);
            return;
        }
        else if (ev.type === 'bot_disconnected') {
            text = ev.agent + ' left the game';
        }
        if (!text)
            return;
        const now = Date.now();
        const key = ev.type + '|' + ev.agent + '|' + (d.by ?? '');
        if (ev.type === 'game_hurt' && now - (this._event_last['line|' + key] ?? 0) < 3000)
            return;
        this._event_last['line|' + key] = now;
        this.world_events.push({ t: now, agent: ev.agent, text });
        this._remember(ev.agent, 'EVENT: ' + text);
        this.log('event', text);
        if (ev.type === 'game_died')
            this._event_last['died|' + ev.agent] = now;
        if (!react || now - (this._event_last['react|' + key] ?? 0) < 6000)
            return;
        this._event_last['react|' + key] = now;
        const delay = ev.type === 'game_hurt' ? 600 : 0;
        setTimeout(() => {
            if (ev.type === 'game_hurt' && Date.now() - (this._event_last['died|' + ev.agent] ?? 0) < 3000)
                return;
            const in_game = (this.bridge.agents ?? []).filter((a: any) => a.in_game).map((a: any) => a.name);
            if (!in_game.includes(ev.agent))
                return;
            this.handle(ev.agent, { kind: 'player_chat', from: d.by ?? 'game', text, channel: 'event', routed_to: [ev.agent], event: true })
                .catch((e: any) => this.log('event reaction failed', e?.message ?? e));
        }, delay);
    }
    async handle(name: any, entry: any) {
        const t_msg = Date.now();
        const b = this._bot(name);
        const is_event = entry.channel === 'event';
        const is_bot = entry.channel === 'bot';
        b.bot_depth = is_bot ? (entry.depth ?? 1) : 0;
        if (!is_event && !is_bot) {
            this._last_player_text = entry.text;
            b.last_from = entry.from;
            b.last_text = entry.text;
            b.last_chat_t = this.now();
            b.order_seq++;
        }
        const pturn = !is_event && !is_bot;
        b.turn_seq = (b.turn_seq ?? 0) + 1;
        const turn = b.turn_seq;
        const defer = pturn && (!!b.plan || !!this._livePaused(name));
        const running_plan = defer ? b.plan : null;
        let gen = (is_event || is_bot || defer) ? b.gen : ++b.gen;
        const prev_plan = (pturn && b.plan) ? { ...b.plan, remaining: [...(b.plan.remaining ?? [])], interrupted_at: this.now() } : null;
        if (pturn && !defer) {
            b.plan = null;
            b.prev_plan = prev_plan;
            this._cancelIdleWander(name);
        }
        if (pturn && defer)
            this._cancelIdleWander(name);
        const spec = await this._commands(name);
        const cmds = compactCommands(spec);
        const names = [...new Set([...(this.bridge.agents ?? []).map((a: any) => a.name), ...Object.values(this.bridge.states ?? {}).flatMap((s: any) => s?.nearby?.humanPlayers ?? []), entry.from])];
        const ev_focus = is_event && !entry.pickup;
        const recentBlocks = (!is_event && !is_bot) ? (this.bridge.block_changes?.promptLine?.(name, Date.now()) ?? '') : '';
        const mineIssueLine = '';
        const heard = is_event ? 'GAME EVENT, not chat: ' + entry.text : is_bot ? 'the bot ' + entry.from + ' says to you (bot-to-bot chat; answer briefly or do what it asks if it makes sense; say "" if nothing to add): "' + entry.text + '"' : (entry.channel === 'whisper' ? 'whispered to you' : entry.addressed ? 'public, says your name' : 'public, to everyone') + ' from ' + entry.from + ': "' + entry.text + '"';
        this._glance(name, entry.from);
        let reflex;
        const reflex_sys = REFLEX_RULES.replace('NAME', name) + '\n' + cmds;
        const reflex_user = this._context(name, [(recentBlocks || mineIssueLine) ? [recentBlocks, mineIssueLine].filter(Boolean).join('\n') + '\n' : '', 'New message (' + heard + ')'].join('')
            + (ev_focus ? '\nTHIS TURN IS ONLY A REACTION TO THE GAME EVENT ABOVE (' + entry.text + '). Nobody spoke to you now: do NOT answer, accept, or redo any earlier player request from "Recent" (they are past/answered' + (b.delivered && b.delivered.seq === b.order_seq ? '; the last order was ALREADY delivered: ' + itemsLabel(b.delivered.items) + ' given to ' + b.delivered.player : '') + '). React in character to what just happened to you (being hit / dying / respawning): a short comment, complaint, joke, or nothing.' : '')
            + '\nReply in the language of exactly this text: "' + (is_event ? (this._last_player_text || 'hola') : entry.text) + '"');
        try {
            reflex = await this._callModel(this.reflex_model, reflex_sys, reflex_user, { timeout_ms: 6000, max_tokens: 160 });
        }
        catch (e: any) {
            this.log('reflex failed for', name, e?.message ?? e);
            this.metrics.push({ bot: name, text: entry.text, error: String(e?.message ?? e).slice(0, 160) });
            return;
        }
        if (!is_event)
            this._remember(name, entry.from + ' (' + (entry.channel === 'whisper' ? 'whisper' : 'public') + '): ' + entry.text.slice(0, 120));
        if (b.gen !== gen || b.turn_seq !== turn)
            return;
        const r = reflex.data ?? {};
        this._applyMemoryOps(name, r.memory_ops);
        if (defer) {
            const intent = normalizePlanIntent(r.plan_intent);
            const samePlan = running_plan && b.plan === running_plan;
            const pausedNow = this._livePaused(name);
            const wantsStop = bare(r.action?.name) === 'stop';
            const keepGoing = (intent === 'append' && samePlan)
                || (intent === 'continue' && samePlan && !wantsStop)
                || (intent === 'pause' && !samePlan && !pausedNow && !r.plan && !r.action)
                || (intent === 'append' && !samePlan && !r.plan && !r.action);
            if (keepGoing) {
                this.log('plan intent (T25):', intent, name, 'keeps the running plan');
                if (intent === 'append') {
                    const na = normalizeAction(r.action, spec, names, this.bridge.states?.[name]?.inventory?.counts ?? {});
                    if (na && bare(na.name) !== 'stop')
                        running_plan.queue.push({ action: na, say: '', max_seconds: 60 });
                    running_plan.append_request = { entry, r: { ...r } };
                }
                this._say(name, r.say);
                if (intent === 'append' && r.plan)
                    this._appendPlanned(name, running_plan, entry, spec, names).catch((e: any) => this.log('append plan error', name, e?.message ?? e));
                this.log('reflex', JSON.stringify({ bot: name, from: entry.from, text: entry.text.slice(0, 80), intent, say: r.say ?? '' }));
                return;
            }
            if (intent === 'resume' && pausedNow && !samePlan) {
                this._say(name, r.say);
                gen = ++b.gen;
                this.log('plan intent (T25): resume', name, JSON.stringify(pausedNow.goal));
                this._resumePaused(name, gen, spec, names).catch((e: any) => this.log('resume error', name, e?.message ?? e));
                return;
            }
            if (intent === 'pause' && samePlan) {
                const q = running_plan.queue ?? [];
                const from = Math.max(0, (running_plan.cursor ?? 0));
                b.paused = { goal: running_plan.goal, order: running_plan.order, entry: running_plan.entry ?? entry, steps: q.slice(from).map((st: any) => ({ ...st })), paused_at: this.now() };
                gen = ++b.gen;
                b.plan = null;
                this.log('plan intent (T25): pause', name, 'remaining', b.paused.steps.length);
                await this.bridge.runCommand(name, 'stop', {}, { timeout_ms: 8000 }).catch(() => { });
                this._say(name, r.say);
                return;
            }
            gen = ++b.gen;
            b.plan = null;
            b.prev_plan = prev_plan;
            if (intent === 'replace' || intent === 'cancel' || wantsStop) {
                this.log('plan intent (T25):', intent ?? 'stop', name, '-> stop current action');
                await this.bridge.runCommand(name, 'stop', {}, { timeout_ms: 8000 }).catch(() => { });
                if (b.turn_seq !== turn)
                    return;
            }
            if (intent === 'cancel') {
                b.prev_plan = null;
                b.paused = null;
                r.plan = false;
                if (bare(r.action?.name) !== 'stop')
                    r.action = null;
            }
            if (intent === 'replace' || intent === 'cancel')
                b.paused = null;
            if (b.turn_seq !== turn)
                return;
        }
        else if (pturn && normalizePlanIntent(r.plan_intent) === 'resume' && this._livePaused(name) && !r.plan) {
            this._say(name, r.say);
            this._resumePaused(name, gen, spec, names).catch((e: any) => this.log('resume error', name, e?.message ?? e));
            return;
        }
        const inv = this.bridge.states?.[name]?.inventory?.counts ?? {};
        let action: any = normalizeAction(r.action, spec, names, inv);
        let stale_blocked = false;
        if (is_event && !b.plan) {
            const deliveredNow = b.delivered && b.delivered.seq === b.order_seq;
            let redo = deliveredNow && action && (action.name === 'givePlayer'
                || (/^(collectBlocks|craftRecipe|smeltItem|goTo)$/.test(action.name) && (r.plan || action.name !== 'goTo')));
            const last = b.last_ephemeral;
            const resume = action && last && action.name === last.name && EPHEMERAL_ACTIONS.test(action.name) && last.t >= (b.last_chat_t ?? 0);
            if (!action && r.plan && deliveredNow)
                redo = true;
            if (redo || resume) {
                this.log('event reaction blocked (T44):', redo ? 'order already delivered' : 'would resume finished ' + last.name, name, action.name);
                action = null;
                r.plan = false;
                stale_blocked = true;
                if (resume && !redo)
                    r.say = r.say;
            }
        }
        if (ev_focus) {
            const normSay = (x: any) => String(x ?? '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
            const repeatsOwn = !!normSay(r.say) && b.hist.some((h: any) => h.line.startsWith('me (said): ') && this.now() - h.t <= this.memory_ttl.chat_ms && normSay(h.line.slice(11)) === normSay(r.say));
            if (stale_blocked || repeatsOwn) {
                this.log('event reply mismatched (MM-9):', stale_blocked ? 'stale action dropped' : 'repeats own earlier line', name, JSON.stringify(String(r.say ?? '').slice(0, 60)));
                try {
                    const fix = await this._callModel(this.reflex_model, reflex_sys, reflex_user
                        + '\nYour first reaction ("' + String(r.say ?? '').slice(0, 80) + '") wrongly answered/repeated an earlier request. Give a NEW short reaction to ONLY this game event: "' + entry.text + '". Do not repeat earlier lines, do not offer or promise items. "action" must be null or a pure reaction (moveAway/look/wander), "plan": false. Output ONLY the JSON.', { timeout_ms: 5000, max_tokens: 120 });
                    const f = fix.data ?? {};
                    r.say = (normSay(f.say) && normSay(f.say) !== normSay(r.say)) ? f.say : '';
                    let fa = normalizeAction(f.action, spec, names, inv);
                    if (fa && (/^(collectBlocks|givePlayer|craftRecipe|smeltItem|goTo|attack)$/.test(fa.name) || (EPHEMERAL_ACTIONS.test(fa.name) && fa.name !== 'moveAway')))
                        fa = null;
                    if (stale_blocked || !action)
                        action = fa;
                    r.plan = false;
                }
                catch (e: any) {
                    this.log('event reply repair failed', name, e?.message ?? e);
                    r.say = repeatsOwn ? '' : r.say;
                }
            }
            if (action?.name === 'attack' && (/in Creative mode/.test(entry.text) || (this.bridge.states?.[name]?.nearby?.creativePlayers ?? []).includes(action.params?.target?.player ?? entry.from)))
                action = null;
        }
        if (entry.pickup) {
            const activeDelivery = !!b.plan;
            if (action?.name === 'givePlayer' && !activeDelivery) {
                this.log('pickup givePlayer dropped: no active delivery goal', name);
                action = null;
                r.plan = false;
            }
            if (r.plan && !activeDelivery)
                r.plan = false;
        }
        if ((is_event || is_bot) && action) {
            gen = ++b.gen;
            b.plan = null;
        }
        const t_decided = Date.now();
        this._say(name, r.say);
        const first = action ? this._fire(name, action) : null;
        if (first && !r.plan && !is_event)
            this._arrivalAfter(name, gen, action, first, entry.from);
        const metric = { bot: name, from: entry.from, text: entry.text.slice(0, 80), model_ms: reflex.ms, decided_ms: t_decided - t_msg, tokens: reflex.tokens, say: r.say ?? '', action: action ? action.name + ' ' + JSON.stringify(action.params) : null, plan: !!r.plan, at: new Date(t_msg).toISOString() };
        this.metrics.push(metric);
        if (this.metrics.length > 50)
            this.metrics.shift();
        this.log('reflex', JSON.stringify(metric));
        if (!r.plan) {
            b.prev_plan = null;
            if (!action && (!b.action || b.action.done))
                this._scheduleIdleWander(name);
        }
        if (r.plan)
            this._runPlan(name, gen, entry, action, first, spec, cmds, names, prev_plan).catch((e: any) => this.log('plan error', name, e?.message ?? e));
    }
    _planLooksLikeDelivery() { return true; }
    async _appendPlanned(name: any, target: any, entry: any, spec: any, names: any) {
        const b = this._bot(name);
        const cmds = compactCommands(spec);
        const remaining = (target.queue ?? []).slice(target.cursor ?? 0).map((st: any) => bare(st?.action?.name || '?'));
        const extra = 'Order: ' + entry.from + ': "' + entry.text + '"\nThis message APPENDS to the task already running ("' + String(target.goal ?? '') + '", remaining steps: ' + (remaining.join(', ') || 'none') + '). '
            + 'Plan ONLY the steps for this added order; they will run AFTER the remaining steps of the running task. Do not repeat the running task.';
        let plan: any;
        try {
            plan = (await this._callModel(this.planner_model, PLANNER_RULES.replace('NAME', name) + '\n' + cmds, this._context(name, extra), { timeout_ms: 15000, max_tokens: 500 })).data;
        }
        catch (e: any) {
            this.log('append planner failed', name, e?.message ?? e);
            return;
        }
        if (!plan || !Array.isArray(plan.steps))
            return;
        this._applyMemoryOps(name, plan.memory_ops);
        if (b.plan !== target) {
            this.log('append dropped (T25): the running task changed meanwhile', name);
            return;
        }
        const add = plan.steps.slice(0, 6).map((st: any) => ({ ...st, appended: true }));
        target.queue.push(...add);
        target.remaining = target.queue.slice(target.cursor ?? 0).map((st: any) => bare(st?.action?.name || '?'));
        target.appended_any = true;
        this.log('appended steps (T25):', name, JSON.stringify(add.map((st: any) => st?.action?.name)));
    }
    async _resumePaused(name: any, gen: any, spec: any, names: any) {
        const b = this._bot(name);
        const p = this._livePaused(name);
        if (!p)
            return;
        b.paused = null;
        const steps = p.steps.map((st: any) => ({ ...st }));
        b.plan = { goal: p.goal, order: p.order, steps: steps.length, at: 0, round: 0, remaining: steps.map((st: any) => bare(st?.action?.name || '?')), queue: steps, cursor: 0, entry: p.entry };
        const progress = [];
        for (let i = 0; i < steps.length; i++) {
            if (b.gen !== gen)
                return;
            b.plan.cursor = i;
            b.plan.remaining = steps.slice(i).map((st: any) => bare(st?.action?.name || '?'));
            const curInv = this.bridge.states?.[name]?.inventory?.counts ?? {};
            const action: any = normalizeAction(steps[i].action, spec, names, curInv);
            if (!action) {
                progress.push('skipped invalid ' + JSON.stringify(steps[i].action).slice(0, 60));
                continue;
            }
            const cap = Math.min(Math.max(Number(steps[i].max_seconds) || 60, 3), 300) * 1000;
            const res = await this._fire(name, action, cap);
            if (b.gen !== gen)
                return;
            if (b.plan)
                b.plan.cursor = i + 1;
            progress.push(action.name + ' -> ' + (res?.error ? 'ERROR ' + res.error : 'done'));
            if (res?.error && !res.timed_out)
                break;
        }
        if (b.gen !== gen)
            return;
        this._remember(name, 'me: resumed and finished "' + p.goal + '"');
        b.plan = null;
        this._scheduleIdleWander(name);
    }
    async _runPlan(name: any, gen: any, entry: any, first_action: any, first_promise: any, spec: any, cmds: any, names: any, prev_plan: any = null) {
        const b = this._bot(name);
        const is_event = entry.channel === 'event';
        const order = entry.from + ' (' + (entry.channel === 'whisper' ? 'whisper' : 'public') + '): "' + entry.text + '"';
        let progress: any[] = [];
        const gave: any[] = [];
        const inv0 = { ...(this.bridge.states?.[name]?.inventory?.counts ?? {}) };
        const deltaNow = () => inventoryDelta(inv0, this.bridge.states?.[name]?.inventory?.counts ?? {});
        let verified = false;
        let first_arrival_checked = false;
        b.plan = { goal: String(entry.text ?? '').slice(0, 120), order: entry.text, steps: 0, at: 0, round: 0, remaining: [], queue: [], cursor: 0, entry, pending: true };
        const owner = b.plan;
        for (let round = 0; round < 4; round++) {
            if (b.gen !== gen)
                return;
            if (b.gen !== gen)
                return;
            const prevNote = (round === 0 && prev_plan) ? '\nPrevious interrupted goal: "' + prev_plan.goal + '" (from "' + String(prev_plan.order ?? '').slice(0, 100) + '", remaining: ' + ((prev_plan.remaining ?? []).join(', ') || 'none') + '). If the new message updates/modifies it, keep the remaining parts; if it is a new task, replace it.' : '';
            const extra: string = 'Order: ' + order + prevNote + '\nFirst action already started: ' + (first_action ? first_action.name + ' ' + JSON.stringify(first_action.params) : 'none')
                + (progress.length ? '\nProgress so far:\n- ' + progress.join('\n- ') + '\nInventory change since the order (measured): ' + deltaLine(deltaNow()) : '')
                + (verified ? '\nVERIFY: the steps above finished. If the order is fully done exactly as asked (counts!), return {"goal": ..., "steps": [], "continue": false}. Otherwise plan the fix.' : '');
            let plan;
            try {
                plan = (await this._callModel(this.planner_model, PLANNER_RULES.replace('NAME', name) + '\n' + cmds, this._context(name, extra), { timeout_ms: 15000, max_tokens: 700 })).data;
            }
            catch (e: any) {
                this.log('planner failed', name, e?.message ?? e);
                if (b.plan === owner && owner.pending)
                    b.plan = null;
                return;
            }
            if (b.gen !== gen || !plan || !Array.isArray(plan.steps)) {
                if (b.plan === owner && owner.pending)
                    b.plan = null;
                return;
            }
            this._applyMemoryOps(name, plan.memory_ops);
            const steps: any[] = plan.steps.slice(0, 6);
            const early = (b.plan === owner && Array.isArray(owner.queue)) ? owner.queue.splice(0)
                : (round > 0 && b.plan && Array.isArray(b.plan.queue)) ? b.plan.queue.slice(b.plan.cursor ?? 0).filter((st: any) => st.appended) : [];
            steps.push(...early);
            b.prev_plan = null;
            b.plan = { goal: String(plan.goal ?? '').slice(0, 120), order: entry.text, steps: steps.length, at: 0, round, remaining: steps.map((s: any) => bare(s?.action?.name || '?')), queue: steps, cursor: 0, entry };
            this.log('plan', name, 'round', round, JSON.stringify(plan).slice(0, 600));
            if (round === 0 && first_promise)
                await (first_action?.name === 'buildHouse' ? first_promise : Promise.race([first_promise, new Promise((r: any) => setTimeout(r, 25000))]));
            if (round === 0 && this.arrival_notice && this._playerOf(first_action) && !first_arrival_checked) {
                first_arrival_checked = true;
                const fr = await Promise.race([first_promise, Promise.resolve(null)]);
                const nx = steps[0] ? normalizeAction(steps[0].action, spec, names, this.bridge.states?.[name]?.inventory?.counts ?? {}) : null;
                if (fr && !fr.error && !fr.timed_out && b.gen === gen && nx?.name !== 'givePlayer') {
                    await this._arrived(name, this._playerOf(first_action), entry.from, gen, { may_give: !nx });
                    if (b.gen !== gen)
                        return;
                }
            }
            if (verified && gave.length && steps.length) {
                const gaveItems = new Set(gave.flatMap((g: any) => Object.keys(g.items)));
                const repeat = steps.some((st: any) => bare(st?.action?.name) === 'givePlayer' && Object.keys(st?.action?.params?.items ?? {}).some((k: any) => gaveItems.has(k)));
                if (repeat) {
                    this.log('verify round repeat of a finished delivery dropped (T44)', name, JSON.stringify(steps).slice(0, 300));
                    steps.length = 0;
                }
            }
            let failed = false;
            let appended_round = false;
            for (let i = 0; i < steps.length; i++) {
                if (b.gen !== gen)
                    return;
                b.plan.cursor = i;
                b.plan.at = i + 1;
                b.plan.remaining = steps.slice(i).map((s: any) => bare(s?.action?.name || '?'));
                const step: any = steps[i];
                const curInv = this.bridge.states?.[name]?.inventory?.counts ?? {};
                if (bare(step?.action?.name) === 'craftRecipe') {
                    const vc = validateCraftAction(step.action.params ?? {}, curInv);
                    if (!vc.ok) {
                        progress.push('step ' + (i + 1) + ' skipped: ' + vc.error);
                        failed = true;
                        break;
                    }
                }
                let action: any = normalizeAction(step.action, spec, names, curInv);
                if (!action) {
                    progress.push('step ' + (i + 1) + ' skipped: invalid command ' + JSON.stringify(step.action).slice(0, 80));
                    continue;
                }
                const stepAction = action;
                if (action.name === 'collectBlocks') {
                    let sk = null;
                    try {
                        sk = inventoryFirstSkip(action, this.bridge.states?.[name]?.inventory?.counts ?? {});
                    }
                    catch {
                        sk = null;
                    }
                    if (sk?.skip) {
                        progress.push('step ' + (i + 1) + ' skipped: collectBlocks ' + JSON.stringify(action.params) + ' not needed, ' + sk.reason);
                        this.log('collectBlocks skipped, inventory first:', name, sk.reason);
                        continue;
                    }
                }
                if (action.name === 'givePlayer' && gave.some((g: any) => g.player === action.params?.player_name && JSON.stringify(g.items) === JSON.stringify(action.params?.items ?? {}))) {
                    progress.push('step ' + (i + 1) + ' skipped: already gave ' + itemsLabel(action.params?.items) + ' to ' + action.params?.player_name + ' in this order');
                    this.log('duplicate givePlayer skipped (T44)', name);
                    continue;
                }
                const cap = Math.min(Math.max(Number(step.max_seconds) || 60, 3), 300) * 1000;
                const res = await this._fire(name, stepAction, cap);
                if (b.gen !== gen)
                    return;
                if (stepAction !== action)
                    action = stepAction;
                if (action.name === 'givePlayer' && !res.error && !res.timed_out)
                    gave.push({ player: action.params?.player_name, items: { ...(action.params?.items ?? {}) } });
                if (!res.error && step.say && action?.name !== 'say') {
                    this._say(name, step.say);
                }
                const reached = this._playerOf(action);
                if (reached && this.arrival_notice && !res.error && !res.timed_out && !step.say) {
                    const next = normalizeAction(steps[i + 1]?.action, spec, names, this.bridge.states?.[name]?.inventory?.counts ?? {});
                    if (next?.name !== 'givePlayer')
                        await this._arrived(name, reached, entry.from, gen, { may_give: !next });
                    if (b.gen !== gen)
                        return;
                }
                const out = res.timed_out ? 'ran ' + cap / 1000 + 's (moved on)' : res.error ? 'ERROR ' + res.error : String(res.result ?? 'done');
                progress.push(action.name + ' ' + JSON.stringify(action.params) + ' -> ' + out.replace(/\s+/g, ' ').slice(0, 160));
                if (b.plan)
                    b.plan.cursor = i + 1;
                if (step.appended)
                    appended_round = true;
                this._noteSideGoals(name);
                if (res.error && !res.timed_out) {
                    failed = true;
                    break;
                }
            }
            const item_work = [first_action?.name ?? '', ...progress].some((p: any) => /^(collect|give|craft|smelt|discard|consume|put|take|equip|place)/i.test(p));
            if (!failed && !plan.continue && item_work && !verified) {
                verified = true;
                await new Promise((r: any) => setTimeout(r, 1200));
                continue;
            }
            if (!failed && !plan.continue) {
                this._remember(name, 'me: finished "' + b.plan.goal + '", inventory change: ' + deltaLine(deltaNow()));
                b.plan = null;
                b.prev_plan = null;
                this._scheduleIdleWander(name);
                return;
            }
        }
        b.plan = null;
        b.prev_plan = null;
    }
}
const JUNK_RE = /^(the command has no name|exiting\.?|restarting\.?|command '.*' does not exist\.?|.* is not a command\.?|picking up item!?|.*\bcommand (failed|executed)\b.*)$/i;
export function brainFromEnv(bridge: any, repo_root: any, env: any = process.env, log?: any) {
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
