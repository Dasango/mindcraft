import { ChatCadenceGuard } from './human_polish.js';
import { loadProfilePersonality, type BotProfilePersonality } from './profile_personality.js';
import { spawn, execSync } from 'node:child_process';
import { existsSync, statSync, openSync, closeSync, readSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';
import { BotStore } from '../store/index.js';
import { parseBlockChangeLine, RecentBlockChanges } from '../world/events.js';
import { buildHouse as buildHouseByHand } from '../builder/house.js';
import { PlanStore, executePlan } from '../builder/plans.js';
import { inspectShelter, findNearestSavedPlace } from '../builder/shelter.js';
import { URGENT_LIFECYCLE_EVENTS, LifecycleEventBuffer, buildUrgentChatPayload, buildIdleHint, readSemanticFacts } from './lifecycle_events.js';
import { findSafeFleeCandidates, reactToDamage, reactToGameHurt } from './reflexes.js';
import { captureScreenshot } from './vision.js';
import { parseChatLogLine, parseChatInLine, parseGameEventLine, parsePlayerDeathLine, isNoiseText, decodeDisconnectReason, explainDisconnect, healthTransition, parseScanBlocks, mergeLayers, surfaceProfile, heightmapRows, scanBandHeight, wanderTarget, inventoryPickupDelta, } from '../live/index.js';
import { DEFAULT_COMMAND_TIMEOUT_MS, REQUIRED_NODE_MAJOR, findBadParam, nameFuzzyMatch, parseInventoryText, resolveBotNode, resolveCommandTimeout, resolveStartInput, sanitizeCommandParams, } from './helpers.js';
import { computeSituationalNeeds, ensureToolForCollect, maybeAutoEat } from './survival_instincts.js';
const repo_root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export class MindServerBridge {
    mindserver_port: number;
    env: Record<string, string | undefined>;
    log: (...args: any[]) => void;
    spawn_timeout_ms: number;
    disconnect_wait_ms?: number;
    disconnect_orphan_ms?: number;
    _kb_last?: Record<string, number>;
    _cover_last?: Record<string, number>;
    _hurt_times?: Record<string, number[]>;
    scenario_listeners: Array<(scenario: string, reason: string, agent: string) => void>;
    _socket_factory: any;
    socket: any;
    agents: any[];
    states: Record<string, any>;
    bot_output: any[];
    child: any;
    child_info: any;
    _spawned_username: string | null;
    _pending_disconnect: any = null;
    _disconnect_flushers = new Map<string, () => void>();
    _restart_seen = new Map<string, number>();
    _disconnect_reported = new Map<string, number>();
    store: BotStore;
    inbox: any[];
    events: any[];
    jobs: Map<string, any>;
    _seq: number;
    last_activity_at: Record<string, number>;
    in_flight_commands: Record<string, number>;
    _lifecycle_buffer: LifecycleEventBuffer;
    _auto_eat_cooldowns: Map<string, number>;
    _log_offset: number;
    _log_timer: any;
    log_poll_ms: number;
    _chat_waiters: any[];
    _prev_states: Record<string, any>;
    _state_at: Record<string, number>;
    _dead_latched: Set<string>;
    chat_watch: boolean;
    chat_listeners: any[];
    event_listeners: any[];
    _chat_last: Record<string, number>;
    _chat_busy: Set<string>;
    _public_recent: Map<any, any>;
    _wander_stop: Set<string>;
    _idle_timer: any;
    _external_log_path: string | null;
    block_changes: RecentBlockChanges;
    chat_cadence: ChatCadenceGuard;
    constructor(options: any = {}) {
        this.mindserver_port = options.mindserverPort ?? 8080;
        this.env = options.env ?? process.env;
        this.log = options.log ?? ((...args: any) => console.error('[mindcraft-mcp]', ...args));
        this.spawn_timeout_ms = options.spawnTimeoutMs ?? 90000;
        this._socket_factory = options.socketFactory ?? ((url: any, opts: any) => io(url, { reconnection: false, ...opts }));
        this.socket = null;
        this.agents = [];
        this.states = {};
        this.bot_output = [];
        this.child = null;
        this.child_info = null;
        this.store = options.store ?? (options.storeDir ? new BotStore(options.storeDir) : null);
        this.inbox = [];
        this.events = [];
        this.jobs = new Map();
        this._seq = 0;
        this.last_activity_at = {};
        this.in_flight_commands = {};
        this._lifecycle_buffer = new LifecycleEventBuffer(30);
        this._auto_eat_cooldowns = new Map();
        this._prev_states = {};
        this._state_at = {};
        this._dead_latched = new Set();
        this._log_offset = 0;
        this._log_timer = null;
        this._external_log_path = options.logPath ?? null;
        this._spawned_username = null;
        this._chat_last = {};
        this.chat_listeners = [];
        this.event_listeners = [];
        this.scenario_listeners = [];
        this.block_changes = new RecentBlockChanges({ max: 15, ttl_ms: 30000 });
        this.chat_cadence = new ChatCadenceGuard({ minIntervalMs: options.chatMinIntervalMs ?? 400, duplicateWindowMs: options.chatDuplicateWindowMs ?? 12000 });
        this.log_poll_ms = options.logPollMs ?? 50;
        this._chat_waiters = [];
        this._public_recent = new Map();
        this._chat_busy = new Set();
        this._wander_stop = new Set();
        this._idle_timer = null;
        this.chat_watch = options.chatWatch ?? !!options.storeDir;
        if (this._external_log_path)
            this._ensureLogTimer();
    }
    _createSocket() {
        const socket = this._socket_factory(`http://localhost:${this.mindserver_port}`, { reconnection: false, auth: { mcp: true } });
        socket.on('agents-status', (agents: any) => {
            const next = Array.isArray(agents) ? agents : [];
            for (const a of this.agents) {
                const now_a = next.find((x: any) => x.name === a.name);
                if (a.in_game && (!now_a || !now_a.in_game) && Date.now() - (this._disconnect_reported.get(a.name) ?? -Infinity) < 15000) {
                    this._disconnect_reported.delete(a.name);
                    this._failRunningJobs(a.name, 'bot_disconnected');
                } else if (a.in_game && (!now_a || !now_a.in_game)) {
                    this._failRunningJobs(a.name, 'bot_disconnected');
                    let emitted = false;
                    const emitDisconnect = () => {
                        if (emitted) return;
                        emitted = true;
                        clearTimeout(t);
                        if (this._disconnect_flushers.get(a.name) === emitDisconnect) this._disconnect_flushers.delete(a.name);
                        const why = this._takeDisconnectReason();
                        this._pushEvent('bot_disconnected', a.name, why ? { detail: why.reason, raw: why.raw } : { detail: 'left the game (no reason in the log)' });
                    };
                    const t = setTimeout(emitDisconnect, this.disconnect_wait_ms ?? 2500);
                    this._disconnect_flushers.get(a.name)?.();
                    this._disconnect_flushers.set(a.name, emitDisconnect);
                    t.unref?.();
                }
            }
            for (const a of next) {
                if (a.in_game) this._disconnect_reported.delete(a.name);
            }
            this.agents = this._applyStopped(next);
        });
        socket.on('state-update', (states: any) => {
            if (!states || typeof states !== 'object')
                return;
            for (const [name, state] of Object.entries(states) as [
                string,
                any
            ][]) {
                if (state?.gameplay)
                    this._state_at[name] = Date.now();
                if (state?.gameplay?.health > 0)
                    this._dead_latched.delete(name);
                const transitions = healthTransition(this._prev_states[name], state);
                const picked = inventoryPickupDelta(this._prev_states[name], state);
                if (picked)
                    this._pushEvent('bot_pickup', name, { items: picked });
                if (state?.gameplay)
                    this._prev_states[name] = state;
                for (const t of transitions) {
                    if (t.type === 'bot_died') {
                        if (this._dead_latched.has(name))
                            continue;
                        this._dead_latched.add(name);
                        try {
                            this.store?.addEvent(name, 'bot_died', t.detail);
                        }
                        catch { }
                    }
                    this._pushEvent(t.type, name, t.detail);
                    if (t.type === 'bot_damaged')
                        this._maybeReactToDamage(name, t.detail);
                }
            }
            this.states = states;
        });
        socket.on('bot-output', (agentName: any, message: any) => {
            this.bot_output.push({ agent: agentName, message: String(message), at: new Date().toISOString() });
            if (this.bot_output.length > 200)
                this.bot_output.splice(0, this.bot_output.length - 200);
            const text = String(message ?? '');
            const chatM = /^([A-Za-z0-9_]{3,16}):\s+(.*)$/.exec(text.trim());
            const kind = isNoiseText(text, null) ? 'noise' : chatM && chatM[1] !== agentName ? 'chat' : 'bot';
            this._pushInbox({ agent: agentName, from: chatM && chatM[1] !== agentName ? chatM[1] : agentName, text: chatM && chatM[1] !== agentName ? chatM[2] : text, kind });
            this.log(`[bot-output] ${agentName}: ${message}`);
        });
        socket.on('mcp-ui-input', (data: any) => {
            if (!data || typeof data.agent !== 'string' || typeof data.text !== 'string' || !data.text.trim()) return;
            if (!this.agents.some((a: any) => a.name === data.agent && a.in_game)) return;
            const from = typeof data.from === 'string' && data.from ? data.from : 'ADMIN';
            const item = this._pushInbox({ agent: data.agent, from, text: data.text, channel: 'ui', routed_to: [data.agent], heard_by: [data.agent], addressed: true, kind: 'player_chat' });
            this._surfaceChat(item);
        });
        socket.on('connect', () => { socket.emit('listen-to-agents'); try { this.attachRunningLog(); } catch { } });
        socket.on('agent-disconnected', (agentName: any, detail: any) => {
            const name = typeof agentName === 'string' ? agentName : (agentName?.name ?? null);
            this._failRunningJobs(name, 'bot_disconnected');
            this._pushEvent('bot_disconnected', name, detail ?? { detail: 'agent disconnected' });
        });
        socket.on('bot-restarted', (agentName: any, detail: any) => {
            const name = typeof agentName === 'string' ? agentName : (agentName?.name ?? null);
            this._failRunningJobs(name, 'bot_restarted');
            this._pushEvent('bot_restarted', name, detail ?? { detail: 'bot restarted' });
        });
        socket.on('disconnect', () => {
            this._failRunningJobs(null, 'bot_disconnected');
            if (this.socket === socket)
                this.socket = null;
        });
        this.socket = socket;
        return socket;
    }
    async _readySocket(timeout_ms: any = 3000) {
        const socket = this.socket ?? this._createSocket();
        if (socket.connected)
            return socket;
        await new Promise((resolve: any, reject: any) => {
            const fail = (err: any) => {
                clearTimeout(timer);
                try {
                    socket.disconnect();
                }
                catch { }
                if (this.socket === socket)
                    this.socket = null;
                reject(err instanceof Error ? err : new Error(String(err)));
            };
            const timer = setTimeout(() => fail(new Error(`MindServer on port ${this.mindserver_port} did not answer within ${timeout_ms}ms`)), timeout_ms);
            socket.on('connect', () => { clearTimeout(timer); try {
                this.attachRunningLog();
            }
            catch { } resolve(); });
            socket.on('connect_error', (err: any) => { if (!socket.connected)
                fail(err); });
        });
        return socket;
    }
    async connect(timeout_ms: any = 5000) {
        const socket = await this._readySocket(timeout_ms);
        socket.emit('listen-to-agents');
        return socket;
    }
    _emitAck(event: any, timeout_ms: any, ...args: any): Promise<any> {
        const socket = this.socket;
        return new Promise((resolve: any) => {
            let settled = false;
            let timer: any = null;
            const finish = (val: any) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                resolve(val);
            };
            const done = (...cb_args: any) => {
                if (cb_args.length > 1)
                    finish(cb_args[0] ? { error: cb_args[0]?.message ?? String(cb_args[0]) } : cb_args[1]);
                else if (cb_args[0] instanceof Error)
                    finish({ error: cb_args[0].message });
                else
                    finish(cb_args[0]);
            };
            try {
                if (timeout_ms > 0 && socket.timeout) {
                    socket.timeout(timeout_ms).emit(event, ...args, done);
                } else {
                    if (timeout_ms > 0) {
                        timer = setTimeout(() => finish({ error: 'operation has timed out' }), timeout_ms);
                        timer.unref?.();
                    }
                    socket.emit(event, ...args, done);
                }
            }
            catch (err: any) {
                finish({ error: err.message });
            }
        });
    }
    async _ensureConnected(timeout_ms: any = 3000): Promise<any> {
        try {
            await this._readySocket(timeout_ms);
            return true;
        }
        catch {
            return false;
        }
    }
    defaultAgentName() {
        return this.agents.find((a: any) => a.in_game)?.name
            ?? this.agents[0]?.name
            ?? Object.keys(this.states)[0]
            ?? null;
    }
    async listAgents() {
        if (!(await this._ensureConnected(2000)))
            return this._applyStopped(this.agents);
        if (this.agents.length)
            return this._applyStopped(this.agents);
        const statuses = await this._emitAck('get-agent-statuses', 4000);
        if (Array.isArray(statuses))
            return this._applyStopped(statuses.map((s: any) => ({ name: s.name, in_game: s.status !== 'offline', status: s.status, action: s.action ?? null })));
        return this._applyStopped(this.agents);
    }
    async getState(agent_name: any, wait_ms: any = 2500, opts: any = {}): Promise<any> {
        if (!(await this._ensureConnected(2000)))
            return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        let name = agent_name ?? this.defaultAgentName();
        if (!name)
            name = (await this.listAgents()).find((a: any) => a.in_game)?.name ?? null;
        if (!name)
            return { error: 'No agent is registered with the MindServer. Call start_bot first.' };
        const cachedState = this.states[name];
        const stateAge = Date.now() - (this._state_at?.[name] ?? 0);
        if (this.socket?.timeout && (!cachedState || stateAge > 400)) {
            const fresh = await this._emitAck('get-agent-state', Math.min(wait_ms, 1500), name);
            if (fresh && !fresh.error && fresh.gameplay) {
                this.states[name] = fresh;
                this._state_at[name] = Date.now();
            }
        }
        const deadline = Date.now() + wait_ms;
        while (Date.now() < deadline) {
            const state = this.states[name];
            if (state && !state.error) {
                const base: any = { ...state };
                if (!opts?.include_modes)
                    delete base.modes;
                const events = this._drainLifecycleEvents(name);
                const nearest_place = this._nearestSavedPlace(name, state.gameplay?.position);
                if (state?.action?.isIdle) {
                    this._maybeAutoEat(name, state).catch(() => { });
                }
                const planList = this._planStore(name)?.list?.() ?? [];
                const needs = computeSituationalNeeds(state, planList);
                return {
                    ...base,
                    recent_block_changes: this.block_changes?.recentStructured?.(name) ?? [],
                    players_nearby: state.nearby?.playerPositions ?? [],
                    indoors: Boolean(state.surroundings?.indoors),
                    ...(nearest_place ? { nearest_place } : {}),
                    ...(needs.length ? { needs } : {}),
                    ...(events.length ? { events } : {}),
                };
            }
            await sleep(30);
        }
        return { error: `No state has arrived for ${name} yet. Is it in game? Call bot_status to check.` };
    }
    async getCommands(agent_name: any): Promise<any> {
        const name = agent_name ?? this.defaultAgentName();
        if (!(await this._ensureConnected(3000)))
            return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        const res = await this._emitAck('get-commands', 5000, name);
        if (res?.error)
            return { error: res.error };
        if (Array.isArray(res))
            return res;
        return res?.commands ?? { error: `${name} did not answer with its commands.` };
    }
    async _maybeAutoEat(agent_name: string, state?: any) {
        const st = state ?? this.states?.[agent_name];
        if (!st) return { ate: false };
        return await maybeAutoEat(this, agent_name, st, this._auto_eat_cooldowns);
    }
    async runCommand(agent_name: any, name: any, params: any = {}, { timeout_ms, _fill_checked = false, _reflex = false, _skip_prep = false, _skip_verify = false }: any = {}): Promise<any> {
        if (name === 'fillBlocks' && !_fill_checked) {
            const r = await this.fillBlocksSafe(agent_name ?? this.defaultAgentName(), params, { move_out: true });
            return { result: r.result ?? null, error: r.error ?? null };
        }
        if (typeof name !== 'string' || !name.trim())
            return { result: null, error: `Refusing to send a nameless command (would spam game chat). Got name=${JSON.stringify(name)}.` };
        const bad = findBadParam(params ?? {});
        if (bad)
            return { result: null, error: `Refusing to send "${name}": param ${bad} is null/undefined/NaN.` };
        const san = sanitizeCommandParams(name, params ?? {});
        if (san.error)
            return { result: null, error: san.error };
        params = san.params;
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { result: null, error: 'No agent to run the command on. Call start_bot first.' };
        if (!(await this._ensureConnected(3000)))
            return { result: null, error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        const effectiveTimeout = resolveCommandTimeout(name, params ?? {}, timeout_ms);
        let prepNote = '';
        if (name === 'collectBlocks' && !_skip_prep && !_reflex) {
            try { await this._maybeAutoEat(agent); } catch { }
            try {
                const prep = await ensureToolForCollect(this, agent, String(params?.type ?? ''), Number(params?.num ?? 1));
                if (!prep.ready && prep.block_requires_tool) {
                    return {
                        result: null,
                        error: `Cannot mine ${params?.type} without a ${prep.missing_tool}. Craft or equip ${prep.recommended_tool} first (not enough materials carried to auto-craft).`,
                    };
                }
                if (prep.auto_crafted) {
                    prepNote = ` [auto_crafted: ${prep.auto_crafted}]`;
                } else if (!prep.ready && prep.missing_tool) {
                    prepNote = ` [tool_warning: missing ${prep.missing_tool}, recommended ${prep.recommended_tool}]`;
                }
            } catch { }
        }
        let craftBefore: { counts?: Record<string, number>; error?: any } | null = null;
        if (name === 'craftRecipe' && !_skip_verify && !_reflex) {
            try { craftBefore = await this._inventoryCounts(agent); } catch { craftBefore = null; }
        }
        if (!_reflex) {
            this._touchActivity(agent);
            this.in_flight_commands[agent] = (this.in_flight_commands[agent] ?? 0) + 1;
        }
        let res: any;
        try {
            res = await this._emitAck('run-command', effectiveTimeout, agent, { from: 'MCP', name, params: params ?? {} });
            if (typeof res?.error === 'string' && /timed?\s*out/i.test(res.error) && name !== 'stop') {
                try {
                    await this._emitAck('run-command', 2000, agent, { from: 'MCP', name: 'stop', params: {} });
                } catch { }
            }
        }
        finally {
            if (!_reflex) {
                this.in_flight_commands[agent] = Math.max(0, (this.in_flight_commands[agent] ?? 1) - 1);
                this._touchActivity(agent);
            }
        }
        let outResult: any = res?.result ?? null;
        let outError: any = res?.error ?? null;
        if (!outError && (res?.interrupted || res?.timedout)) {
            const detail = typeof outResult === 'string' ? outResult.trim() : '';
            const reason = res?.timedout ? 'Action timed out' : 'Action interrupted';
            outError = detail ? `${reason}: ${detail}` : reason;
        }
        if (name === 'craftRecipe' && !outError && craftBefore && !craftBefore.error && craftBefore.counts) {
            try {
                const after = await this._inventoryCounts(agent);
                const recipe = String(params?.recipe_name ?? '');
                if (!after.error && after.counts && recipe) {
                    const beforeCount = craftBefore.counts[recipe] ?? 0;
                    const afterCount = after.counts[recipe] ?? 0;
                    const gained = afterCount - beforeCount;
                    if (gained <= 0) {
                        outError = `craftRecipe("${recipe}") failed: inventory count did not increase (before=${beforeCount}, after=${afterCount}). Raw: ${String(outResult ?? '').trim()}`;
                        outResult = null;
                    } else if (/undefined/i.test(String(outResult ?? ''))) {
                        outResult = `Crafted ${recipe}: +${gained} (now ${afterCount}).`;
                    }
                }
            } catch { }
        }
        if (!outError && prepNote && typeof outResult === 'string') {
            outResult = outResult + prepNote;
        }
        try {
            this.store?.recordCommand(agent, name, params ?? {}, !outError);
        }
        catch { }
        return { result: outResult, error: outError };
    }
    async sendChat(agent_name: any, message: any, from: any = 'MCP') {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { error: 'No agent to send chat to. Call start_bot first.' };
        if (!(await this._ensureConnected(3000)))
            return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        const text = String(message);
        if (this.env?.MCP_CHAT_CADENCE !== '0') {
            const gate = this.chat_cadence.check(agent, text);
            if (!gate.allow) {
                return { sent: false, skipped: true, reason: gate.reason, wait_ms: gate.waitMs ?? 0, agent };
            }
        }
        const res = await this.runCommand(agent, 'say', { message: text }, { _reflex: true });
        if (res?.error)
            return { error: res.error, agent };
        this._touchActivity(agent);
        this._pushInbox({ agent, to: agent, from, text, kind: 'chat_sent' });
        return { sent: true, agent, via: 'say', result: res?.result ?? null };
    }
    async getHistory(agent_name: any, options: any = {}) {
        const name = agent_name ?? this.defaultAgentName();
        if (!(await this._ensureConnected(3000)))
            return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        return await this._emitAck('get-history', 5000, name, options);
    }
    async setMode(agent_name: any, mode_name: any, on: any) {
        const name = agent_name ?? this.defaultAgentName();
        if (!(await this._ensureConnected(3000)))
            return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        return await this._emitAck('set-mode', 5000, name, mode_name, !!on);
    }
    _noteDisconnectReason(text: any) {
        const why = explainDisconnect(text);
        const prev = this._pending_disconnect;
        if (prev && Date.now() - prev.at < 3000) {
            if (/^disconnected: /.test(prev.reason) && !/^disconnected: /.test(why.reason))
                prev.reason = why.reason;
            return;
        }
        const p = this._pending_disconnect = { ...why, at: Date.now() };
        const t = setTimeout(() => {
            if (this._pending_disconnect !== p)
                return;
            this._pending_disconnect = null;
            const left = this.agents.filter((a: any) => !a.in_game).map((a: any) => a.name);
            this._pushEvent('bot_disconnected', left.length === 1 ? left[0] : (this._spawned_username ?? this.defaultAgentName()), { detail: p.reason, raw: p.raw, attribution: left.length === 1 ? 'status' : 'guess' });
        }, this.disconnect_orphan_ms ?? 6000);
        t.unref?.();
    }
    _takeDisconnectReason() {
        const p = this._pending_disconnect;
        if (!p || Date.now() - p.at > 15000)
            return null;
        this._pending_disconnect = null;
        return p;
    }
    _runningInfoPath() { return this.store?.dir ? path.join(path.dirname(this.store.dir), 'running.json') : null; }
    _writeRunningInfo(info: any) {
        const file = this._runningInfoPath();
        if (!file)
            return;
        try {
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileSync(file, JSON.stringify(info, null, 2));
        }
        catch (e: any) {
            this.log('could not write running.json:', e?.message ?? e);
        }
    }
    attachRunningLog() {
        if (this.child_info?.log_path)
            return { attached: false, reason: 'already tailing a log' };
        const file = this._runningInfoPath();
        if (!file || !existsSync(file))
            return { attached: false, reason: 'no running.json' };
        let info;
        try {
            info = JSON.parse(readFileSync(file, 'utf8'));
        }
        catch {
            return { attached: false, reason: 'unreadable running.json' };
        }
        if (Number(info?.mindserver_port) !== Number(this.mindserver_port))
            return { attached: false, reason: 'running.json is for another MindServer port' };
        if (!info.log_path || !existsSync(info.log_path))
            return { attached: false, reason: 'its log file is gone' };
        if (this._external_log_path === info.log_path)
            return { attached: false, reason: 'already tailing a log' };
        this._external_log_path = info.log_path;
        try {
            this._log_offset = statSync(info.log_path).size;
        }
        catch {
            this._log_offset = 0;
        }
        if (!this._spawned_username && info.username)
            this._spawned_username = info.username;
        this._ensureLogTimer();
        this.log('attached to running bots: tailing', info.log_path);
        return { attached: true, log_path: info.log_path };
    }
    _pushInbox(entry: any) {
        const item = { id: ++this._seq, at: new Date().toISOString(), read: false, ...entry };
        this.inbox.push(item);
        if (this.inbox.length > 500)
            this.inbox.splice(0, this.inbox.length - 500);
        return item;
    }
    _touchActivity(agent?: string | null) {
        const name = agent ?? this.defaultAgentName();
        if (name)
            this.last_activity_at[name] = Date.now();
    }
    _readSemanticFacts(agent?: string | null): any[] {
        const dataDir = this.store?.dir
            ? path.dirname(this.store.dir)
            : path.join(path.dirname(path.resolve(process.argv[1] ?? 'mcp/server.js')), 'data');
        return readSemanticFacts(dataDir, agent);
    }
    _nearestSavedPlace(agent?: string | null, pos?: any) {
        if (!agent || !pos) return null;
        return findNearestSavedPlace(this._readSemanticFacts(agent), pos, 8);
    }
    _buildIdleHint(agent?: string | null, state?: any) {
        let plans: any[] = [];
        if (agent) {
            try { plans = this._planStore(agent).list({ includeOps: false }); } catch { }
        }
        return buildIdleHint(plans, state);
    }
    _hasPendingUrgentEvents(agent?: string | null): boolean {
        return this._lifecycle_buffer.hasPendingUrgent(agent);
    }
    onScenarioChange(fn: (scenario: string, reason: string, agent: string) => void) {
        this.scenario_listeners.push(fn);
    }
    _wakeWaiters() {
        const waiters = this._chat_waiters.splice(0);
        for (const w of waiters) w();
    }
    _recordLifecycleEvent(type: any, agent: any, detail: any, at: string) {
        const key = String(agent ?? this.defaultAgentName() ?? '*');
        const normalized = this._lifecycle_buffer.record(type, key, detail, at);
        if (!normalized) return;
        if (URGENT_LIFECYCLE_EVENTS.has(normalized)) this._wakeWaiters();
    }
    _drainLifecycleEvents(agent?: string | null) {
        return this._lifecycle_buffer.drain(agent);
    }
    getRecentEvents(sinceSeq = 0, agent?: string | null) {
        return this._lifecycle_buffer.peekSince(sinceSeq, agent);
    }
    resetStaleRunningPlans(agent_name?: string | null, reason: string = 'bot_disconnected') {
        const names = new Set<string>();
        if (agent_name)
            names.add(agent_name);
        else {
            for (const a of this.agents) {
                if (a?.name)
                    names.add(a.name);
            }
            if (this._spawned_username)
                names.add(this._spawned_username);
            const def = this.defaultAgentName();
            if (def)
                names.add(def);
        }
        let total = 0;
        for (const n of names) {
            try {
                total += this._planStore(n).resetStaleRunningPlans(reason);
            }
            catch { }
        }
        return total;
    }
    _failRunningJobs(agent: string | null, reason: string) {
        let failed = 0;
        const ended = new Date().toISOString();
        for (const job of this.jobs.values()) {
            if (job.status !== 'running')
                continue;
            if (agent && job.agent !== agent)
                continue;
            if (job._watchdog) {
                clearTimeout(job._watchdog);
                job._watchdog = null;
            }
            job.status = 'error';
            job.error = reason;
            job.outcome = 'error';
            job.ended_at = ended;
            failed++;
        }
        this.resetStaleRunningPlans(agent, reason);
        return failed;
    }
    _pushEvent(type: any, agent: any, detail: any) {
        const ev = { type, agent, detail: detail ?? null, at: new Date().toISOString() };
        this.events.push(ev);
        if (this.events.length > 200)
            this.events.splice(0, this.events.length - 200);
        this._recordLifecycleEvent(type, agent, detail, ev.at);
        this.log(`[event] ${type} ${agent ?? ''} ${JSON.stringify(detail ?? '')}`.trim());
        for (const fn of this.event_listeners) {
            try {
                fn(ev);
            }
            catch (e: any) {
                this.log('event listener failed:', e?.message ?? e);
            }
        }
        return ev;
    }
    _ensureLogTimer() {
        if (this._log_timer)
            return;
        this._log_timer = setInterval(() => { try {
            this._pollSpawnLog();
        }
        catch { } }, this.log_poll_ms);
        this._log_timer.unref?.();
    }
    setChatWatch(on: any) {
        this.chat_watch = !!on;
        if (on)
            this._ensureLogTimer();
        return { chat_watch: this.chat_watch };
    }
    _pollSpawnLog() {
        const log_path = this.child_info?.log_path ?? this._external_log_path;
        if (!log_path)
            return 0;
        let text;
        try {
            const size = statSync(log_path).size;
            if (size < this._log_offset)
                this._log_offset = 0;
            if (size === this._log_offset)
                return 0;
            const buf = Buffer.alloc(size - this._log_offset);
            const fd = openSync(log_path, 'r');
            try {
                readSync(fd, buf, 0, buf.length, this._log_offset);
            }
            finally {
                closeSync(fd);
            }
            const end = buf.lastIndexOf(10);
            if (end < 0)
                return 0;
            text = buf.subarray(0, end + 1).toString('utf8');
            this._log_offset += end + 1;
        }
        catch {
            return 0;
        }
        let found = 0;
        const agent_names = new Set([...this.agents.map((a: any) => a.name), this._spawned_username].filter(Boolean));
        for (const raw of text.split('\n')) {
            const line = raw.replace(/\r$/, '');
            if (/^(?:Restarting agent(?:\.{3}|:\s*.*)?|Agent process restarted(?: for .*)?|Infinite action loop detected.*)$/i.test(line.trim())) {
                const target = [...agent_names].find((n: any) => line.includes(String(n))) ?? this._spawned_username ?? this.defaultAgentName() ?? null;
                const pending = this._pending_disconnect && Date.now() - this._pending_disconnect.at <= 15000;
                if (pending && target) {
                    const flush = this._disconnect_flushers.get(target);
                    if (flush) flush();
                    else {
                        const why = this._takeDisconnectReason();
                        if (why) {
                            this._disconnect_reported.set(target, Date.now());
                            this._pushEvent('bot_disconnected', target, { detail: why.reason, raw: why.raw });
                        }
                    }
                }
                const key = String(target);
                const now = Date.now();
                if (/^Agent process restarted/i.test(line.trim()) && now - (this._restart_seen.get(key) ?? -Infinity) < 120000) {
                    this._restart_seen.delete(key);
                    continue;
                }
                if (/^Restarting agent/i.test(line.trim())) this._restart_seen.set(key, now);
                this._failRunningJobs(target, 'bot_restarted');
                this._pushEvent('bot_restarted', target, { detail: line.trim().slice(0, 200) });
                found++;
                continue;
            }
            const pde = parsePlayerDeathLine(line);
            if (pde) {
                this._pushEvent('game_player_died', pde.agent, { player: pde.player, killer: pde.killer, message: pde.message, source: 'game' });
                found++;
                continue;
            }
            const bch = parseBlockChangeLine(line);
            if (bch) {
                this.block_changes.add(bch);
                continue;
            }
            const gev = parseGameEventLine(line);
            if (gev) {
                this._pushEvent(gev.type, gev.agent, { attacker: gev.by, by: gev.by, health: gev.health, message: gev.message, at: gev.at ?? null, from: gev.from ?? null, source: 'game' });
                if (gev.type === 'game_hurt')
                    this._maybeReactToGameHurt(gev.agent, gev);
                found++;
                continue;
            }
            const heard = parseChatInLine(line);
            if (heard) {
                if (this._routeChat(heard))
                    found++;
                continue;
            }
            const chat = parseChatLogLine(line);
            if (chat) {
                const non_player = ['system', 'MCP'].includes(chat.from) || agent_names.has(chat.from);
                if (!non_player)
                    continue;
                const key = `${chat.agent}|${chat.from}|${chat.text}`;
                if (Date.now() - (this._chat_last[key] ?? 0) < 4000)
                    continue;
                this._chat_last[key] = Date.now();
                this._pushInbox({ agent: chat.agent, from: chat.from, text: chat.text, channel: chat.from === 'system' ? 'system' : chat.from === 'MCP' ? 'mcp' : 'bot', routed_to: [chat.agent], kind: isNoiseText(chat.text, chat.from) ? 'noise' : 'message' });
                found++;
            }
            else if (/\[LoginGuard\]|Disconnected:/.test(line)) {
                this._noteDisconnectReason(line.replace(/.*?(\[LoginGuard\]|Disconnected:)\s*/, '').trim());
            }
        }
        return found;
    }
    _routeChat({ agent, channel, from, text }: any) {
        const now = Date.now();
        const kind = isNoiseText(text, from) ? 'noise' : 'player_chat';
        if (kind === 'player_chat' && this.socket?.connected) {
            this.socket.emit('mcp-ui-chat', { agent, from, text });
        }
        if (channel === 'public') {
            const key = `public|${from}|${text}`;
            const prev = this._public_recent.get(key);
            if (prev && now - prev.t < 4000) {
                if (!prev.item.heard_by.includes(agent))
                    prev.item.heard_by.push(agent);
                return false;
            }
            const in_game = this.agents.filter((a: any) => a.in_game).map((a: any) => a.name);
            const named = in_game.filter((n: any) => nameFuzzyMatch(text, n));
            const routed_to = named.length ? named : (in_game.length ? in_game : [agent]);
            const item = this._pushInbox({ agent: routed_to.length === 1 ? routed_to[0] : null, from, text, channel, routed_to, heard_by: [agent], addressed: named.length > 0, kind });
            this._public_recent.set(key, { t: now, item });
            for (const [k, v] of this._public_recent)
                if (now - v.t > 10000)
                    this._public_recent.delete(k);
            this._surfaceChat(item);
            return true;
        }
        const key = `whisper|${agent}|${from}|${text}`;
        if (now - (this._chat_last[key] ?? 0) < 4000)
            return false;
        this._chat_last[key] = now;
        const item = this._pushInbox({ agent, from, text, channel: 'whisper', routed_to: [agent], heard_by: [agent], addressed: true, kind });
        this._surfaceChat(item);
        return true;
    }
    _maybeReactToDamage(name: any, detail: any) {
        reactToDamage(this, name, detail);
    }
    _maybeReactToGameHurt(name: any, gev: any) {
        reactToGameHurt(this, name, gev);
    }
    _surfaceChat(entry: any) {
        if (entry.kind !== 'player_chat' || !entry.from)
            return;
        this._touchActivity(entry.agent);
        this._pushEvent('player_chat', entry.agent, { from: entry.from, text: entry.text, channel: entry.channel, routed_to: entry.routed_to, inbox_id: entry.id });
        for (const fn of this.chat_listeners) {
            try {
                fn(entry);
            }
            catch (e: any) {
                this.log('chat listener failed:', e?.message ?? e);
            }
        }
        const waiters = this._chat_waiters.splice(0);
        for (const w of waiters)
            w();
    }
    async waitForChat(agent_name: any, timeout_ms: any = 50000) {
        const pick = () => this.inbox.filter((i: any) => i.kind === 'player_chat' && !i.read
            && (!agent_name || i.agent === agent_name || (i.routed_to ?? []).includes(agent_name)));
        const deadline = Date.now() + Math.max(0, timeout_ms);
        try { this.attachRunningLog(); } catch { }
        this._ensureLogTimer();
        this._pollSpawnLog();
        const initialTarget = agent_name ?? this.defaultAgentName();
        let found = pick();
        if (!found.length) {
            while (!found.length && !this._hasPendingUrgentEvents(initialTarget) && Date.now() < deadline) {
                await new Promise((resolve: any) => {
                    const t = setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now())));
                    this._chat_waiters.push(() => { clearTimeout(t); resolve(); });
                });
                this._pollSpawnLog();
                found = pick();
            }
            if (!found.length) {
                this._pollSpawnLog();
                found = pick();
            }
        }
        for (const i of found)
            i.read = true;
        const unread = this.inbox.filter((i: any) => i.kind === 'player_chat' && !i.read).length;
        const targetAgent = agent_name ?? found[found.length - 1]?.agent ?? this.defaultAgentName();
        const agentState = targetAgent ? this.states[targetAgent] : null;
        const inGame = this.agents.some((a: any) => (!targetAgent || a.name === targetAgent) && a.in_game) || Boolean(agentState && !agentState.error);
        const players_nearby = agentState?.nearby?.playerPositions ?? [];
        const lastFrom = found.length ? found[found.length - 1].from : null;
        const speaker_pos = lastFrom ? (players_nearby.find((p: any) => p.name === lastFrom) ?? null) : null;
        const indoors = agentState && !agentState.error && agentState.surroundings ? Boolean(agentState.surroundings.indoors) : undefined;
        const recent_block_changes = targetAgent ? (this.block_changes?.recentStructured?.(targetAgent) ?? []) : [];
        const active_jobs = [...this.jobs.values()]
            .filter((j: any) => j.status === 'running' && (!targetAgent || j.agent === targetAgent))
            .map((j: any) => ({ id: j.id, name: j.name, status: j.status, started_at: j.started_at }));
        const events = this._drainLifecycleEvents(targetAgent);
        const wokenByEvent = found.length === 0 && events.some((ev: any) => URGENT_LIFECYCLE_EVENTS.has(ev.type));
        const timed_out = found.length === 0 && !wokenByEvent;
        const nearest_place = this._nearestSavedPlace(targetAgent, agentState?.gameplay?.position);
        if (wokenByEvent) {
            return buildUrgentChatPayload({ events, agentState, nearestPlace: nearest_place, unread });
        }
        const res: any = {
            messages: found,
            unread,
            timed_out,
        };
        if (timed_out && inGame)
            res.continue = true;
        if (events.length)
            res.events = events;
        if (speaker_pos)
            res.speaker_pos = speaker_pos;
        if (indoors !== undefined)
            res.indoors = indoors;
        if (nearest_place)
            res.nearest_place = nearest_place;
        if (recent_block_changes.length)
            res.recent_block_changes = recent_block_changes;
        if (active_jobs.length || !timed_out)
            res.active_jobs = active_jobs;
        if (!timed_out && players_nearby.length)
            res.players_nearby = players_nearby;
        if (timed_out && inGame && active_jobs.length === 0)
            res.idle_hint = this._buildIdleHint(targetAgent, agentState);
        return res;
    }
    getInbox(agent_name: any, { unread_only = false, include_noise = false }: any = {}) {
        this._pollSpawnLog();
        const items = this.inbox.filter((i: any) => (!agent_name || i.agent === agent_name || (i.to && i.to === agent_name) || (i.routed_to ?? []).includes(agent_name))
            && (include_noise || i.kind !== 'noise')
            && (!unread_only || !i.read));
        for (const i of items)
            i.read = true;
        return { messages: items, unread: this.inbox.filter((i: any) => !i.read && i.kind !== 'noise').length };
    }
    getEvents(agent_name: any, limit: any = 50) {
        this._pollSpawnLog();
        return { events: this.events.filter((e: any) => !agent_name || e.agent === agent_name).slice(-limit) };
    }
    startJob(agent_name: any, name: any, params: any = {}, { timeout_ms }: any = {}) {
        const effectiveTimeout = resolveCommandTimeout(name, params ?? {}, timeout_ms);
        const id = `job-${++this._seq}`;
        const agent = agent_name ?? this.defaultAgentName();
        this._touchActivity(agent);
        const job: any = { id, agent, name, params: params ?? {}, status: 'running', started_at: new Date().toISOString(), ended_at: null, result: null, error: null, outcome: null };
        this.jobs.set(id, job);
        const watchdog = effectiveTimeout > 0 ? setTimeout(() => {
            if (job.status === 'running') {
                job.status = 'error';
                job.error = 'job timed out (no ack from the bot)';
                job.outcome = 'unreached';
                job.ended_at = new Date().toISOString();
            }
        }, effectiveTimeout + 5000) : null;
        watchdog?.unref?.();
        job._watchdog = watchdog;
        this.runCommand(job.agent, name, job.params, { timeout_ms: effectiveTimeout }).then((res: any) => {
            if (watchdog) clearTimeout(watchdog);
            job._watchdog = null;
            if (job.status !== 'running')
                return;
            job.status = res.error ? 'error' : 'done';
            job.outcome = res.error ? 'error' : /not reach|unable to reach|pathfinding stopped|no path found|path not found/i.test(String(res.result ?? '')) ? 'unreached' : 'ok';
            job.result = res.result ?? null;
            job.error = res.error ?? null;
            job.ended_at = new Date().toISOString();
            this._touchActivity(job.agent);
        }).catch((e: any) => {
            if (watchdog) clearTimeout(watchdog);
            job._watchdog = null;
            if (job.status !== 'running')
                return;
            job.status = 'error';
            job.error = e?.message ?? String(e);
            job.outcome = 'error';
            job.ended_at = new Date().toISOString();
        });
        return this._publicJob(job);
    }
    _publicJob(job: any) {
        const { _watchdog, ...pub } = job;
        return pub;
    }
    _customJob(agent_name: any, name: any, params: any, fn: any) {
        const id = `job-${++this._seq}`;
        const agent = agent_name ?? this.defaultAgentName();
        this._touchActivity(agent);
        const job: any = { id, agent, name, params: params ?? {}, status: 'running', started_at: new Date().toISOString(), ended_at: null, result: null, error: null, outcome: null };
        this.jobs.set(id, job);
        Promise.resolve().then(() => fn(job)).then((result: any) => {
            if (job.status !== 'running')
                return;
            job.status = 'done';
            job.result = result ?? null;
            job.outcome = 'ok';
            job.ended_at = new Date().toISOString();
            this._touchActivity(job.agent);
        }).catch((e: any) => {
            if (job.status !== 'running')
                return;
            job.status = 'error';
            job.error = e?.message ?? String(e);
            job.outcome = 'error';
            job.ended_at = new Date().toISOString();
        });
        return this._publicJob(job);
    }
    jobStatus(id: any) { const job = this.jobs.get(id); return job ? this._publicJob(job) : { error: `No job "${id}".` }; }
    getJob(id?: any, agent_name?: any) { return id ? this.jobStatus(id) : this.listJobs(agent_name); }
    listJobs(agent_name: any) { return { jobs: [...this.jobs.values()].filter((j: any) => !agent_name || j.agent === agent_name).map((j: any) => this._publicJob(j)) }; }
    async cancelJob({ id, agent }: any = {}) {
        const targets = [];
        for (const job of this.jobs.values()) {
            if (job.status !== 'running')
                continue;
            if (id && job.id !== id)
                continue;
            if (agent && job.agent !== agent)
                continue;
            job.status = 'cancelled';
            job.outcome = 'cancelled';
            job.ended_at = new Date().toISOString();
            targets.push(job);
        }
        const agents = new Set(targets.map((j: any) => j.agent).filter(Boolean));
        if (!agents.size && agent)
            agents.add(agent);
        for (const a of agents) {
            try {
                await this.runCommand(a, 'stop', {}, { timeout_ms: 8000 });
            }
            catch { }
        }
        return { cancelled: targets.map((j: any) => ({ id: j.id, agent: j.agent, name: j.name })), count: targets.length };
    }
    startBuildHouseJob(agent_name: any, opts: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { error: 'No agent. Call start_bot first.' };
        return this._customJob(agent, 'build_house', opts, (job: any) => buildHouseByHand(this, agent, { ...opts, isCancelled: () => job.status === 'cancelled' }));
    }
    _planStore(agent: string): PlanStore {
        const dataDir = this.store?.dir ? path.dirname(this.store.dir) : path.join(path.dirname(path.resolve(process.argv[1] ?? 'mcp/server.js')), 'data');
        return new PlanStore({ bot: agent, dataDir });
    }
    savePlan(agent_name: any, input: any) {
        const agent = agent_name ?? this.defaultAgentName() ?? 'default';
        const store = this._planStore(agent);
        const plan = store.save({ id: input.id, name: input.name, ops: input.ops });
        return { agent, plan: { id: plan.id, name: plan.name, status: plan.status, progress: plan.progress, op_count: plan.ops.length } };
    }
    async takeScreenshot(agent_name: any, opts: any = {}) {
        return captureScreenshot(this, repo_root, agent_name, opts);
    }
    async inspectShelter(agent_name: any, opts: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { error: 'No agent. Call start_bot first.' };
        return inspectShelter(this, agent, opts ?? {});
    }
    listPlans(agent_name: any, opts: any = {}) {
        const agent = agent_name ?? this.defaultAgentName() ?? 'default';
        const store = this._planStore(agent);
        return { agent, plans: store.list({ includeOps: Boolean(opts?.include_ops) }) };
    }
    async executePlan(agent_name: any, planId: string, opts: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { error: 'No agent. Call start_bot first.' };
        const store = this._planStore(agent);
        return executePlan(this, agent, store, planId, opts);
    }
    startExecutePlanJob(agent_name: any, planId: string, opts: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { error: 'No agent. Call start_bot first.' };
        const store = this._planStore(agent);
        if (!store.get(planId))
            return { error: `No plan "${planId}".` };
        return this._customJob(agent, 'execute_plan', { plan_id: planId, ...opts }, (job: any) => executePlan(this, agent, store, planId, { ...opts, isCancelled: () => job.status !== 'running' }));
    }
    async breakBlock(agent_name: any, x: any, y: any, z: any, timeout_ms: any = 30000) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { broken: false, error: 'No agent. Call start_bot first.' };
        const ix = Math.floor(Number(x)), iy = Math.floor(Number(y)), iz = Math.floor(Number(z));
        const beforeRes = await this.runCommand(agent, 'blockAt', { x: ix, y: iy, z: iz }, { timeout_ms: 8000 });
        const block_before = /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(beforeRes.result ?? ''))?.[1] ?? null;
        const digRes = await this.runCommand(agent, 'placeBlockAt', { type: 'air', x: ix, y: iy, z: iz, pickup: true }, { timeout_ms });
        const afterRes = await this.runCommand(agent, 'blockAt', { x: ix, y: iy, z: iz }, { timeout_ms: 8000 });
        const block_after = /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(afterRes.result ?? ''))?.[1] ?? null;
        const isAir = (b: any) => b === 'air' || b === 'cave_air' || b === 'void_air';
        const broken = !digRes.error && (block_after !== null ? (isAir(block_after) || (block_before !== null && block_after !== block_before)) : /Broke \w+ at/i.test(String(digRes.result ?? '')));
        return { broken, pos: [ix, iy, iz], block_before, block_after, output: digRes.result ?? null, error: digRes.error ?? (broken ? null : 'block was not broken') };
    }
    async placeBlocks(agent_name: any, blocks: any[], replace: boolean = false, timeout_ms?: number) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { ok: false, placed: 0, skipped: 0, failed: 0, total: 0, error: 'No agent. Call start_bot first.' };
        if (!Array.isArray(blocks) || blocks.length === 0) return { ok: false, placed: 0, skipped: 0, failed: 0, total: 0, error: 'blocks must be a non-empty array.' };
        const res = await this.runCommand(
            agent,
            'placeBlocks',
            { blocks: JSON.stringify(blocks), replace: Boolean(replace) },
            timeout_ms === undefined ? {} : { timeout_ms },
        );
        const text = String(res.result ?? '');
        const placed = Number(/placed=(\d+)/.exec(text)?.[1] ?? 0);
        const skipped = Number(/skipped=(\d+)/.exec(text)?.[1] ?? 0);
        const failed = Number(/failed=(\d+)/.exec(text)?.[1] ?? 0);
        const interrupted = /interrupted=true/.test(text);
        const ok = !res.error && (placed > 0 || (failed === 0 && skipped > 0));
        return { ok, placed, skipped, failed, total: blocks.length, interrupted, output: res.result ?? null, error: res.error ?? null };
    }
    async breakBlocks(agent_name: any, blocks: any[], timeout_ms?: number) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { ok: false, broken: 0, skipped: 0, failed: 0, total: 0, error: 'No agent. Call start_bot first.' };
        if (!Array.isArray(blocks) || blocks.length === 0) return { ok: false, broken: 0, skipped: 0, failed: 0, total: 0, error: 'blocks must be a non-empty array.' };
        const res = await this.runCommand(
            agent,
            'breakBlocks',
            { blocks: JSON.stringify(blocks) },
            timeout_ms === undefined ? {} : { timeout_ms },
        );
        const text = String(res.result ?? '');
        const broken = Number(/broken=(\d+)/.exec(text)?.[1] ?? 0);
        const skipped = Number(/skipped=(\d+)/.exec(text)?.[1] ?? 0);
        const failed = Number(/failed=(\d+)/.exec(text)?.[1] ?? 0);
        const interrupted = /interrupted=true/.test(text);
        const ok = !res.error && (broken > 0 || (failed === 0 && skipped > 0));
        return { ok, broken, skipped, failed, total: blocks.length, interrupted, output: res.result ?? null, error: res.error ?? null };
    }
    async _probeBlockName(agent: string, bx: number, by: number, bz: number): Promise<string | null> {
        try {
            const r = await this.runCommand(agent, 'blockAt', { x: bx, y: by, z: bz }, { timeout_ms: 4000 });
            return /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(r?.result ?? ''))?.[1] ?? null;
        }
        catch {
            return null;
        }
    }
    async _pickWalkableSpot(agent: string, ix: number, iy: number, iz: number): Promise<[number, number, number]> {
        const isAir = (b: string | null) => b === 'air' || b === 'cave_air' || b === 'void_air';
        const isFloor = (b: string | null) => b !== null && !isAir(b) && b !== 'water' && b !== 'lava';
        const targetFeet = await this._probeBlockName(agent, ix, iy, iz);
        if (targetFeet === null)
            return [ix, iy, iz];
        const targetHead = await this._probeBlockName(agent, ix, iy + 1, iz);
        if (isAir(targetFeet) && (targetHead === null || isAir(targetHead)))
            return [ix, iy, iz];
        const candidates: Array<[number, number, number]> = [
            [ix + 1, iy, iz], [ix - 1, iy, iz], [ix, iy, iz + 1], [ix, iy, iz - 1],
            [ix + 1, iy, iz + 1], [ix + 1, iy, iz - 1], [ix - 1, iy, iz + 1], [ix - 1, iy, iz - 1],
            [ix, iy + 1, iz],
        ];
        let fallback: [number, number, number] | null = null;
        for (const [cx, cy, cz] of candidates) {
            const f = await this._probeBlockName(agent, cx, cy, cz);
            if (!isAir(f))
                continue;
            const h = await this._probeBlockName(agent, cx, cy + 1, cz);
            if (h !== null && !isAir(h))
                continue;
            const fl = await this._probeBlockName(agent, cx, cy - 1, cz);
            if (isFloor(fl))
                return [cx, cy, cz];
            if (!fallback)
                fallback = [cx, cy, cz];
        }
        return fallback ?? [ix, iy, iz];
    }
    async enterBuilding(agent_name: any, x: any, y: any, z: any, timeout_ms: any = 30000, opts: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { entered: false, reason: 'no_agent', error: 'No agent. Call start_bot first.' };
        const ix = Math.floor(Number(x)), iy = Math.floor(Number(y)), iz = Math.floor(Number(z));
        const no_dig = opts?.no_dig !== false;
        const standing_target = await this._pickWalkableSpot(agent, ix, iy, iz);
        const t0 = Date.now();
        const moveRes = await this.runCommand(agent, 'goTo', { target: { block_loc: standing_target }, closeness: 0, no_dig }, { timeout_ms });
        const st = await this.getState(agent, 1500);
        const p = st && !st.error ? st.gameplay?.position : null;
        const pos = p ? [Number(p.x.toFixed(1)), Number(p.y.toFixed(1)), Number(p.z.toFixed(1))] : null;
        const distance = p ? Number(Math.hypot(p.x - standing_target[0], p.z - standing_target[2]).toFixed(2)) : null;
        const indoors = Boolean(st && !st.error && (st.indoors || st.surroundings?.indoors));
        const rawChanges = this.block_changes?.recent?.(agent, Date.now(), 'broken') ?? [];
        const brokenDuring = rawChanges.filter((c: any) => c.t >= t0);
        const recent_block_changes = this.block_changes?.recentStructured?.(agent) ?? [];
        const outStr = String(moveRes.result ?? '');
        const usedDestructive = /destructive movements|found destructive path/i.test(outStr);
        const noNonDestructive = /no non-destructive path found/i.test(outStr);
        const brokeBlocks = brokenDuring.length > 0;
        const entered = !moveRes.error && !usedDestructive && !noNonDestructive && !brokeBlocks && indoors && distance !== null && distance <= 2.5;
        let reason: string | undefined;
        if (!entered) {
            if (brokeBlocks) reason = 'blocks_broken_during_entry';
            else if (usedDestructive) reason = 'destructive_path_used';
            else if (noNonDestructive) reason = 'no_non_destructive_path';
            else if (moveRes.error) reason = 'command_error';
            else if (!indoors) reason = 'not_indoors';
            else reason = 'too_far_from_target';
        }
        return {
            entered,
            indoors,
            pos,
            target: [ix, iy, iz],
            standing_target,
            distance,
            ...(reason ? { reason } : {}),
            ...(recent_block_changes.length ? { recent_block_changes } : {}),
            output: moveRes.result ?? null,
            error: moveRes.error ?? null,
        };
    }
    runParallel(items: any) {
        if (!Array.isArray(items) || !items.length)
            return { error: 'run_parallel needs a non-empty items array.' };
        const emitted_at = new Date().toISOString();
        const jobs = items.map((item: any) => this.startJob(item.agent, item.name, item.params ?? {}, item.timeout_ms !== undefined ? { timeout_ms: item.timeout_ms } : {}));
        return { emitted_at, jobs };
    }
    async messageBot(from_agent: any, recipient: any, message: any, interrupt: any = false) {
        const from = from_agent ?? this.defaultAgentName();
        if (!from)
            return { error: 'No sending bot. Call start_bot first.' };
        const res = await this.runCommand(from, 'messageBot', { recipient, message: String(message), interrupt: !!interrupt });
        if (res.error)
            return { error: res.error };
        const targets = recipient === '*' ? this.agents.filter((a: any) => a.name !== from).map((a: any) => a.name) : [recipient];
        for (const to of targets) {
            this._pushInbox({ agent: to, to, from, text: String(message), kind: 'bot_message' });
            try {
                this.store?.addEvent(to, 'bot_message', { from, message: String(message) });
            }
            catch { }
        }
        return { sent: true, from, to: recipient, result: res.result };
    }
    async _waitFreshState(name: any, timeout_ms: any = 3000) {
        const deadline = Date.now() + timeout_ms;
        while (Date.now() < deadline) {
            const at = this._state_at[name];
            if (at && Date.now() - at < 2000 && this.states[name]?.gameplay?.position)
                return true;
            await sleep(120);
        }
        const at = this._state_at[name];
        return !!(at && Date.now() - at < 2000 && this.states[name]?.gameplay?.position);
    }
    _boxOccupants(x1: any, y1: any, z1: any, x2: any, y2: any, z2: any) {
        const [min_x, max_x] = [Math.min(x1, x2), Math.max(x1, x2)];
        const [min_y, max_y] = [Math.min(y1, y2), Math.max(y1, y2)];
        const [min_z, max_z] = [Math.min(z1, z2), Math.max(z1, z2)];
        const inside = [];
        for (const [name, state] of Object.entries(this.states)) {
            const p = state?.gameplay?.position;
            if (!p)
                continue;
            const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
            const hit = (lo: any, hi: any, a: any, b: any) => Math.floor(a) <= hi && Math.floor(b) >= lo;
            if (hit(min_x, max_x, p.x - 0.3, p.x + 0.3) && hit(min_z, max_z, p.z - 0.3, p.z + 0.3) && hit(min_y, max_y, p.y - 1, p.y + 1.8))
                inside.push({ name, position: { x: fx, y: fy, z: fz } });
        }
        return inside;
    }
    async fillBlocksSafe(agent_name: any, params: any, { move_out = false }: any = {}) {
        const { x1, y1, z1, x2, y2, z2 } = params ?? {};
        for (const [k, v] of Object.entries({ x1, y1, z1, x2, y2, z2 }))
            if (!Number.isInteger(v))
                return { error: `fill_blocks_safe needs integer ${k}, got ${JSON.stringify(v)}.` };
        const names = new Set(this.agents.filter((a: any) => a.in_game).map((a: any) => a.name));
        if (agent_name)
            names.add(agent_name);
        for (const n of names) {
            if (!(await this._waitFreshState(n, 3000)))
                return { error: `Refusing fill: cannot confirm where ${n} is right now (no state <2s old).`, occupants: [] };
        }
        let occupants = this._boxOccupants(x1, y1, z1, x2, y2, z2);
        if (occupants.length) {
            if (!move_out)
                return { error: `Refusing fill: bot(s) inside the box (${occupants.map((o: any) => o.name).join(', ')}). Call with move_out:true to walk them out first.`, occupants };
            const [min_x, max_x] = [Math.min(x1, x2), Math.max(x1, x2)];
            const [min_z, max_z] = [Math.min(z1, z2), Math.max(z1, z2)];
            for (const occ of occupants) {
                const { x, y, z } = occ.position;
                const cands = [[min_x - 3, y, z], [max_x + 3, y, z], [x, y, min_z - 3], [x, y, max_z + 3]]
                    .sort((a: any, b: any) => Math.hypot(a[0] - x, a[2] - z) - Math.hypot(b[0] - x, b[2] - z));
                const [tx, ty, tz] = cands[0]!;
                const moved = await this.runCommand(occ.name, 'goTo', { target: { block_loc: [tx, ty, tz] }, closeness: 0 }, { timeout_ms: 30000 });
                if (moved.error)
                    return { error: `Could not move ${occ.name} out of the fill box: ${moved.error}`, occupants };
            }
            await sleep(400);
            for (const occ of occupants)
                await this._waitFreshState(occ.name, 3000);
            occupants = this._boxOccupants(x1, y1, z1, x2, y2, z2);
            if (occupants.length)
                return { error: `Still occupied after moving out: ${occupants.map((o: any) => o.name).join(', ')}. Fill refused.`, occupants };
        }
        const res = await this.runCommand(agent_name, 'fillBlocks', params, { _fill_checked: true });
        return { filled: !res.error, moved_out: !!move_out, result: res.result, error: res.error };
    }
    async _inventoryCounts(agent_name: any) {
        const res = await this.runCommand(agent_name, 'inventory', {}, { timeout_ms: 15000 });
        if (res.error)
            return { error: res.error };
        return { counts: parseInventoryText(res.result) };
    }
    async collectVerified(agent_name: any, type: any, num: any) {
        const agent = agent_name ?? this.defaultAgentName();
        const before: any = await this._inventoryCounts(agent);
        if (before.error)
            return { error: before.error };
        const res = await this.runCommand(agent, 'collectBlocks', { type, num }, { timeout_ms: 180000 });
        const after = await this._inventoryCounts(agent);
        const gained = after.error ? null : (after.counts?.[type] ?? 0) - (before.counts[type] ?? 0);
        return { agent, type, requested: num, before: before.counts[type] ?? 0, after: after.counts?.[type] ?? null, gained, exact: gained === num, ok: gained !== null && gained >= num && !res.error, result: res.result, error: res.error ?? after.error ?? null };
    }
    async _scanRegion(agent: any, box: any, depth: any = 0): Promise<any> {
        const res = await this.runCommand(agent, 'scanBlocks', box, { timeout_ms: 20000 });
        if (res.error)
            return { results: [], errors: [res.error] };
        const parsed = parseScanBlocks(res.result);
        if (parsed.layers)
            return { results: [parsed], errors: [] };
        const w = box.x2 - box.x1 + 1, d = box.z2 - box.z1 + 1;
        if (depth > 8 || (w === 1 && d === 1))
            return { results: [], errors: [parsed.error ?? 'scan failed'] };
        const halves = w >= d
            ? [{ ...box, x2: box.x1 + Math.floor(w / 2) - 1 }, { ...box, x1: box.x1 + Math.floor(w / 2) }]
            : [{ ...box, z2: box.z1 + Math.floor(d / 2) - 1 }, { ...box, z1: box.z1 + Math.floor(d / 2) }];
        const results = [], errors = [];
        for (const half of halves) {
            const sub = await this._scanRegion(agent, half, depth + 1);
            results.push(...sub.results);
            errors.push(...sub.errors);
        }
        return { results, errors };
    }
    async getVision(agent_name: any, { radius = 6, half_height = 18 }: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { error: 'No bot named. Call start_bot first.' };
        radius = Math.max(2, Math.min(12, Math.floor(radius)));
        half_height = Math.max(4, Math.min(32, Math.floor(half_height)));
        const state = await this.getState(agent, 3000);
        if (state?.error)
            return { error: state.error };
        const pos = state.gameplay.position;
        const cx = Math.floor(pos.x), cy = Math.floor(pos.y), cz = Math.floor(pos.z);
        const band = scanBandHeight(radius);
        const results = [], errors = [];
        for (let y1 = cy - half_height; y1 <= cy + half_height; y1 += band) {
            const y2 = Math.min(cy + half_height, y1 + band - 1);
            const scanned = await this._scanRegion(agent, { x1: cx - radius, y1, z1: cz - radius, x2: cx + radius, y2, z2: cz + radius });
            results.push(...scanned.results);
            errors.push(...scanned.errors);
        }
        if (!results.length)
            return { error: `Vision scan failed: ${errors.join('; ') || 'no bands returned'}`, agent, position: pos };
        const layers = mergeLayers(results);
        const profile = surfaceProfile(layers, { x1: cx - radius, z1: cz - radius, x2: cx + radius, z2: cz + radius });
        const below_res = await this.runCommand(agent, 'blockAt', { x: cx, y: cy - 1, z: cz }, { timeout_ms: 10000 });
        const below_direct = /Block at \([^)]*\): (\w+)/.exec(below_res.result ?? '')?.[1] ?? null;
        const ci = radius;
        return {
            agent, position: pos,
            under_feet: { block_below: below_direct, from_state: state.surroundings?.below ?? null, agree: below_direct && state.surroundings?.below ? below_direct === state.surroundings.below : null, at_legs: state.surroundings?.legs ?? null, at_head: state.surroundings?.head ?? null },
            surface: {
                verdict: profile.verdict, range: profile.range ?? null, min_y: profile.min_y ?? null, max_y: profile.max_y ?? null,
                mean_y: profile.mean_y ?? null, max_adjacent_step: profile.max_adjacent_step ?? null,
                top_block_at_center: profile.topBlocks?.[ci]?.[ci] ?? null, partial: errors.length > 0,
                heights: profile.heights, heightmap: heightmapRows(profile), reason: profile.reason ?? null,
            },
            scanned: { radius, half_height, bands: results.length, errors },
        };
    }
    async buildHouse(agent_name: any, opts: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { built: false, error: 'No agent. Call start_bot first.' };
        return buildHouseByHand(this, agent, opts);
    }
    async runBuildPlan(agent_name: any, plan: any) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { error: 'No bot named. Call start_bot first.' };
        if (!Array.isArray(plan?.steps) || !plan.steps.length)
            return { error: 'build_plan needs a non-empty steps array.' };
        try {
            this.store?.setTask(agent, { title: plan.title ?? 'build plan', goal: plan.goal ?? null, steps: plan.steps.map((s: any) => s.label) });
        }
        catch { }
        const report = [];
        for (let i = 0; i < plan.steps.length; i++) {
            const step = plan.steps[i];
            if (!step?.run?.name) {
                report.push({ label: step?.label ?? `(step ${i})`, status: 'failed', detail: 'missing run.name' });
                return { ok: false, failed_at: i, steps: report };
            }
            const res = await this.runCommand(agent, step.run.name, step.run.params ?? {}, { timeout_ms: step.timeout_ms ?? 180000 });
            if (res.error) {
                report.push({ label: step.label, status: 'failed', detail: `command error: ${res.error}` });
                return { ok: false, failed_at: i, steps: report };
            }
            let verified = false;
            let detail = 'no check (unverified)';
            if (step.check && !['block_at', 'scan_count'].includes(step.check.type)) {
                report.push({ label: step.label, status: 'failed', detail: `unknown check type "${step.check.type}"` });
                return { ok: false, failed_at: i, steps: report };
            }
            if (step.check?.type === 'block_at') {
                verified = true;
                const r = await this.runCommand(agent, 'blockAt', { x: step.check.x, y: step.check.y, z: step.check.z }, { timeout_ms: 10000 });
                const got = /Block at \([^)]*\): (\w+)/.exec(r.result ?? '')?.[1] ?? null;
                detail = `blockAt(${step.check.x},${step.check.y},${step.check.z})=${got}, expected ${step.check.expect}`;
                if (got !== step.check.expect) {
                    report.push({ label: step.label, status: 'failed', detail });
                    return { ok: false, failed_at: i, steps: report };
                }
            }
            else if (step.check?.type === 'scan_count') {
                verified = true;
                const r = await this.runCommand(agent, 'scanBlocks', step.check.box, { timeout_ms: 20000 });
                const parsed = parseScanBlocks(r.result);
                const got = parsed.counts?.[step.check.expect_block] ?? 0;
                detail = `scan_count ${step.check.expect_block}=${got}, expected >= ${step.check.min ?? 1}`;
                if (r.error || got < (step.check.min ?? 1)) {
                    report.push({ label: step.label, status: 'failed', detail: `${detail}${r.error ? ` (${r.error})` : ''}` });
                    return { ok: false, failed_at: i, steps: report };
                }
            }
            if (verified) {
                try {
                    this.store?.completeStep(agent, i, detail);
                }
                catch { }
            }
            report.push({ label: step.label, status: verified ? 'ok' : 'unverified', detail });
        }
        const unverified = report.filter((s: any) => s.status === 'unverified').length;
        return { ok: unverified === 0, unverified, steps: report };
    }
    async equipBestWeapon(agent_name: any) {
        const agent = agent_name ?? this.defaultAgentName();
        const inv: any = await this._inventoryCounts(agent);
        if (inv.error)
            return { error: inv.error };
        const priority = ['netherite_sword', 'diamond_sword', 'iron_sword', 'golden_sword', 'stone_sword', 'wooden_sword', 'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe', 'bow', 'crossbow'];
        const weapon = priority.find((w: any) => inv.counts[w] > 0) ?? null;
        if (!weapon)
            return { equipped: null, note: 'no weapon in inventory (fists only)' };
        const res = await this.runCommand(agent, 'equip', { item_name: weapon }, { timeout_ms: 15000 });
        return res.error ? { equipped: null, error: res.error } : { equipped: weapon };
    }
    async guardPlayer(agent_name: any, player: any) {
        const agent = agent_name ?? this.defaultAgentName();
        const weapon = await this.equipBestWeapon(agent);
        await this.setMode(agent, 'self_defense', true);
        await this.setMode(agent, 'aggression', true);
        await this.setMode(agent, 'self_preservation', true);
        const job = this.startJob(agent, 'follow', { target: { player }, seconds: -1 });
        return { agent, guarding: player, weapon, follow_job: job.id, honest_limit: 'modes react to enemies near the BOT; follow keeps it near the player.' };
    }
    async hardenBot(agent_name: any) {
        const agent = agent_name ?? this.defaultAgentName();
        const out: Record<string, any> = {};
        for (const mode of ['self_preservation', 'self_defense']) {
            const r = await this.setMode(agent, mode, true);
            out[mode] = r?.error ?? 'on';
        }
        return { agent, modes: out };
    }
    async fleeFrom(agent_name: any, threat: any, opts: { distance?: number; _reflex?: boolean } = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        const isReflex = Boolean(opts?._reflex);
        const cached = this.states?.[agent];
        const state = (cached && !cached.error && cached.gameplay?.position) ? cached : await this.getState(agent, 1500);
        if (state?.error || !state?.gameplay?.position)
            return { error: state?.error ?? 'No position available for flee_from' };
        let threat_pos = threat && [threat.x, threat.y, threat.z].every((v: any) => Number.isFinite(v)) ? threat : null;
        if (!threat_pos && threat?.player) {
            const near = (state.nearby?.playerPositions ?? []).find((p: any) => p?.name === threat.player);
            if (near && Array.isArray(near.pos) && near.pos.length >= 3) {
                threat_pos = { x: Number(near.pos[0]), y: Number(near.pos[1]), z: Number(near.pos[2]) };
            } else if (near?.position && Number.isFinite(near.position.x)) {
                threat_pos = { x: Number(near.position.x), y: Number(near.position.y), z: Number(near.position.z) };
            }
        }
        if (!threat_pos && threat?.player) {
            const r = await this.runCommand(agent, 'locate', { target: { player: threat.player } }, { timeout_ms: 4000, _reflex: isReflex });
            const m = /\((-?\d+), (-?\d+), (-?\d+)\)/.exec(r.result ?? '');
            if (m)
                threat_pos = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
        }
        if (!threat_pos)
            return { error: 'flee_from needs threat {x,y,z} or {player}' };
        const distance = typeof opts?.distance === 'number' && Number.isFinite(opts.distance) ? opts.distance : 6;
        const candidates = await findSafeFleeCandidates(this, agent, state.gameplay.position, threat_pos, distance);
        let lastTarget: { x: number; y: number; z: number } | null = null;
        let lastError: string | null = null;
        for (const target of candidates) {
            lastTarget = target;
            const res = await this.runCommand(
                agent,
                'goTo',
                { target: { block_loc: [target.x, target.y, target.z] }, closeness: 0, no_dig: true },
                { timeout_ms: 8000, _reflex: isReflex },
            );
            if (!res.error) {
                return { agent, threat: threat_pos, flee_to: target, moved: true, error: null };
            }
            lastError = res.error;
        }
        const fallback = await this.runCommand(agent, 'moveAway', { distance: Math.min(3, Math.max(2, Math.round(distance / 2))) }, { timeout_ms: 5000, _reflex: isReflex });
        if (!fallback.error) {
            return { agent, threat: threat_pos, flee_to: lastTarget, moved: true, fallback: 'moveAway', error: null };
        }
        return { agent, threat: threat_pos, flee_to: lastTarget, moved: false, error: lastError ?? fallback.error };
    }
    startWander(agent_name: any, { radius = 8, seconds = 60 }: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        this._wander_stop?.delete(agent);
        return this._customJob(agent, 'wander', { radius, seconds }, async () => {
            const first = await this.getState(agent, 2500);
            const start = first?.gameplay?.position ?? null;
            const r = Math.min(Math.max(Math.round(radius), 3), 32), s = Math.min(Math.max(Math.round(seconds), 5), 600);
            const res = await this.runCommand(agent, 'wander', { seconds: s, radius: r }, { timeout_ms: (s + 20) * 1000 });
            const end = (await this.getState(agent, 1500))?.gameplay?.position ?? null;
            return { start, end, result: res.result, error: res.error, stopped: this._wander_stop?.has(agent) ?? false };
        });
    }
    startDance(agent_name: any, { seconds = 20, style = 'mix' }: any = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        this._wander_stop?.delete(agent);
        return this._customJob(agent, 'dance', { seconds, style }, async () => {
            const s = Math.min(Math.max(Math.round(seconds), 2), 120);
            const res = await this.runCommand(agent, 'dance', { seconds: s, style }, { timeout_ms: (s + 15) * 1000 });
            return { result: res.result, error: res.error, stopped: this._wander_stop?.has(agent) ?? false };
        });
    }
    async stopWander(agent_name: any) {
        const agent = agent_name ?? this.defaultAgentName();
        (this._wander_stop ??= new Set()).add(agent);
        const res = await this.runCommand(agent, 'stop', {}, { timeout_ms: 10000 });
        return { agent, stopped: true, result: res.result, error: res.error };
    }
    setIdleWander(agent_name: any, on: any) {
        if (!this.store)
            return { error: 'Bot memory store is not configured in this bridge.' };
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent)
            return { error: 'No bot named. Call start_bot first.' };
        try {
            this.store.setMeta(agent, 'idle_wander', !!on);
        }
        catch (e: any) {
            return { error: e.message };
        }
        if (on)
            this._ensureIdleTimer();
        return { agent, idle_wander: !!on };
    }
    _ensureIdleTimer() {
        if (this._idle_timer)
            return;
        this._idle_timer = setInterval(() => {
            try {
                for (const [name, state] of Object.entries(this.states)) {
                    if (!state?.gameplay || state.action?.kind !== 'idle')
                        continue;
                    if (!this.store?.get(name)?.meta?.idle_wander)
                        continue;
                    const busy = [...this.jobs.values()].some((j: any) => j.agent === name && j.status === 'running' && ['wander', 'dance'].includes(j.name));
                    if (!busy)
                        this.startWander(name, { seconds: 25 });
                }
            }
            catch { }
        }, 2000);
        this._idle_timer.unref?.();
    }
    async fightMatch(agent_a: any, agent_b: any, { timeout_ms = 45000 }: any = {}) {
        const a = agent_a, b = agent_b;
        if (!a || !b || a === b)
            return { error: 'fight_match needs two different bots.' };
        const pre_hp = { a: this.states[a]?.gameplay?.health ?? null, b: this.states[b]?.gameplay?.health ?? null };
        const wa = await this.equipBestWeapon(a).catch(() => ({}));
        const wb = await this.equipBestWeapon(b).catch(() => ({}));
        await this.setMode(a, 'self_defense', true);
        await this.setMode(b, 'self_defense', true);
        const approach: any = this.runParallel([
            { agent: a, name: 'goTo', params: { target: { player: b }, closeness: 3 }, timeout_ms: 45000 },
            { agent: b, name: 'goTo', params: { target: { player: a }, closeness: 3 }, timeout_ms: 45000 },
        ]);
        const approach_deadline = Date.now() + 40000;
        while (approach.jobs.some((j: any) => j.status === 'running') && Date.now() < approach_deadline) {
            const pa = this.states[a]?.gameplay?.position, pb = this.states[b]?.gameplay?.position;
            if (pa && pb && Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z) < 4)
                break;
            await sleep(400);
        }
        if (approach.jobs.some((j: any) => j.status === 'running'))
            await Promise.all([a, b].map((who: any) => this.runCommand(who, 'stop', {}, { timeout_ms: 8000 }).catch(() => { })));
        let launched: any = this.runParallel([
            { agent: a, name: 'attack', params: { target: { player: b } }, timeout_ms: timeout_ms + 10000 },
            { agent: b, name: 'attack', params: { target: { player: a } }, timeout_ms: timeout_ms + 10000 },
        ]);
        const t0 = Date.now();
        const samples = [];
        let first_damage: { a: number | null; b: number | null } = { a: null, b: null };
        let start_hp = { a: pre_hp.a > 0 ? pre_hp.a : null, b: pre_hp.b > 0 ? pre_hp.b : null };
        let min_hp = { a: Infinity, b: Infinity };
        let seen_pos = { a: false, b: false }, died = { a: false, b: false };
        while (Date.now() - t0 < timeout_ms) {
            const [sa, sb] = [this.states[a], this.states[b]];
            const ha = sa?.gameplay?.health, hb = sb?.gameplay?.health;
            if (typeof ha === 'number' && typeof hb === 'number') {
                if (ha > 0) {
                    seen_pos.a = true;
                    start_hp.a ??= ha;
                }
                if (hb > 0) {
                    seen_pos.b = true;
                    start_hp.b ??= hb;
                }
                if (seen_pos.a)
                    min_hp.a = Math.min(min_hp.a, ha);
                if (seen_pos.b)
                    min_hp.b = Math.min(min_hp.b, hb);
                if (seen_pos.a && ha <= 0)
                    died.a = true;
                if (seen_pos.b && hb <= 0)
                    died.b = true;
                const t = Date.now() - t0;
                if (first_damage.a === null && start_hp.a !== null && ha < start_hp.a)
                    first_damage.a = t;
                if (first_damage.b === null && start_hp.b !== null && hb < start_hp.b)
                    first_damage.b = t;
                samples.push({ t, a_hp: ha, b_hp: hb, a_pos: sa.gameplay.position ?? null, b_pos: sb.gameplay.position ?? null, a_action: sa.action?.current ?? null, b_action: sb.action?.current ?? null });
                if (died.a || died.b)
                    break;
            }
            if (launched.jobs.every((j: any) => j.status !== 'running')) {
                if (Date.now() - t0 > timeout_ms - 2000)
                    break;
                launched = this.runParallel([
                    { agent: a, name: 'attack', params: { target: { player: b } }, timeout_ms: timeout_ms + 10000 },
                    { agent: b, name: 'attack', params: { target: { player: a } }, timeout_ms: timeout_ms + 10000 },
                ]);
            }
            await sleep(400);
        }
        const both_damaged = min_hp.a < (start_hp.a ?? Infinity) && min_hp.b < (start_hp.b ?? Infinity);
        const concurrent = both_damaged && first_damage.a !== null && first_damage.b !== null && Math.abs(first_damage.a - first_damage.b) < 1500;
        await Promise.all([a, b].map((who: any) => this.runCommand(who, 'stop', {}, { timeout_ms: 8000 }).catch(() => { })));
        const report = {
            a, b, weapons: { a: (wa as any).equipped ?? null, b: (wb as any).equipped ?? null }, launched_at: launched.emitted_at,
            approach_outcomes: approach.jobs.map((j: any) => j.outcome ?? j.status),
            start_hp, min_hp: { a: min_hp.a === Infinity ? null : min_hp.a, b: min_hp.b === Infinity ? null : min_hp.b },
            first_damage_ms: first_damage, both_damaged, concurrent_damage: concurrent,
            winner: died.a ? b : died.b ? a : null,
            samples: samples.slice(0, 200), sample_count: samples.length,
            honest_limit: 'knockback: compare a_pos/b_pos between samples around first damage (positions included per sample)',
        };
        try {
            this.store?.addEvent(a, 'fight_match', { opponent: b, concurrent });
            this.store?.addEvent(b, 'fight_match', { opponent: a, concurrent });
        }
        catch { }
        return report;
    }
    getProfilePersonality(agent_name?: string | null): BotProfilePersonality | null {
        const name = agent_name ?? this.defaultAgentName() ?? this._spawned_username ?? null;
        return loadProfilePersonality(repo_root, name);
    }
    _savedProfile(name: any) {
        if (!this.store || !name)
            return null;
        try {
            return this.store.get(name);
        }
        catch {
            return null;
        }
    }
    getBotMemory(agent_name: any, opts: any = {}) {
        if (!this.store)
            return { error: 'Bot memory store is not configured in this bridge.' };
        const name = agent_name ?? this.defaultAgentName();
        if (!name)
            return { error: 'No bot named. Call start_bot first.' };
        try {
            const record = this.store.get(name);
            if (opts?.full)
                return { agent: name, memory: record };
            const notes = Array.isArray(record.memory) ? record.memory : [];
            const evs = Array.isArray(record.events) ? record.events : [];
            const compact: any = {
                schema: record.schema,
                name: record.name,
                personality: record.personality,
                currentTask: record.currentTask,
                memory: notes.slice(-10),
                meta: record.meta,
                lastCommand: record.lastCommand,
                events: evs.slice(-10),
                createdAt: record.createdAt,
                updatedAt: record.updatedAt,
            };
            if (notes.length > 10)
                compact.memory_total = notes.length;
            if (evs.length > 10)
                compact.events_total = evs.length;
            return { agent: name, memory: compact };
        }
        catch (e: any) {
            return { error: e.message };
        }
    }
    setBotTask(agent_name: any, task: any) {
        if (!this.store)
            return { error: 'Bot memory store is not configured in this bridge.' };
        const name = agent_name ?? this.defaultAgentName();
        if (!name)
            return { error: 'No bot named. Call start_bot first.' };
        try {
            const record = task?.clear ? this.store.clearTask(name) : this.store.setTask(name, task);
            return { agent: name, current_task: record.currentTask };
        }
        catch (e: any) {
            return { error: e.message };
        }
    }
    completeBotStep(agent_name: any, step: any, note: any) {
        if (!this.store)
            return { error: 'Bot memory store is not configured in this bridge.' };
        const name = agent_name ?? this.defaultAgentName();
        if (!name)
            return { error: 'No bot named. Call start_bot first.' };
        try {
            return { agent: name, current_task: this.store.completeStep(name, step, note).currentTask };
        }
        catch (e: any) {
            return { error: e.message };
        }
    }
    setBotProfile(agent_name: any, personality: any, note: any) {
        if (!this.store)
            return { error: 'Bot memory store is not configured in this bridge.' };
        const name = agent_name ?? this.defaultAgentName();
        if (!name)
            return { error: 'No bot named. Call start_bot first.' };
        try {
            return { agent: name, memory: this.store.setProfile(name, { personality, note }) };
        }
        catch (e: any) {
            return { error: e.message };
        }
    }
    _stopped_agents = new Set<string>();
    _all_stopped = false;
    _applyStopped(list: any) {
        const arr = Array.isArray(list) ? list : [];
        return arr.map((a: any) => (this._all_stopped || this._stopped_agents.has(a?.name)) ? { ...a, in_game: false, status: 'offline' } : a);
    }
    _markStopped(name: any = null) {
        if (name)
            this._stopped_agents.add(name);
        else
            this._all_stopped = true;
        this.agents = (this.agents ?? []).map((a: any) => (!name || a.name === name) ? { ...a, in_game: false, status: 'offline' } : a);
        for (const n of Object.keys(this.states ?? {})) {
            if (!name || n === name)
                delete this.states[n];
        }
    }
    async stopAgent(agent_name: any) {
        const name = agent_name ?? this.defaultAgentName();
        if (!name)
            return { error: 'No bot named to stop.' };
        if (!(await this._ensureConnected(3000)))
            return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        this.socket.emit('stop-agent', name);
        this._markStopped(name);
        try {
            this.store?.addEvent(name, 'stopped', {});
        }
        catch { }
        return { status: 'stopped', agent: name };
    }
    _compactBotOutput(maxLines: number = 15, maxChars: number = 1200) {
        const tail = this.bot_output.slice(-maxLines);
        const kept: any[] = [];
        let used = 0;
        for (let i = tail.length - 1; i >= 0; i--) {
            const entry = tail[i];
            const msg = String(entry?.message ?? '');
            const remaining = maxChars - used;
            if (remaining <= 0)
                break;
            if (msg.length > remaining) {
                if (kept.length === 0)
                    kept.unshift({ ...entry, message: msg.slice(-remaining) });
                break;
            }
            kept.unshift(entry);
            used += msg.length;
        }
        return kept;
    }
    uiUrl(): string {
        return 'http://localhost:' + this.mindserver_port;
    }
    status(opts: any = {}) {
        const full = Boolean(opts?.full_log);
        return {
            mindserver_port: this.mindserver_port,
            ui_url: this.uiUrl(),
            mindserver_connected: !!this.socket?.connected,
            spawned_by_mcp: !!this.child,
            pid: this.child?.pid ?? null,
            agents: this._applyStopped(this.agents),
            in_game: this._applyStopped(this.agents).some((a: any) => a.in_game),
            socket_connected: !!this.socket?.connected && this._applyStopped(this.agents).some((a: any) => a.in_game),
            default_agent: this.defaultAgentName(),
            child_info: this.child_info,
            recent_bot_output: full ? this.bot_output.slice(-20) : this._compactBotOutput(15, 1200),
            inbox_unread: this.inbox.filter((i: any) => !i.read && i.kind !== 'noise').length,
            chat_watch: this.chat_watch,
            recent_events: full ? this.events.slice(-20) : this.events.slice(-10),
            running_jobs: [...this.jobs.values()].filter((j: any) => j.status === 'running').length,
        };
    }
    _agentInGame(name: any) {
        return this.agents.some((a: any) => a.name === name && a.in_game) || !!this.states[name]?.gameplay;
    }
    async _waitForAgent(name: any, timeout_ms: any) {
        const deadline = Date.now() + timeout_ms;
        while (Date.now() < deadline) {
            if (this.child && this.child.exitCode !== null)
                return false;
            if (this._agentInGame(name))
                return true;
            await sleep(250);
        }
        return this._agentInGame(name);
    }
    _spawnBot({ host, port, username, auth, minecraft_version }: any) {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-mcp-'));
        const profile_path = path.join(dir, `${username}.json`);
        const log_path = path.join(dir, 'main.log');
        writeFileSync(profile_path, JSON.stringify({
            name: username,
            model: { api: 'mock' },
        }, null, 4));
        const settings = {
            profiles: [profile_path],
            mindserver_port: this.mindserver_port,
            host,
            port,
            auth,
            minecraft_version: minecraft_version ?? 'auto',
            init_message: '',
            load_memory: false,
            render_bot_view: true,
            allow_vision: false,
            narrate_behavior: false,
        };
        const log_fd = openSync(log_path, 'w');
        const node_path = resolveBotNode(process.execPath, process.version, this.env);
        const keep_alive = this.env.MCP_KEEP_BOT_RUNNING === '1';
        const preload = fileURLToPath(new URL('../runtime/preload.js', import.meta.url));
        const runtimeEnv: Record<string, string> = existsSync(preload) ? {
            MINDCRAFT_MCP_ROOT: repo_root,
            NODE_OPTIONS: [this.env.NODE_OPTIONS, '--import=' + JSON.stringify(pathToFileURL(preload).href)].filter(Boolean).join(' '),
        } : {};
        const child = spawn(node_path, ['main.js'], {
            cwd: repo_root,
            env: { ...this.env, ...runtimeEnv, SETTINGS_JSON: JSON.stringify(settings) },
            stdio: ['ignore', log_fd, log_fd],
            windowsHide: true,
            detached: keep_alive,
        });
        closeSync(log_fd);
        if (keep_alive)
            child.unref();
        child.on('exit', (code: any) => {
            this.log(`main.js exited with code ${code}; log at ${log_path}`);
            this._failRunningJobs(username, 'bot_disconnected');
            if (this.child === child) {
                this.child = null;
            }
        });
        this.child = child;
        this.child_info = { log_path, profile_path, dir, node_path };
        this._spawned_username = username;
        this._log_offset = 0;
        this._ensureLogTimer();
        this._writeRunningInfo({ mindserver_port: this.mindserver_port, log_path, main_pid: child.pid, mcp_pid: process.pid, username, at: new Date().toISOString() });
        this.log(`spawned main.js (pid ${child.pid}, node ${node_path}) for ${username} at ${host}:${port}, log at ${log_path}`);
        return child;
    }
    _readLogTail(lines: any = 20) {
        try {
            return readFileSync(this.child_info.log_path, 'utf8').split('\n').slice(-lines).join('\n');
        }
        catch {
            return '(no log)';
        }
    }
    _fatalSpawnError(host: any, port: any) {
        const tail = this._readLogTail(80);
        if (tail.includes('ERR_INTERNAL_ASSERTION')) {
            return `The bot crashed loading native modules under ${process.version} (ERR_INTERNAL_ASSERTION). `
                + `MindCraft's native deps (gl/canvas) are built for Node 20 (ABI 115), not Node ${Number.parseInt(process.version.replace(/^v/, ''), 10)}. `
                + `Launch the MCP server with Node v20.18.1 (see mcp/README.md) or set MINDCRAFT_NODE_EXE to a Node 20 node.exe.\nLast output:\n${tail}`;
        }
        if (tail.includes(`ECONNREFUSED ${host}:${port}`) || tail.includes('Agent process exited too quickly')) {
            return `The bot could not reach Minecraft at ${host}:${port} (connection refused / agent exited too quickly). `
                + `Is the world open to LAN at exactly that address? Re-open Esc > Open to LAN, copy the new host:port, and call start_bot again.\nLast output:\n${tail}`;
        }
        return null;
    }
    async startBot(input: any = {}) {
        const resolved = resolveStartInput(input, this.env);
        if (!resolved.ok)
            return 'needs_input' in resolved ? { status: 'needs_input', needs_input: resolved.needs_input } : { status: 'error', error: resolved.error };
        const { host, port, username } = resolved;
        this._all_stopped = false;
        this._stopped_agents.delete(username);
        let already_up = false;
        try {
            await this.connect(1500);
            already_up = true;
        }
        catch {
            already_up = false;
            this.socket?.disconnect?.();
            this.socket = null;
        }
        if (already_up) {
            try { this.attachRunningLog(); } catch { }
            const agents = await this.listAgents();
            const existing = agents.find((a: any) => a.name === username);
            if (existing) {
                if (!existing.in_game)
                    this.socket.emit('start-agent', username);
                if (await this._waitForAgent(username, 30000)) {
                    try {
                        this.store?.addEvent(username, 'started', { reused: true });
                    }
                    catch { }
                    this.resetStaleRunningPlans(username, 'interrupted');
                    const personality = this.getProfilePersonality(username);
                    return { status: 'running', reused: true, username, host, port, auth: resolved.auth, ...(personality ? { personality } : {}), ...(input?.include_profile ? { saved_profile: this._savedProfile(username) } : {}) };
                }
                return { status: 'error', error: `${username} is registered but did not join the game. Call bot_status to check.` };
            }
            if (agents.length) {
                const created = await this._emitAck('create-agent', 30000, {
                    profile: { name: username, model: { api: 'mock' } },
                    host, port, auth: resolved.auth,
                    minecraft_version: resolved.minecraft_version ?? 'auto',
                    load_memory: false, init_message: '', render_bot_view: true, allow_vision: false, narrate_behavior: false,
                });
                if (created?.error)
                    return { status: 'error', error: `create-agent for ${username} failed: ${created.error}` };
                if (created && created.success === false)
                    return { status: 'error', error: `create-agent for ${username} failed: ${created.error ?? 'unknown error'}` };
                if (await this._waitForAgent(username, 45000)) {
                    try {
                        this.store?.addEvent(username, 'started', { created: true });
                    }
                    catch { }
                    this.resetStaleRunningPlans(username, 'interrupted');
                    const personality = this.getProfilePersonality(username);
                    return { status: 'running', reused: false, created: true, username, host, port, auth: resolved.auth, ...(personality ? { personality } : {}), ...(input?.include_profile ? { saved_profile: this._savedProfile(username) } : {}) };
                }
                return { status: 'error', error: `${username} was created but did not join the game. Call bot_status to check.` };
            }
            return { status: 'error', error: `A MindServer is already running on port ${this.mindserver_port} but has no agents. Stop it (or start main.js) before calling start_bot.` };
        }
        const child = this._spawnBot(resolved);
        const deadline = Date.now() + this.spawn_timeout_ms;
        while (Date.now() < deadline) {
            if (child.exitCode !== null)
                return { status: 'error', error: `The bot process exited before joining (code ${child.exitCode}). Is the Minecraft world open to LAN at ${host}:${port}?\nLast output:\n${this._readLogTail()}` };
            const fatal = this._fatalSpawnError(host, port);
            if (fatal) {
                this._killChildTree(child);
                if (this.child === child)
                    this.child = null;
                return { status: 'error', error: fatal };
            }
            try {
                await this.connect(2000);
                if (this._agentInGame(username)) {
                    const settleDeadline = Date.now() + 1200;
                    while (Date.now() < settleDeadline) {
                        if (child.exitCode !== null)
                            return { status: 'error', error: `The bot process exited right after joining (code ${child.exitCode}).\nLast output:\n${this._readLogTail()}` };
                        const postFatal = this._fatalSpawnError(host, port);
                        if (postFatal) {
                            this._killChildTree(child);
                            if (this.child === child)
                                this.child = null;
                            return { status: 'error', error: postFatal };
                        }
                        if (!this._agentInGame(username))
                            return { status: 'error', error: `${username} disconnected immediately after joining.\nLast output:\n${this._readLogTail()}` };
                        await sleep(200);
                    }
                    try {
                        this.store?.addEvent(username, 'started', { reused: false });
                    }
                    catch { }
                    this.resetStaleRunningPlans(username, 'interrupted');
                    const personality = this.getProfilePersonality(username);
                    return { status: 'running', reused: false, username, host, port, auth: resolved.auth, pid: child.pid, ...(personality ? { personality } : {}), ...(input?.include_profile ? { saved_profile: this._savedProfile(username) } : {}) };
                }
            }
            catch { }
            await sleep(400);
        }
        return { status: 'error', error: `The bot did not join within ${this.spawn_timeout_ms / 1000}s. Is the Minecraft world open to LAN at ${host}:${port}?\nLast output:\n${this._readLogTail()}` };
    }
    _killChildTree(child: any) {
        if (!child || child.exitCode !== null)
            return;
        if (process.platform === 'win32') {
            try {
                execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore', windowsHide: true });
                return;
            }
            catch { }
        }
        try {
            child.kill('SIGTERM');
        }
        catch { }
        setTimeout(() => { try {
            if (child.exitCode === null)
                child.kill('SIGKILL');
        }
        catch { } }, 3000).unref?.();
    }
    async stopBot() {
        const spawned = this.child;
        if (spawned) {
            this._killChildTree(spawned);
            const deadline = Date.now() + 8000;
            while (spawned.exitCode === null && Date.now() < deadline)
                await sleep(200);
            if (spawned.exitCode === null)
                this._killChildTree(spawned);
            if (this.child === spawned)
                this.child = null;
            this.socket?.disconnect?.();
            this.socket = null;
            this._markStopped();
            return { status: 'stopped', mode: 'spawned', note: 'The bot process started by this MCP server was stopped.' };
        }
        if (this.socket?.connected) {
            const name = this.defaultAgentName();
            if (name)
                this.socket.emit('stop-agent', name);
            this._markStopped(name);
            return { status: 'stopped', mode: 'agent-only', agent: name, note: 'The agent was stopped. Its MindServer (started outside this MCP server) is still running.' };
        }
        return { status: 'not-running', note: 'No bot was started by this MCP server and no MindServer is reachable.' };
    }
    async close() {
        if (this.child && this.env.MCP_KEEP_BOT_RUNNING !== '1')
            await this.stopBot();
        this.socket?.disconnect?.();
        this.socket = null;
    }
}

