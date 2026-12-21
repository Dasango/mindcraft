// The bridge between this MCP server and a running MindCraft MindServer.
//
// No model of its own: the caller (an MCP host agent) is the brain. The bridge talks to
// the MindServer over the same socket.io events the web page uses (send-message,
// run-command, get-commands, get-agent-statuses, listen-to-agents), and can spawn/stop
// `node main.js` itself with the keyless mock model when no MindServer is already up.
// Existing repo code is only imported, never modified.

import { spawn, execSync } from 'child_process';
import { existsSync, statSync, openSync, closeSync, readSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { io } from 'socket.io-client';
import { BotStore } from './store.js';
import { parseBlockChangeLine, RecentBlockChanges } from './world_events.js';
import { buildHouse as buildHouseByHand } from './builder.js';
import {
    parseChatLogLine, parseChatInLine, parseGameEventLine, parsePlayerDeathLine, isNoiseText, decodeDisconnectReason, explainDisconnect, healthTransition,
    parseScanBlocks, mergeLayers, surfaceProfile, heightmapRows,
    scanBandHeight, wanderTarget, fleeTarget, inventoryPickupDelta,
} from './live.js';

export { parseScanBlocks, surfaceProfile } from './live.js';

/** "- oak_log: 4" lines of !inventory -> {oak_log: 4}. */
export function parseInventoryText(text) {
    const counts = {};
    for (const m of String(text ?? '').matchAll(/^- (\w+): (\d+)$/gm)) counts[m[1]] = Number(m[2]);
    return counts;
}

function lev(a, b) {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 0; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return dp[a.length][b.length];
}

/** Does the message name this bot (exact token, or a typo within edit distance 2)? */
function nameFuzzyMatch(text, name) {
    const words = String(text ?? '').toLowerCase().split(/[^a-z0-9_]+/i).filter(Boolean);
    const n = String(name).toLowerCase();
    // edit distance 1 only: 2 made "best" match "beto"
    return words.some(w => w === n || (w.length >= 4 && n.length >= 4 && lev(w, n) <= 1));
}

function findBadParam(value, path = '') {
    if (value === null || value === undefined || (typeof value === 'number' && Number.isNaN(value))) return path || '(root)';
    if (Array.isArray(value)) for (let i = 0; i < value.length; i++) { const f = findBadParam(value[i], `${path}[${i}]`); if (f) return f; }
    else if (typeof value === 'object') for (const [k, v] of Object.entries(value)) { const f = findBadParam(v, path ? `${path}.${k}` : k); if (f) return f; }
    return null;
}

const repo_root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export const DEFAULT_USERNAME = 'andy';

// MindCraft's native deps (gl/canvas) are built for Node 20 (NODE_MODULE_VERSION 115).
// Under Node 22/24 they fail to load and Node masks it as ERR_INTERNAL_ASSERTION.
export const REQUIRED_NODE_MAJOR = 20;

// Long actions block their tool call by design, but with no bound the MCP host's own
// request timeout (~60s in OpenCode) fires first and the caller sees a bare timeout.
// 55s returns a named error instead; pass timeout_ms: 0 to wait indefinitely.
export const DEFAULT_COMMAND_TIMEOUT_MS = 55000;

/** Bot node: current execPath if it is Node 20; else MINDCRAFT_NODE_EXE; else the known portable Node 20.18.1 on Windows; else current (fail-fast names the real cause). */
export function resolveBotNode(currentExecPath, nodeVersion, env = {}, exists = existsSync) {
    const major = Number.parseInt(String(nodeVersion).replace(/^v/, ''), 10);
    if (major === REQUIRED_NODE_MAJOR) return currentExecPath;
    const candidates = [
        env.MINDCRAFT_NODE_EXE,
        process.platform === 'win32' ? path.join(os.homedir(), '.local', 'node-v20.18.1-win-x64', 'node.exe') : undefined,
    ].filter(Boolean);
    for (const candidate of candidates) {
        try { if (exists(candidate)) return candidate; } catch { /* keep looking */ }
    }
    return currentExecPath;
}

const isValidPort = (port) => Number.isInteger(port) && port >= 1 && port <= 65535;

/** Parses "host:port". A missing or bad port is reported, never filled in with a guess. */
export function parseLanAddress(address) {
    if (typeof address !== 'string' || address.trim() === '')
        return { error: 'The LAN address is empty. Ask the user for the Minecraft LAN address.' };
    let text = address.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const colon = text.lastIndexOf(':');
    if (colon === -1)
        return { host: text, error: `The LAN address "${text}" has no port. Ask the user for the port shown with it (host:port).` };
    const host = text.slice(0, colon).trim();
    const port_text = text.slice(colon + 1).trim();
    if (!host)
        return { error: 'The LAN address has no host. Ask the user for the address shown on the "Open to LAN" screen.' };
    const port = Number(port_text);
    if (!isValidPort(port))
        return { host, error: `The LAN address "${address.trim()}" does not carry a usable port. Ask the user for the full host:port address from the "Open to LAN" screen.` };
    return { host, port };
}

/** Minecraft (offline) names: 3-16 letters, digits and underscores. */
export function validateUsername(name) {
    return typeof name === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(name);
}

const needsInput = (missing, question) => ({ ok: false, needs_input: { missing, question } });

/**
 * Resolves start_bot arguments without ever guessing a network address.
 * Precedence: explicit params, then lan_address, then env from the MCP config
 * (MINECRAFT_HOST / MINECRAFT_PORT / MINDCRAFT_USERNAME — all user-provided),
 * then the default username. Anything still missing comes back as needs_input,
 * with a question for the calling agent to relay to the user.
 */
export function resolveStartInput(input = {}, env = {}) {
    const auth = input.auth ?? 'offline';
    if (auth !== 'offline' && auth !== 'microsoft')
        return { ok: false, error: `Unknown auth "${auth}". Use "offline" (default, LAN worlds) or "microsoft".` };

    let host = typeof input.host === 'string' && input.host.trim() ? input.host.trim() : undefined;
    let port = input.port;

    if (input.lan_address !== undefined && input.lan_address !== null && String(input.lan_address).trim() !== '') {
        const parsed = parseLanAddress(String(input.lan_address));
        if (parsed.error) {
            if (parsed.host && /port/i.test(parsed.error) && port === undefined)
                return needsInput(['port'], `The LAN address "${input.lan_address}" has a host but no port. Ask the user for the port shown on the Minecraft "Open to LAN" screen (the address looks like host:port, for example 192.168.1.42:55916), then call start_bot again with it as lan_address.`);
            return needsInput(['lan_address'], `That is not a usable LAN address. Ask the user for the address shown on the Minecraft "Open to LAN" screen, in host:port form (for example 192.168.1.42:55916), then call start_bot again with it as lan_address. Do not guess an address.`);
        }
        host ??= parsed.host;
        port ??= parsed.port;
    }

    if (!host && env.MINECRAFT_HOST) host = String(env.MINECRAFT_HOST).trim();
    if (port === undefined && env.MINECRAFT_PORT !== undefined && env.MINECRAFT_PORT !== '')
        port = Number(env.MINECRAFT_PORT);

    if (!host && (port === undefined || port === null))
        return needsInput(['lan_address'], 'No Minecraft LAN address was provided. Ask the user for the address shown on the Minecraft "Open to LAN" screen, in host:port form (for example 192.168.1.42:55916), then call start_bot again with it as lan_address. Do not guess an address or a port.');
    if (!host)
        return needsInput(['lan_address'], 'No Minecraft host was provided. Ask the user for the address shown on the Minecraft "Open to LAN" screen (host:port, for example 192.168.1.42:55916), then call start_bot again with it as lan_address.');
    if (port === undefined || port === null || !isValidPort(Number(port)))
        return needsInput(['port'], `No usable port was provided for host ${host}. Ask the user for the port shown on the Minecraft "Open to LAN" screen (the address looks like host:port, for example 192.168.1.42:55916), then call start_bot again with lan_address "${host}:<port>". Do not guess a port.`);
    port = Number(port);

    let username = input.username ?? undefined;
    if (username === undefined && auth === 'microsoft') {
        if (env.MINDCRAFT_USERNAME) username = String(env.MINDCRAFT_USERNAME);
        else
            return needsInput(['username'], 'With Microsoft auth the bot name must exactly match the Minecraft account name, so it cannot be chosen for you. Ask the user for the exact Minecraft username of the account the bot should join with, then call start_bot again with it as username.');
    }
    username ??= env.MINDCRAFT_USERNAME ?? DEFAULT_USERNAME;
    username = String(username).trim();
    if (!validateUsername(username))
        return { ok: false, error: `Invalid username "${username}". Minecraft names are 3-16 characters of letters, digits and underscores.` };

    return {
        ok: true,
        host,
        port,
        username,
        auth,
        minecraft_version: input.minecraft_version ?? 'auto',
    };
}

// (T31, T32) Clamp bounded command params and reject invalid craft requests before sending to Mindcraft.
const INVALID_GENERIC_ITEMS = new Set(['planks', 'blanks', 'wood', 'log', 'logs', 'stone_brick', 'door', 'pickaxe', 'axe', 'shovel', 'sword']);
export function sanitizeCommandParams(name, params = {}) {
    const clean = { ...(params ?? {}) };
    if (typeof clean.closeness === 'number' && Number.isFinite(clean.closeness)) clean.closeness = Math.max(0, clean.closeness);
    if (typeof clean.search_range === 'number' && Number.isFinite(clean.search_range)) clean.search_range = Math.max(0, clean.search_range);
    if (typeof clean.distance === 'number' && Number.isFinite(clean.distance)) clean.distance = Math.max(0, clean.distance);
    if (name === 'wander') {
        if (typeof clean.radius === 'number' && Number.isFinite(clean.radius)) clean.radius = Math.max(3, Math.min(32, Math.round(clean.radius)));
        if (typeof clean.seconds === 'number' && Number.isFinite(clean.seconds)) clean.seconds = Math.max(5, Math.min(600, Math.round(clean.seconds)));
    } else if (name === 'dance') {
        if (typeof clean.seconds === 'number' && Number.isFinite(clean.seconds)) clean.seconds = Math.max(2, Math.min(120, Math.round(clean.seconds)));
    } else if (name === 'collectBlocks') {
        if (typeof clean.num === 'number' && Number.isFinite(clean.num)) clean.num = Math.max(1, Math.min(256, Math.round(clean.num)));
    } else if (name === 'craftRecipe') {
        if (typeof clean.num === 'number' && Number.isFinite(clean.num)) {
            if (clean.num <= 0) return { error: 'Refusing craftRecipe with num <= 0.' };
            clean.num = Math.min(64, Math.round(clean.num));
        }
        if (typeof clean.recipe_name === 'string') {
            const rn = clean.recipe_name.trim().toLowerCase();
            if (!rn || INVALID_GENERIC_ITEMS.has(rn) || !/^[a-z0-9_]+$/.test(rn))
                return { error: "Invalid recipe_name " + JSON.stringify(clean.recipe_name) + ": use a specific Minecraft item name (e.g. oak_planks, furnace)." };
            clean.recipe_name = rn;
        }
    }
    return { params: clean };
}
export class MindServerBridge {
    /**
     * @param {object} [options] mindserverPort, socketFactory (tests), env, log, spawnTimeoutMs
     */
    constructor(options = {}) {
        this.mindserver_port = options.mindserverPort ?? 8080;
        this.env = options.env ?? process.env;
        this.log = options.log ?? ((...args) => console.error('[mindcraft-mcp]', ...args));
        this.spawn_timeout_ms = options.spawnTimeoutMs ?? 90000;
        this._socket_factory = options.socketFactory ?? ((url, opts) => io(url, { reconnection: false, ...opts }));
        this.socket = null;
        this.agents = [];       // last agents-status broadcast: [{name, in_game, ...}]
        this.states = {};       // last state-update per agent, from listen-to-agents
        this.bot_output = [];   // ring buffer of 'bot-output' (what the bot said/printed), newest last
        this.child = null;      // the main.js process this bridge spawned, if any
        this.child_info = null; // {log_path, profile_path, dir}
        this.store = options.store ?? (options.storeDir ? new BotStore(options.storeDir) : null);
        this.inbox = [];
        this.events = [];
        this.jobs = new Map();
        this._seq = 0;
        this._prev_states = {};
        this._state_at = {};
        this._dead_latched = new Set();
        this._log_offset = 0;
        this._log_timer = null;
        this._external_log_path = options.logPath ?? null;
        this._spawned_username = null;
        this._chat_last = {};
        this.chat_listeners = [];
        this.event_listeners = [];       // in-process subscribers to bot events (the brain loop, T22)        // in-process subscribers to player chat (the brain loop, T21)
        this.block_changes = new RecentBlockChanges({ max: 15, ttl_ms: 30000 });   // (T48) zero-token ring buffer of nearby block changes
        this.log_poll_ms = options.logPollMs ?? 250; // chat latency: how often the bot log is tailed
        this._chat_waiters = [];          // wait_for_chat callers woken by new player chat
        this._public_recent = new Map(); // "public|from|text" -> {t, item}: one inbox entry per public message
        this._chat_busy = new Set();
        this._wander_stop = new Set();
        this._idle_timer = null;
        // Built-in chat watcher: this MCP server is its own long-lived process, so IT polls
        // the bot log and reacts in game to player chat. No external script to remember.
        // On by default in production (server.js main always sets a storeDir).
        this.chat_watch = options.chatWatch ?? !!options.storeDir;
        if (this._external_log_path) this._ensureLogTimer();
    }

    _createSocket() {
        const socket = this._socket_factory(`http://localhost:${this.mindserver_port}`, { reconnection: false });
        socket.on('agents-status', (agents) => {
            const next = Array.isArray(agents) ? agents : [];
            for (const a of this.agents) {
                const now_a = next.find(x => x.name === a.name);
                if (a.in_game && (!now_a || !now_a.in_game)) {
                    // (T03) the reason comes from the agent's log line; this status update knows WHICH bot left
                    // the log line may still be on its way: give it a moment (the log is polled)
                    const t = setTimeout(() => {
                        const why = this._takeDisconnectReason();
                        this._pushEvent('bot_disconnected', a.name, why ? { detail: why.reason, raw: why.raw } : { detail: 'left the game (no reason in the log)' });
                    }, this.disconnect_wait_ms ?? 2500);
                    t.unref?.();
                }
            }
            this.agents = next;
        });
        socket.on('state-update', (states) => {
            if (!states || typeof states !== 'object') return;
            for (const [name, state] of Object.entries(states)) {
                if (state?.gameplay) this._state_at[name] = Date.now();
                if (state?.gameplay?.health > 0) this._dead_latched.delete(name);
                const transitions = healthTransition(this._prev_states[name], state);
                const picked = inventoryPickupDelta(this._prev_states[name], state);
                if (picked) this._pushEvent('bot_pickup', name, { items: picked });
                if (state?.gameplay) this._prev_states[name] = state;
                for (const t of transitions) {
                    if (t.type === 'bot_died') {
                        if (this._dead_latched.has(name)) continue;
                        this._dead_latched.add(name);
                        try { this.store?.addEvent(name, 'bot_died', t.detail); } catch { /* ignore */ }
                    }
                    this._pushEvent(t.type, name, t.detail);
                    if (t.type === 'bot_damaged') this._maybeReactToDamage(name, t.detail);
                }
            }
            this.states = states;
        });
        // The MindServer rebroadcasts agent chat/print output as 'bot-output'; without this
        // listener in-game chat died in the bot log and never reached the MCP host.
        socket.on('bot-output', (agentName, message) => {
            this.bot_output.push({ agent: agentName, message: String(message), at: new Date().toISOString() });
            if (this.bot_output.length > 200) this.bot_output.splice(0, this.bot_output.length - 200);
            const text = String(message ?? '');
            const chatM = /^([A-Za-z0-9_]{3,16}):\s+(.*)$/.exec(text.trim());
            const kind = isNoiseText(text, null) ? 'noise' : chatM && chatM[1] !== agentName ? 'chat' : 'bot';
            this._pushInbox({ agent: agentName, from: chatM && chatM[1] !== agentName ? chatM[1] : agentName, text: chatM && chatM[1] !== agentName ? chatM[2] : text, kind });
            this.log(`[bot-output] ${agentName}: ${message}`);
        });
        socket.on('connect', () => socket.emit('listen-to-agents'));
        socket.on('disconnect', () => { if (this.socket === socket) this.socket = null; });
        this.socket = socket;
        return socket;
    }

    async _readySocket(timeout_ms = 3000) {
        const socket = this.socket ?? this._createSocket();
        if (socket.connected) return socket;
        await new Promise((resolve, reject) => {
            // A socket that failed to connect with reconnection off is dead for good:
            // drop it so the next attempt creates a fresh one instead of waiting on it.
            const fail = (err) => {
                clearTimeout(timer);
                try { socket.disconnect(); } catch { /* already gone */ }
                if (this.socket === socket) this.socket = null;
                reject(err instanceof Error ? err : new Error(String(err)));
            };
            const timer = setTimeout(() => fail(new Error(`MindServer on port ${this.mindserver_port} did not answer within ${timeout_ms}ms`)), timeout_ms);
            socket.on('connect', () => { clearTimeout(timer); try { this.attachRunningLog(); } catch { /* chat tail is best effort */ } resolve(); });
            socket.on('connect_error', (err) => { if (!socket.connected) fail(err); });
        });
        return socket;
    }

    /** Connects to the MindServer and asks it to stream agent state. Throws if unreachable. */
    async connect(timeout_ms = 5000) {
        const socket = await this._readySocket(timeout_ms);
        socket.emit('listen-to-agents');
        return socket;
    }

    /** socket.io ack helper: plain emits ack (res), timed emits ack (err, res) — accept both. */
    _emitAck(event, timeout_ms, ...args) {
        const socket = this.socket;
        return new Promise((resolve) => {
            const done = (...cb_args) => {
                if (cb_args.length > 1) resolve(cb_args[0] ? { error: cb_args[0]?.message ?? String(cb_args[0]) } : cb_args[1]);
                else if (cb_args[0] instanceof Error) resolve({ error: cb_args[0].message });
                else resolve(cb_args[0]);
            };
            try {
                if (timeout_ms > 0 && socket.timeout) socket.timeout(timeout_ms).emit(event, ...args, done);
                else socket.emit(event, ...args, done);
            } catch (err) {
                resolve({ error: err.message });
            }
        });
    }

    async _ensureConnected(timeout_ms = 3000) {
        try {
            await this._readySocket(timeout_ms);
            return true;
        } catch {
            return false;
        }
    }

    /** The agent to address when a caller does not name one: the (single) bot in game. */
    defaultAgentName() {
        return this.agents.find(a => a.in_game)?.name
            ?? this.agents[0]?.name
            ?? Object.keys(this.states)[0]
            ?? null;
    }

    async listAgents() {
        if (!(await this._ensureConnected(2000))) return this.agents;
        if (this.agents.length) return this.agents;
        const statuses = await this._emitAck('get-agent-statuses', 4000);
        if (Array.isArray(statuses))
            return statuses.map(s => ({ name: s.name, in_game: s.status !== 'offline', status: s.status, action: s.action ?? null }));
        return this.agents;
    }

    /** Latest full state of an agent (or the default one), waiting briefly for the stream. */
    async getState(agent_name, wait_ms = 2500) {
        // Connect first, then resolve the default agent: a fresh MCP instance has no
        // cached agents yet and must not tell the caller to start_bot over a live bot.
        if (!(await this._ensureConnected(2000))) return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        let name = agent_name ?? this.defaultAgentName();
        if (!name) name = (await this.listAgents()).find(a => a.in_game)?.name ?? null;
        if (!name) return { error: 'No agent is registered with the MindServer. Call start_bot first.' };
        const deadline = Date.now() + wait_ms;
        while (Date.now() < deadline) {
            const state = this.states[name];
            if (state && !state.error) {
                return {
                    ...state,
                    recent_block_changes: this.block_changes?.recentStructured?.(name) ?? [],
                    players_nearby: state.nearby?.playerPositions ?? [],
                    indoors: Boolean(state.surroundings?.indoors),
                };
            }
            await sleep(120);
        }
        return { error: `No state has arrived for ${name} yet. Is it in game? Call bot_status to check.` };
    }

    /** The command spec of a running agent, as data — what the dynamic tools are built from. */
    async getCommands(agent_name) {
        const name = agent_name ?? this.defaultAgentName();
        if (!(await this._ensureConnected(3000)))
            return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        const res = await this._emitAck('get-commands', 5000, name);
        if (res?.error) return { error: res.error };
        if (Array.isArray(res)) return res;
        return res?.commands ?? { error: `${name} did not answer with its commands.` };
    }

    /**
     * Runs one bot command as structured data — the same path the MindServer page uses,
     * so no model and no command string parsing are involved anywhere.
     * Resolves when the command finishes; long actions (collecting, crafting) take a while.
     */
    async runCommand(agent_name, name, params = {}, { timeout_ms = DEFAULT_COMMAND_TIMEOUT_MS, _fill_checked = false } = {}) {
        // (T02) a raw fillBlocks over a bot disconnects it. Every fillBlocks (brain plan, dynamic tool, host)
        // goes through the guard, which walks bots out of the box first or refuses.
        if (name === 'fillBlocks' && !_fill_checked) {
            const r = await this.fillBlocksSafe(agent_name ?? this.defaultAgentName(), params, { move_out: true });
            return { result: r.result ?? null, error: r.error ?? null };
        }
        // An invalid command makes the bot announce its validation error in open game chat
        // ("The command has no name" spam). Refuse invalid commands here; emit nothing.
        if (typeof name !== 'string' || !name.trim())
            return { result: null, error: `Refusing to send a nameless command (would spam game chat). Got name=${JSON.stringify(name)}.` };
        const bad = findBadParam(params ?? {});
        if (bad) return { result: null, error: `Refusing to send "${name}": param ${bad} is null/undefined/NaN.` };
        const san = sanitizeCommandParams(name, params ?? {});
        if (san.error) return { result: null, error: san.error };
        params = san.params;
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { result: null, error: 'No agent to run the command on. Call start_bot first.' };
        if (!(await this._ensureConnected(3000)))
            return { result: null, error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        const res = await this._emitAck('run-command', timeout_ms, agent, { from: 'MCP', name, params: params ?? {} });
        try { this.store?.recordCommand(agent, name, params ?? {}, !res?.error); } catch { /* memory never breaks a command */ }
        return { result: res?.result ?? null, error: res?.error ?? null };
    }

    async sendChat(agent_name, message, from = 'MCP') {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { error: 'No agent to send chat to. Call start_bot first.' };
        if (!(await this._ensureConnected(3000))) return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        this.socket.emit('send-message', agent, { from, message: String(message) });
        this._pushInbox({ agent, to: agent, from, text: String(message), kind: 'chat_sent' });
        return { sent: true, agent };
    }

    async getHistory(agent_name, options = {}) {
        const name = agent_name ?? this.defaultAgentName();
        if (!(await this._ensureConnected(3000))) return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        return await this._emitAck('get-history', 5000, name, options);
    }

    async setMode(agent_name, mode_name, on) {
        const name = agent_name ?? this.defaultAgentName();
        if (!(await this._ensureConnected(3000))) return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        return await this._emitAck('set-mode', 5000, name, mode_name, !!on);
    }

    // (T03) A reason line names no bot. Keep it briefly: the agents-status update that follows says which bot
    // left and takes it. If none comes (MindServer gone too), report it on its own after 4 s.
    _noteDisconnectReason(text) {
        const why = explainDisconnect(text);
        const prev = this._pending_disconnect;
        // Mindcraft prints two lines per disconnect ("Disconnected: <raw>" then "[LoginGuard] <msg>"): keep the most specific
        if (prev && Date.now() - prev.at < 3000) { if (/^disconnected: /.test(prev.reason) && !/^disconnected: /.test(why.reason)) prev.reason = why.reason; return; }
        const p = this._pending_disconnect = { ...why, at: Date.now() };
        const t = setTimeout(() => {
            if (this._pending_disconnect !== p) return;
            this._pending_disconnect = null;
            const left = this.agents.filter(a => !a.in_game).map(a => a.name);
            this._pushEvent('bot_disconnected', left.length === 1 ? left[0] : (this._spawned_username ?? this.defaultAgentName()), { detail: p.reason, raw: p.raw, attribution: left.length === 1 ? 'status' : 'guess' });
        }, this.disconnect_orphan_ms ?? 6000);
        t.unref?.();
    }
    _takeDisconnectReason() {
        const p = this._pending_disconnect;
        if (!p || Date.now() - p.at > 15000) return null;
        this._pending_disconnect = null;
        return p;
    }

    // (T19) A second MCP instance (another host, or this one restarted) has not spawned main.js, so it does not
    // know which log file to tail for chat / game events. The instance that spawns writes it next to the store.
    _runningInfoPath() { return this.store?.dir ? path.join(path.dirname(this.store.dir), 'running.json') : null; }
    _writeRunningInfo(info) {
        const file = this._runningInfoPath();
        if (!file) return;
        try { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(info, null, 2)); }
        catch (e) { this.log('could not write running.json:', e?.message ?? e); }
    }
    /** Attaches the chat/event tail to the log of a bot process another MCP instance started. New lines only. */
    attachRunningLog() {
        if (this.child_info?.log_path || this._external_log_path) return { attached: false, reason: 'already tailing a log' };
        const file = this._runningInfoPath();
        if (!file || !existsSync(file)) return { attached: false, reason: 'no running.json' };
        let info;
        try { info = JSON.parse(readFileSync(file, 'utf8')); } catch { return { attached: false, reason: 'unreadable running.json' }; }
        if (Number(info?.mindserver_port) !== Number(this.mindserver_port)) return { attached: false, reason: 'running.json is for another MindServer port' };
        if (!info.log_path || !existsSync(info.log_path)) return { attached: false, reason: 'its log file is gone' };
        this._external_log_path = info.log_path;
        try { this._log_offset = statSync(info.log_path).size; } catch { this._log_offset = 0; } // no replay of old chat
        if (!this._spawned_username && info.username) this._spawned_username = info.username;
        this._ensureLogTimer();
        this.log('attached to running bots: tailing', info.log_path);
        return { attached: true, log_path: info.log_path };
    }

    _pushInbox(entry) {
        const item = { id: ++this._seq, at: new Date().toISOString(), read: false, ...entry };
        this.inbox.push(item);
        if (this.inbox.length > 500) this.inbox.splice(0, this.inbox.length - 500);
        return item;
    }

    _pushEvent(type, agent, detail) {
        const ev = { type, agent, detail: detail ?? null, at: new Date().toISOString() };
        this.events.push(ev);
        if (this.events.length > 200) this.events.splice(0, this.events.length - 200);
        this.log(`[event] ${type} ${agent ?? ''} ${JSON.stringify(detail ?? '')}`.trim());
        for (const fn of this.event_listeners) { try { fn(ev); } catch (e) { this.log('event listener failed:', e?.message ?? e); } }
        return ev;
    }

    _ensureLogTimer() {
        if (this._log_timer) return;
        this._log_timer = setInterval(() => { try { this._pollSpawnLog(); } catch { /* ignore */ } }, this.log_poll_ms);
        this._log_timer.unref?.();
    }

    setChatWatch(on) {
        this.chat_watch = !!on;
        if (on) this._ensureLogTimer();
        return { chat_watch: this.chat_watch };
    }

    /**
     * Player chat lives only in the bot log (mock model never re-emits it). Tail it.
     * Only "<bot> received message from ..." lines count (see live.js parseChatLogLine):
     * the nameless duplicate line used to attribute beto's whispers to andy.
     */
    _pollSpawnLog() {
        const log_path = this.child_info?.log_path ?? this._external_log_path;
        if (!log_path) return 0;
        let text;
        try {
            // read only the new bytes: the log is tailed every log_poll_ms and grows for hours
            const size = statSync(log_path).size;
            if (size < this._log_offset) this._log_offset = 0;
            if (size === this._log_offset) return 0;
            const buf = Buffer.alloc(size - this._log_offset);
            const fd = openSync(log_path, 'r');
            try { readSync(fd, buf, 0, buf.length, this._log_offset); } finally { closeSync(fd); }
            const end = buf.lastIndexOf(10); // last complete line
            if (end < 0) return 0;
            text = buf.subarray(0, end + 1).toString('utf8');
            this._log_offset += end + 1;
        } catch { return 0; }
        let found = 0;
        const agent_names = new Set([...this.agents.map(a => a.name), this._spawned_username].filter(Boolean));
        for (const raw of text.split('\n')) {
            const line = raw.replace(/\r$/, '');
            const pde = parsePlayerDeathLine(line);
            if (pde) {
                this._pushEvent('game_player_died', pde.agent, { player: pde.player, killer: pde.killer, message: pde.message, source: 'game' });
                found++;
                continue;
            }
            const bch = parseBlockChangeLine(line);
            if (bch) {
                // (T48) stored silently: no event fan-out, no model call; the brain reads it only when a player speaks
                this.block_changes.add(bch);
                continue;
            }
            const gev = parseGameEventLine(line);
            if (gev) {
                this._pushEvent(gev.type, gev.agent, { by: gev.by, health: gev.health, message: gev.message, at: gev.at ?? null, from: gev.from ?? null, source: 'game' });
                found++;
                continue;
            }
            const heard = parseChatInLine(line);
            if (heard) {
                if (this._routeChat(heard)) found++;
                continue;
            }
            const chat = parseChatLogLine(line);
            if (chat) {
                // Player chat comes from the "chat-in" lines above (channel-tagged, printed even with 2+ bots).
                // This older line is kept only for what is not player chat: system, MCP and bot-to-bot text.
                const non_player = ['system', 'MCP'].includes(chat.from) || agent_names.has(chat.from);
                if (!non_player) continue;
                const key = `${chat.agent}|${chat.from}|${chat.text}`;
                if (Date.now() - (this._chat_last[key] ?? 0) < 4000) continue;
                this._chat_last[key] = Date.now();
                this._pushInbox({ agent: chat.agent, from: chat.from, text: chat.text, channel: chat.from === 'system' ? 'system' : chat.from === 'MCP' ? 'mcp' : 'bot', routed_to: [chat.agent], kind: isNoiseText(chat.text, chat.from) ? 'noise' : 'message' });
                found++;
            } else if (/\[LoginGuard\]|Disconnected:/.test(line)) {
                this._noteDisconnectReason(line.replace(/.*?(\[LoginGuard\]|Disconnected:)\s*/, '').trim());
            }
        }
        return found;
    }

    /**
     * Knockback workaround from inside MCP: vanilla knockback on a bot is immediately
     * cancelled by its pathfinder walking back, so from the player's seat the hit looks
     * like nothing happened. When a HUMAN player damages a bot, make it visibly move AWAY
     * from the attacker (flee direction), debounced. Bot-vs-bot damage does not trigger it.
     */
    /**
     * One player message -> one inbox entry with explicit routing.
     *  - whisper: only the whispered bot (the only process that logs it).
     *  - public:  every bot logs it; the first line creates the entry, later ones add to heard_by.
     *             Names one or more bots -> routed_to those bots; names none -> routed_to every bot in game.
     */
    _routeChat({ agent, channel, from, text }) {
        const now = Date.now();
        const kind = isNoiseText(text, from) ? 'noise' : 'player_chat';
        if (channel === 'public') {
            const key = `public|${from}|${text}`;
            const prev = this._public_recent.get(key);
            if (prev && now - prev.t < 4000) {
                if (!prev.item.heard_by.includes(agent)) prev.item.heard_by.push(agent);
                return false;
            }
            const in_game = this.agents.filter(a => a.in_game).map(a => a.name);
            const named = in_game.filter(n => nameFuzzyMatch(text, n));
            const routed_to = named.length ? named : (in_game.length ? in_game : [agent]);
            const item = this._pushInbox({ agent: routed_to.length === 1 ? routed_to[0] : null, from, text, channel, routed_to, heard_by: [agent], addressed: named.length > 0, kind });
            this._public_recent.set(key, { t: now, item });
            for (const [k, v] of this._public_recent) if (now - v.t > 10000) this._public_recent.delete(k);
            this._surfaceChat(item);
            return true;
        }
        const key = `whisper|${agent}|${from}|${text}`;
        if (now - (this._chat_last[key] ?? 0) < 4000) return false;
        this._chat_last[key] = now;
        const item = this._pushInbox({ agent, from, text, channel: 'whisper', routed_to: [agent], heard_by: [agent], addressed: true, kind });
        this._surfaceChat(item);
        return true;
    }

    _maybeReactToDamage(name, detail) {
        if (!this.chat_watch) return;
        const botNames = new Set(this.agents.filter(a => a.in_game).map(a => a.name));
        const source = (detail?.possible_sources ?? []).find(s => !botNames.has(s));
        if (!source) return;
        const now = Date.now();
        if (now - (this._kb_last?.[name] ?? 0) < 3000) return;
        (this._kb_last ??= {})[name] = now;
        void (async () => {
            try {
                const r = await this.fleeFrom(name, { player: source });
                this._pushEvent('knockback_reaction', name, { source, fled_to: r.flee_to ?? null, ok: r.moved ?? false, error: r.error ?? null });
            } catch (e) {
                this._pushEvent('knockback_reaction', name, { source, error: e?.message ?? String(e) });
            }
        })().catch(() => {});
    }

    /**
     * Step 3 (T20): chat is never auto-acted on with keyword rules any more. Every player message is
     * surfaced to the MCP host — inbox entry, a player_chat event, and it wakes wait_for_chat — and
     * the host model (the brain) decides what the bots do.
     */
    _surfaceChat(entry) {
        if (entry.kind !== 'player_chat' || !entry.from) return;
        this._pushEvent('player_chat', entry.agent, { from: entry.from, text: entry.text, channel: entry.channel, routed_to: entry.routed_to, inbox_id: entry.id });
        for (const fn of this.chat_listeners) { try { fn(entry); } catch (e) { this.log('chat listener failed:', e?.message ?? e); } }
        const waiters = this._chat_waiters.splice(0);
        for (const w of waiters) w();
    }

    /** Resolves with unread player chat (optionally for one bot) as soon as there is some, or after timeout_ms. */
    async waitForChat(agent_name, timeout_ms = 50000) {
        const pick = () => this.inbox.filter(i => i.kind === 'player_chat' && !i.read
            && (!agent_name || i.agent === agent_name || (i.routed_to ?? []).includes(agent_name)));
        const deadline = Date.now() + Math.max(0, timeout_ms);
        this._ensureLogTimer();
        this._pollSpawnLog();
        let found = pick();
        while (!found.length && Date.now() < deadline) {
            await new Promise(resolve => {
                const t = setTimeout(resolve, Math.min(1000, Math.max(0, deadline - Date.now())));
                this._chat_waiters.push(() => { clearTimeout(t); resolve(); });
            });
            this._pollSpawnLog();
            found = pick();
        }
        for (const i of found) i.read = true;
        const targetAgent = agent_name ?? found[found.length - 1]?.agent ?? this.defaultAgentName();
        const players_nearby = targetAgent ? (this.states[targetAgent]?.nearby?.playerPositions ?? []) : [];
        const lastFrom = found.length ? found[found.length - 1].from : null;
        const speaker_pos = lastFrom ? (players_nearby.find(p => p.name === lastFrom) ?? null) : null;
        const active_jobs = [...this.jobs.values()]
            .filter(j => j.status === 'running' && (!targetAgent || j.agent === targetAgent))
            .map(j => ({ id: j.id, name: j.name, status: j.status, started_at: j.started_at }));
        return {
            messages: found,
            timed_out: found.length === 0,
            recent_block_changes: targetAgent ? (this.block_changes?.recentStructured?.(targetAgent) ?? []) : [],
            players_nearby,
            speaker_pos,
            active_jobs,
        };
    }

    getInbox(agent_name, { unread_only = false, include_noise = false } = {}) {
        this._pollSpawnLog();
        const items = this.inbox.filter(i =>
            (!agent_name || i.agent === agent_name || (i.to && i.to === agent_name) || (i.routed_to ?? []).includes(agent_name))
            && (include_noise || i.kind !== 'noise')
            && (!unread_only || !i.read));
        for (const i of items) i.read = true;
        return { messages: items, unread: this.inbox.filter(i => !i.read && i.kind !== 'noise').length };
    }

    getEvents(agent_name, limit = 50) {
        this._pollSpawnLog();
        return { events: this.events.filter(e => !agent_name || e.agent === agent_name).slice(-limit) };
    }

    startJob(agent_name, name, params = {}, { timeout_ms = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
        const id = `job-${++this._seq}`;
        const job = { id, agent: agent_name ?? this.defaultAgentName(), name, params: params ?? {}, status: 'running', started_at: new Date().toISOString(), ended_at: null, result: null, error: null, outcome: null };
        this.jobs.set(id, job);
        const watchdog = setTimeout(() => {
            if (job.status === 'running') { job.status = 'error'; job.error = 'job timed out (no ack from the bot)'; job.outcome = 'unreached'; job.ended_at = new Date().toISOString(); }
        }, timeout_ms > 0 ? timeout_ms + 5000 : 600000);
        watchdog.unref?.();
        this.runCommand(job.agent, name, job.params, { timeout_ms }).then(res => {
            clearTimeout(watchdog);
            job.status = res.error ? 'error' : 'done';
            job.outcome = res.error ? 'error' : /not reach|unable to reach|pathfinding stopped|no path found|path not found/i.test(String(res.result ?? '')) ? 'unreached' : 'ok';
            job.result = res.result ?? null; job.error = res.error ?? null; job.ended_at = new Date().toISOString();
        }).catch(e => { clearTimeout(watchdog); job.status = 'error'; job.error = e?.message ?? String(e); job.outcome = 'error'; job.ended_at = new Date().toISOString(); });
        return job;
    }

    _customJob(agent_name, name, params, fn) {
        const id = `job-${++this._seq}`;
        const job = { id, agent: agent_name ?? this.defaultAgentName(), name, params: params ?? {}, status: 'running', started_at: new Date().toISOString(), ended_at: null, result: null, error: null, outcome: null };
        this.jobs.set(id, job);
        Promise.resolve().then(() => fn(job)).then(result => {
            job.status = 'done'; job.result = result ?? null; job.outcome = 'ok'; job.ended_at = new Date().toISOString();
        }).catch(e => { job.status = 'error'; job.error = e?.message ?? String(e); job.outcome = 'error'; job.ended_at = new Date().toISOString(); });
        return job;
    }

    jobStatus(id) { const job = this.jobs.get(id); return job ? { ...job } : { error: `No job "${id}".` }; }
    listJobs(agent_name) { return { jobs: [...this.jobs.values()].filter(j => !agent_name || j.agent === agent_name).map(j => ({ ...j })) }; }

    async cancelJob({ id, agent } = {}) {
        const targets = [];
        for (const job of this.jobs.values()) {
            if (job.status !== 'running') continue;
            if (id && job.id !== id) continue;
            if (agent && job.agent !== agent) continue;
            job.status = 'cancelled';
            job.outcome = 'cancelled';
            job.ended_at = new Date().toISOString();
            targets.push(job);
        }
        const agents = new Set(targets.map(j => j.agent).filter(Boolean));
        if (!agents.size && agent) agents.add(agent);
        for (const a of agents) {
            try { await this.runCommand(a, 'stop', {}, { timeout_ms: 8000 }); } catch {}
        }
        return { cancelled: targets.map(j => ({ id: j.id, agent: j.agent, name: j.name })), count: targets.length };
    }

    startBuildHouseJob(agent_name, opts = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { error: 'No agent. Call start_bot first.' };
        return this._customJob(agent, 'build_house', opts, (job) =>
            buildHouseByHand(this, agent, { ...opts, isCancelled: () => job.status === 'cancelled' })
        );
    }

    async breakBlock(agent_name, x, y, z, timeout_ms = 30000) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { broken: false, error: 'No agent. Call start_bot first.' };
        const ix = Math.floor(Number(x)), iy = Math.floor(Number(y)), iz = Math.floor(Number(z));
        const beforeRes = await this.runCommand(agent, 'blockAt', { x: ix, y: iy, z: iz }, { timeout_ms: 8000 });
        const block_before = /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(beforeRes.result ?? ''))?.[1] ?? null;
        const digRes = await this.runCommand(agent, 'placeBlockAt', { type: 'air', x: ix, y: iy, z: iz }, { timeout_ms });
        const afterRes = await this.runCommand(agent, 'blockAt', { x: ix, y: iy, z: iz }, { timeout_ms: 8000 });
        const block_after = /Block at \([^)]*\): ([a-z0-9_]+)/.exec(String(afterRes.result ?? ''))?.[1] ?? null;
        const isAir = (b) => b === 'air' || b === 'cave_air' || b === 'void_air';
        const broken = !digRes.error && (block_after !== null ? (isAir(block_after) || (block_before !== null && block_after !== block_before)) : /Broke \w+ at/i.test(String(digRes.result ?? '')));
        return { broken, pos: [ix, iy, iz], block_before, block_after, output: digRes.result ?? null, error: digRes.error ?? (broken ? null : 'block was not broken') };
    }

    async enterBuilding(agent_name, x, y, z, timeout_ms = 30000) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { entered: false, error: 'No agent. Call start_bot first.' };
        const ix = Math.floor(Number(x)), iy = Math.floor(Number(y)), iz = Math.floor(Number(z));
        const moveRes = await this.runCommand(agent, 'goTo', { target: { block_loc: [ix, iy, iz] }, closeness: 0 }, { timeout_ms });
        const st = await this.getState(agent, 1500);
        const p = st && !st.error ? st.gameplay?.position : null;
        const pos = p ? [Number(p.x.toFixed(1)), Number(p.y.toFixed(1)), Number(p.z.toFixed(1))] : null;
        const distance = p ? Number(Math.hypot(p.x - ix, p.z - iz).toFixed(2)) : null;
        const indoors = Boolean(st && !st.error && (st.indoors || st.surroundings?.indoors));
        const entered = !moveRes.error && indoors && distance !== null && distance <= 2.5;
        return { entered, indoors, pos, target: [ix, iy, iz], distance, output: moveRes.result ?? null, error: moveRes.error ?? null };
    }

    /** Launch several commands truly at once: every emit happens before any await. */
    runParallel(items) {
        if (!Array.isArray(items) || !items.length) return { error: 'run_parallel needs a non-empty items array.' };
        const emitted_at = new Date().toISOString();
        const jobs = items.map(item => this.startJob(item.agent, item.name, item.params ?? {}, item.timeout_ms !== undefined ? { timeout_ms: item.timeout_ms } : {}));
        return { emitted_at, jobs };
    }

    async messageBot(from_agent, recipient, message, interrupt = false) {
        const from = from_agent ?? this.defaultAgentName();
        if (!from) return { error: 'No sending bot. Call start_bot first.' };
        const res = await this.runCommand(from, 'messageBot', { recipient, message: String(message), interrupt: !!interrupt });
        if (res.error) return { error: res.error };
        const targets = recipient === '*' ? this.agents.filter(a => a.name !== from).map(a => a.name) : [recipient];
        for (const to of targets) {
            this._pushInbox({ agent: to, to, from, text: String(message), kind: 'bot_message' });
            try { this.store?.addEvent(to, 'bot_message', { from, message: String(message) }); } catch { /* ignore */ }
        }
        return { sent: true, from, to: recipient, result: res.result };
    }

    async _waitFreshState(name, timeout_ms = 3000) {
        const deadline = Date.now() + timeout_ms;
        while (Date.now() < deadline) {
            const at = this._state_at[name];
            if (at && Date.now() - at < 2000 && this.states[name]?.gameplay?.position) return true;
            await sleep(120);
        }
        const at = this._state_at[name];
        return !!(at && Date.now() - at < 2000 && this.states[name]?.gameplay?.position);
    }

    _boxOccupants(x1, y1, z1, x2, y2, z2) {
        const [min_x, max_x] = [Math.min(x1, x2), Math.max(x1, x2)];
        const [min_y, max_y] = [Math.min(y1, y2), Math.max(y1, y2)];
        const [min_z, max_z] = [Math.min(z1, z2), Math.max(z1, z2)];
        const inside = [];
        for (const [name, state] of Object.entries(this.states)) {
            const p = state?.gameplay?.position;
            if (!p) continue;
            const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
            // (T02) the body, not the block of its centre: 0.6 wide (±0.3), 1.8 tall, plus the block under the feet
            const hit = (lo, hi, a, b) => Math.floor(a) <= hi && Math.floor(b) >= lo;
            if (hit(min_x, max_x, p.x - 0.3, p.x + 0.3) && hit(min_z, max_z, p.z - 0.3, p.z + 0.3) && hit(min_y, max_y, p.y - 1, p.y + 1.8))
                inside.push({ name, position: { x: fx, y: fy, z: fz } });
        }
        return inside;
    }

    /** fillBlocks that refuses any box containing a bot (that is what disconnected it). Fail-closed on unknown positions. */
    async fillBlocksSafe(agent_name, params, { move_out = false } = {}) {
        const { x1, y1, z1, x2, y2, z2 } = params ?? {};
        for (const [k, v] of Object.entries({ x1, y1, z1, x2, y2, z2 }))
            if (!Number.isInteger(v)) return { error: `fill_blocks_safe needs integer ${k}, got ${JSON.stringify(v)}.` };
        const names = new Set(this.agents.filter(a => a.in_game).map(a => a.name));
        if (agent_name) names.add(agent_name);
        for (const n of names) {
            if (!(await this._waitFreshState(n, 3000)))
                return { error: `Refusing fill: cannot confirm where ${n} is right now (no state <2s old).`, occupants: [] };
        }
        let occupants = this._boxOccupants(x1, y1, z1, x2, y2, z2);
        if (occupants.length) {
            if (!move_out) return { error: `Refusing fill: bot(s) inside the box (${occupants.map(o => o.name).join(', ')}). Call with move_out:true to walk them out first.`, occupants };
            const [min_x, max_x] = [Math.min(x1, x2), Math.max(x1, x2)];
            const [min_z, max_z] = [Math.min(z1, z2), Math.max(z1, z2)];
            for (const occ of occupants) {
                const { x, y, z } = occ.position;
                const cands = [[min_x - 3, y, z], [max_x + 3, y, z], [x, y, min_z - 3], [x, y, max_z + 3]]
                    .sort((a, b) => Math.hypot(a[0] - x, a[2] - z) - Math.hypot(b[0] - x, b[2] - z));
                const [tx, ty, tz] = cands[0];
                const moved = await this.runCommand(occ.name, 'goTo', { target: { block_loc: [tx, ty, tz] }, closeness: 0 }, { timeout_ms: 30000 });
                if (moved.error) return { error: `Could not move ${occ.name} out of the fill box: ${moved.error}`, occupants };
            }
            await sleep(400);
            for (const occ of occupants) await this._waitFreshState(occ.name, 3000);
            occupants = this._boxOccupants(x1, y1, z1, x2, y2, z2);
            if (occupants.length) return { error: `Still occupied after moving out: ${occupants.map(o => o.name).join(', ')}. Fill refused.`, occupants };
        }
        const res = await this.runCommand(agent_name, 'fillBlocks', params, { _fill_checked: true });
        return { filled: !res.error, moved_out: !!move_out, result: res.result, error: res.error };
    }

    async _inventoryCounts(agent_name) {
        const res = await this.runCommand(agent_name, 'inventory', {}, { timeout_ms: 15000 });
        if (res.error) return { error: res.error };
        return { counts: parseInventoryText(res.result) };
    }

    async collectVerified(agent_name, type, num) {
        const agent = agent_name ?? this.defaultAgentName();
        const before = await this._inventoryCounts(agent);
        if (before.error) return { error: before.error };
        const res = await this.runCommand(agent, 'collectBlocks', { type, num }, { timeout_ms: 180000 });
        const after = await this._inventoryCounts(agent);
        const gained = after.error ? null : (after.counts?.[type] ?? 0) - (before.counts[type] ?? 0);
        return { agent, type, requested: num, before: before.counts[type] ?? 0, after: after.counts?.[type] ?? null, gained, exact: gained === num, ok: gained !== null && gained >= num && !res.error, result: res.result, error: res.error ?? after.error ?? null };
    }

    async _scanRegion(agent, box, depth = 0) {
        const res = await this.runCommand(agent, 'scanBlocks', box, { timeout_ms: 20000 });
        if (res.error) return { results: [], errors: [res.error] };
        const parsed = parseScanBlocks(res.result);
        if (parsed.layers) return { results: [parsed], errors: [] };
        const w = box.x2 - box.x1 + 1, d = box.z2 - box.z1 + 1;
        if (depth > 8 || (w === 1 && d === 1)) return { results: [], errors: [parsed.error ?? 'scan failed'] };
        const halves = w >= d
            ? [{ ...box, x2: box.x1 + Math.floor(w / 2) - 1 }, { ...box, x1: box.x1 + Math.floor(w / 2) }]
            : [{ ...box, z2: box.z1 + Math.floor(d / 2) - 1 }, { ...box, z1: box.z1 + Math.floor(d / 2) }];
        const results = [], errors = [];
        for (const half of halves) {
            const sub = await this._scanRegion(agent, half, depth + 1);
            results.push(...sub.results); errors.push(...sub.errors);
        }
        return { results, errors };
    }

    async getVision(agent_name, { radius = 6, half_height = 18 } = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { error: 'No bot named. Call start_bot first.' };
        radius = Math.max(2, Math.min(12, Math.floor(radius)));
        half_height = Math.max(4, Math.min(32, Math.floor(half_height)));
        const state = await this.getState(agent, 3000);
        if (state?.error) return { error: state.error };
        const pos = state.gameplay.position;
        const cx = Math.floor(pos.x), cy = Math.floor(pos.y), cz = Math.floor(pos.z);
        const band = scanBandHeight(radius);
        const results = [], errors = [];
        for (let y1 = cy - half_height; y1 <= cy + half_height; y1 += band) {
            const y2 = Math.min(cy + half_height, y1 + band - 1);
            const scanned = await this._scanRegion(agent, { x1: cx - radius, y1, z1: cz - radius, x2: cx + radius, y2, z2: cz + radius });
            results.push(...scanned.results); errors.push(...scanned.errors);
        }
        if (!results.length) return { error: `Vision scan failed: ${errors.join('; ') || 'no bands returned'}`, agent, position: pos };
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

    /**
     * Wooden house built block by block (T18): gathers wood, crafts planks/door/crafting table/furnace,
     * places every block by hand with !placeBlockAt and reads each back with !blockAt. No cheats, no /fill.
     * (Replaces buildDirtHouse, which turned cheats on and /fill-ed boxes.)
     */
    async buildHouse(agent_name, opts = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { built: false, error: 'No agent. Call start_bot first.' };
        return buildHouseByHand(this, agent, opts);
    }

    /** Build by verified steps: run, check, abort on first failure. Unverified steps are never "done". */
    async runBuildPlan(agent_name, plan) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { error: 'No bot named. Call start_bot first.' };
        if (!Array.isArray(plan?.steps) || !plan.steps.length) return { error: 'build_plan needs a non-empty steps array.' };
        try { this.store?.setTask(agent, { title: plan.title ?? 'build plan', goal: plan.goal ?? null, steps: plan.steps.map(s => s.label) }); } catch { /* store optional */ }
        const report = [];
        for (let i = 0; i < plan.steps.length; i++) {
            const step = plan.steps[i];
            if (!step?.run?.name) { report.push({ label: step?.label ?? `(step ${i})`, status: 'failed', detail: 'missing run.name' }); return { ok: false, failed_at: i, steps: report }; }
            const res = await this.runCommand(agent, step.run.name, step.run.params ?? {}, { timeout_ms: step.timeout_ms ?? 180000 });
            if (res.error) { report.push({ label: step.label, status: 'failed', detail: `command error: ${res.error}` }); return { ok: false, failed_at: i, steps: report }; }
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
                if (got !== step.check.expect) { report.push({ label: step.label, status: 'failed', detail }); return { ok: false, failed_at: i, steps: report }; }
            } else if (step.check?.type === 'scan_count') {
                verified = true;
                const r = await this.runCommand(agent, 'scanBlocks', step.check.box, { timeout_ms: 20000 });
                const parsed = parseScanBlocks(r.result);
                const got = parsed.counts?.[step.check.expect_block] ?? 0;
                detail = `scan_count ${step.check.expect_block}=${got}, expected >= ${step.check.min ?? 1}`;
                if (r.error || got < (step.check.min ?? 1)) { report.push({ label: step.label, status: 'failed', detail: `${detail}${r.error ? ` (${r.error})` : ''}` }); return { ok: false, failed_at: i, steps: report }; }
            }
            if (verified) { try { this.store?.completeStep(agent, i, detail); } catch { /* ignore */ } }
            report.push({ label: step.label, status: verified ? 'ok' : 'unverified', detail });
        }
        const unverified = report.filter(s => s.status === 'unverified').length;
        return { ok: unverified === 0, unverified, steps: report };
    }

    async equipBestWeapon(agent_name) {
        const agent = agent_name ?? this.defaultAgentName();
        const inv = await this._inventoryCounts(agent);
        if (inv.error) return { error: inv.error };
        const priority = ['netherite_sword', 'diamond_sword', 'iron_sword', 'golden_sword', 'stone_sword', 'wooden_sword', 'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe', 'bow', 'crossbow'];
        const weapon = priority.find(w => inv.counts[w] > 0) ?? null;
        if (!weapon) return { equipped: null, note: 'no weapon in inventory (fists only)' };
        const res = await this.runCommand(agent, 'equip', { item_name: weapon }, { timeout_ms: 15000 });
        return res.error ? { equipped: null, error: res.error } : { equipped: weapon };
    }

    async guardPlayer(agent_name, player) {
        const agent = agent_name ?? this.defaultAgentName();
        const weapon = await this.equipBestWeapon(agent);
        await this.setMode(agent, 'self_defense', true);
        await this.setMode(agent, 'aggression', true);
        await this.setMode(agent, 'self_preservation', true);
        const job = this.startJob(agent, 'follow', { target: { player }, seconds: -1 });
        return { agent, guarding: player, weapon, follow_job: job.id, honest_limit: 'modes react to enemies near the BOT; follow keeps it near the player.' };
    }

    async hardenBot(agent_name) {
        const agent = agent_name ?? this.defaultAgentName();
        const out = {};
        for (const mode of ['self_preservation', 'self_defense']) {
            const r = await this.setMode(agent, mode, true);
            out[mode] = r?.error ?? 'on';
        }
        return { agent, modes: out };
    }

    async fleeFrom(agent_name, threat) {
        const agent = agent_name ?? this.defaultAgentName();
        let threat_pos = threat && [threat.x, threat.y, threat.z].every(v => Number.isFinite(v)) ? threat : null;
        if (!threat_pos && threat?.player) {
            const r = await this.runCommand(agent, 'locate', { target: { player: threat.player } }, { timeout_ms: 10000 });
            const m = /\((-?\d+), (-?\d+), (-?\d+)\)/.exec(r.result ?? '');
            if (m) threat_pos = { x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) };
        }
        if (!threat_pos) return { error: 'flee_from needs threat {x,y,z} or {player}' };
        const state = await this.getState(agent, 2500);
        if (state?.error) return { error: state.error };
        const target = fleeTarget(state.gameplay.position, threat_pos, 16);
        const res = await this.runCommand(agent, 'goTo', { target: { block_loc: [target.x, target.y, target.z] }, closeness: 0 }, { timeout_ms: 30000 });
        return { agent, threat: threat_pos, flee_to: target, moved: !res.error, error: res.error };
    }

    startWander(agent_name, { radius = 8, seconds = 60 } = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        this._wander_stop?.delete(agent);
        return this._customJob(agent, 'wander', { radius, seconds }, async () => {
            // (Step 7, T08) one bot-side !wander action: real strolls + pauses to look around, interruptible by !stop
            const first = await this.getState(agent, 2500);
            const start = first?.gameplay?.position ?? null;
            const r = Math.min(Math.max(Math.round(radius), 3), 32), s = Math.min(Math.max(Math.round(seconds), 5), 600);
            const res = await this.runCommand(agent, 'wander', { seconds: s, radius: r }, { timeout_ms: (s + 20) * 1000 });
            const end = (await this.getState(agent, 1500))?.gameplay?.position ?? null;
            return { start, end, result: res.result, error: res.error, stopped: this._wander_stop?.has(agent) ?? false };
        });
    }

    startDance(agent_name, { seconds = 20, style = 'mix' } = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        this._wander_stop?.delete(agent);
        return this._customJob(agent, 'dance', { seconds, style }, async () => {
            // (Step 7, T08) bot-side !dance: sneak toggling ("shifteo"), jumps, spins, side steps
            const s = Math.min(Math.max(Math.round(seconds), 2), 120);
            const res = await this.runCommand(agent, 'dance', { seconds: s, style }, { timeout_ms: (s + 15) * 1000 });
            return { result: res.result, error: res.error, stopped: this._wander_stop?.has(agent) ?? false };
        });
    }

    async stopWander(agent_name) {
        const agent = agent_name ?? this.defaultAgentName();
        (this._wander_stop ??= new Set()).add(agent);
        const res = await this.runCommand(agent, 'stop', {}, { timeout_ms: 10000 });
        return { agent, stopped: true, result: res.result, error: res.error };
    }

    setIdleWander(agent_name, on) {
        if (!this.store) return { error: 'Bot memory store is not configured in this bridge.' };
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { error: 'No bot named. Call start_bot first.' };
        try { this.store.setMeta(agent, 'idle_wander', !!on); } catch (e) { return { error: e.message }; }
        if (on) this._ensureIdleTimer();
        return { agent, idle_wander: !!on };
    }

    _ensureIdleTimer() {
        if (this._idle_timer) return;
        this._idle_timer = setInterval(() => {
            try {
                for (const [name, state] of Object.entries(this.states)) {
                    if (!state?.gameplay || state.action?.kind !== 'idle') continue;
                    if (!this.store?.get(name)?.meta?.idle_wander) continue;
                    const busy = [...this.jobs.values()].some(j => j.agent === name && j.status === 'running' && ['wander', 'dance'].includes(j.name));
                    if (!busy) this.startWander(name, { seconds: 25 });
                }
            } catch { /* ignore */ }
        }, 2000);
        this._idle_timer.unref?.();
    }

    /** Two bots fight for real: approach together, then both attacks in the same tick, health sampled over time. */
    async fightMatch(agent_a, agent_b, { timeout_ms = 45000 } = {}) {
        const a = agent_a, b = agent_b;
        if (!a || !b || a === b) return { error: 'fight_match needs two different bots.' };
        const pre_hp = { a: this.states[a]?.gameplay?.health ?? null, b: this.states[b]?.gameplay?.health ?? null };
        const wa = await this.equipBestWeapon(a).catch(() => ({}));
        const wb = await this.equipBestWeapon(b).catch(() => ({}));
        await this.setMode(a, 'self_defense', true); await this.setMode(b, 'self_defense', true);
        const approach = this.runParallel([
            { agent: a, name: 'goTo', params: { target: { player: b }, closeness: 3 }, timeout_ms: 45000 },
            { agent: b, name: 'goTo', params: { target: { player: a }, closeness: 3 }, timeout_ms: 45000 },
        ]);
        const approach_deadline = Date.now() + 40000;
        while (approach.jobs.some(j => j.status === 'running') && Date.now() < approach_deadline) {
            const pa = this.states[a]?.gameplay?.position, pb = this.states[b]?.gameplay?.position;
            if (pa && pb && Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z) < 4) break;
            await sleep(400);
        }
        if (approach.jobs.some(j => j.status === 'running'))
            await Promise.all([a, b].map(who => this.runCommand(who, 'stop', {}, { timeout_ms: 8000 }).catch(() => {})));
        let launched = this.runParallel([
            { agent: a, name: 'attack', params: { target: { player: b } }, timeout_ms: timeout_ms + 10000 },
            { agent: b, name: 'attack', params: { target: { player: a } }, timeout_ms: timeout_ms + 10000 },
        ]);
        const t0 = Date.now();
        const samples = [];
        let first_damage = { a: null, b: null };
        let start_hp = { a: pre_hp.a > 0 ? pre_hp.a : null, b: pre_hp.b > 0 ? pre_hp.b : null };
        let min_hp = { a: Infinity, b: Infinity };
        let seen_pos = { a: false, b: false }, died = { a: false, b: false };
        while (Date.now() - t0 < timeout_ms) {
            const [sa, sb] = [this.states[a], this.states[b]];
            const ha = sa?.gameplay?.health, hb = sb?.gameplay?.health;
            if (typeof ha === 'number' && typeof hb === 'number') {
                if (ha > 0) { seen_pos.a = true; start_hp.a ??= ha; }
                if (hb > 0) { seen_pos.b = true; start_hp.b ??= hb; }
                if (seen_pos.a) min_hp.a = Math.min(min_hp.a, ha);
                if (seen_pos.b) min_hp.b = Math.min(min_hp.b, hb);
                if (seen_pos.a && ha <= 0) died.a = true;
                if (seen_pos.b && hb <= 0) died.b = true;
                const t = Date.now() - t0;
                if (first_damage.a === null && start_hp.a !== null && ha < start_hp.a) first_damage.a = t;
                if (first_damage.b === null && start_hp.b !== null && hb < start_hp.b) first_damage.b = t;
                samples.push({ t, a_hp: ha, b_hp: hb, a_pos: sa.gameplay.position ?? null, b_pos: sb.gameplay.position ?? null, a_action: sa.action?.current ?? null, b_action: sb.action?.current ?? null });
                if (died.a || died.b) break;
            }
            // A real fight lasts: if both attack commands ended (target escaped/gave up being
            // chased) and nobody died, RE-LAUNCH both attacks instead of declaring it over.
            // The fight only ends on a death or the full timeout — no early "done".
            if (launched.jobs.every(j => j.status !== 'running')) {
                if (Date.now() - t0 > timeout_ms - 2000) break;
                launched = this.runParallel([
                    { agent: a, name: 'attack', params: { target: { player: b } }, timeout_ms: timeout_ms + 10000 },
                    { agent: b, name: 'attack', params: { target: { player: a } }, timeout_ms: timeout_ms + 10000 },
                ]);
            }
            await sleep(400);
        }
        const both_damaged = min_hp.a < (start_hp.a ?? Infinity) && min_hp.b < (start_hp.b ?? Infinity);
        const concurrent = both_damaged && first_damage.a !== null && first_damage.b !== null && Math.abs(first_damage.a - first_damage.b) < 1500;
        await Promise.all([a, b].map(who => this.runCommand(who, 'stop', {}, { timeout_ms: 8000 }).catch(() => {})));
        const report = {
            a, b, weapons: { a: wa.equipped ?? null, b: wb.equipped ?? null }, launched_at: launched.emitted_at,
            approach_outcomes: approach.jobs.map(j => j.outcome ?? j.status),
            start_hp, min_hp: { a: min_hp.a === Infinity ? null : min_hp.a, b: min_hp.b === Infinity ? null : min_hp.b },
            first_damage_ms: first_damage, both_damaged, concurrent_damage: concurrent,
            winner: died.a ? b : died.b ? a : null,
            samples: samples.slice(0, 200), sample_count: samples.length,
            honest_limit: 'knockback: compare a_pos/b_pos between samples around first damage (positions included per sample)',
        };
        try { this.store?.addEvent(a, 'fight_match', { opponent: b, concurrent }); this.store?.addEvent(b, 'fight_match', { opponent: a, concurrent }); } catch { /* ignore */ }
        return report;
    }

    _savedProfile(name) {
        if (!this.store || !name) return null;
        try { return this.store.get(name); } catch { return null; }
    }

    getBotMemory(agent_name) {
        if (!this.store) return { error: 'Bot memory store is not configured in this bridge.' };
        const name = agent_name ?? this.defaultAgentName();
        if (!name) return { error: 'No bot named. Call start_bot first.' };
        try { return { agent: name, memory: this.store.get(name) }; } catch (e) { return { error: e.message }; }
    }

    setBotTask(agent_name, task) {
        if (!this.store) return { error: 'Bot memory store is not configured in this bridge.' };
        const name = agent_name ?? this.defaultAgentName();
        if (!name) return { error: 'No bot named. Call start_bot first.' };
        try {
            const record = task?.clear ? this.store.clearTask(name) : this.store.setTask(name, task);
            return { agent: name, current_task: record.currentTask };
        } catch (e) { return { error: e.message }; }
    }

    completeBotStep(agent_name, step, note) {
        if (!this.store) return { error: 'Bot memory store is not configured in this bridge.' };
        const name = agent_name ?? this.defaultAgentName();
        if (!name) return { error: 'No bot named. Call start_bot first.' };
        try { return { agent: name, current_task: this.store.completeStep(name, step, note).currentTask }; }
        catch (e) { return { error: e.message }; }
    }

    setBotProfile(agent_name, personality, note) {
        if (!this.store) return { error: 'Bot memory store is not configured in this bridge.' };
        const name = agent_name ?? this.defaultAgentName();
        if (!name) return { error: 'No bot named. Call start_bot first.' };
        try { return { agent: name, memory: this.store.setProfile(name, { personality, note }) }; }
        catch (e) { return { error: e.message }; }
    }

    async stopAgent(agent_name) {
        const name = agent_name ?? this.defaultAgentName();
        if (!name) return { error: 'No bot named to stop.' };
        if (!(await this._ensureConnected(3000))) return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        this.socket.emit('stop-agent', name);
        try { this.store?.addEvent(name, 'stopped', {}); } catch { /* ignore */ }
        return { status: 'stopped', agent: name };
    }

    status() {
        return {
            mindserver_port: this.mindserver_port,
            mindserver_connected: !!this.socket?.connected,
            spawned_by_mcp: !!this.child,
            pid: this.child?.pid ?? null,
            agents: this.agents,
            default_agent: this.defaultAgentName(),
            child_info: this.child_info,
            recent_bot_output: this.bot_output.slice(-20),
            inbox_unread: this.inbox.filter(i => !i.read && i.kind !== 'noise').length,
            chat_watch: this.chat_watch,
            recent_events: this.events.slice(-20),
            running_jobs: [...this.jobs.values()].filter(j => j.status === 'running').length,
        };
    }

    _agentInGame(name) {
        return this.agents.some(a => a.name === name && a.in_game) || !!this.states[name]?.gameplay;
    }

    async _waitForAgent(name, timeout_ms) {
        const deadline = Date.now() + timeout_ms;
        while (Date.now() < deadline) {
            if (this.child && this.child.exitCode !== null) return false;
            if (this._agentInGame(name)) return true;
            await sleep(250);
        }
        return this._agentInGame(name);
    }

    _spawnBot({ host, port, username, auth, minecraft_version }) {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-mcp-'));
        const profile_path = path.join(dir, `${username}.json`);
        const log_path = path.join(dir, 'main.log');
        writeFileSync(profile_path, JSON.stringify({
            name: username,
            model: { api: 'mock' }, // the keyless scripted model: the MCP caller is the brain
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
            render_bot_view: false, // headless: no web UI is watching an MCP-spawned bot
            narrate_behavior: false, // (T10) no 'Picking up item!' / mode lines / 'Exiting.' in game chat; the brain speaks
        };
        const log_fd = openSync(log_path, 'w');
        const node_path = resolveBotNode(process.execPath, process.version, this.env);
        const child = spawn(node_path, ['main.js'], {
            cwd: repo_root,
            env: { ...this.env, SETTINGS_JSON: JSON.stringify(settings) },
            stdio: ['ignore', log_fd, log_fd],
            windowsHide: true,
        });
        closeSync(log_fd);
        child.on('exit', (code) => {
            this.log(`main.js exited with code ${code}; log at ${log_path}`);
            if (this.child === child) { this.child = null; }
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

    _readLogTail(lines = 20) {
        try {
            return readFileSync(this.child_info.log_path, 'utf8').split('\n').slice(-lines).join('\n');
        } catch {
            return '(no log)';
        }
    }

    /**
     * Fail-fast: main.js (the MindServer) stays alive even when the agent child died,
     * so the spawn loop must watch the log, not just child.exitCode — otherwise a wrong
     * LAN port burns the full 90s spawn timeout and the MCP host times out first (~60s).
     * Returns a plain-language error string, or null while the bot may still join.
     */
    _fatalSpawnError(host, port) {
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

    /**
     * Starts the bot at a Minecraft LAN address, or reuses the one already running.
     * Missing address/username comes back as needs_input for the agent to ask about —
     * an address is never guessed.
     */
    async startBot(input = {}) {
        const resolved = resolveStartInput(input, this.env);
        if (!resolved.ok) return resolved.needs_input ? { status: 'needs_input', needs_input: resolved.needs_input } : { status: 'error', error: resolved.error };
        const { host, port, username } = resolved;

        // A MindServer that is already up: reuse its agent instead of spawning a second main.js.
        let already_up = false;
        try {
            await this.connect(1500);
            already_up = true;
        } catch {
            already_up = false;
            this.socket?.disconnect?.();
            this.socket = null;
        }
        if (already_up) {
            const agents = await this.listAgents();
            const existing = agents.find(a => a.name === username);
            if (existing) {
                if (!existing.in_game) this.socket.emit('start-agent', username);
                if (await this._waitForAgent(username, 30000)) {
                    try { this.store?.addEvent(username, 'started', { reused: true }); } catch { /* ignore */ }
                    return { status: 'running', reused: true, username, host, port, auth: resolved.auth, saved_profile: this._savedProfile(username) };
                }
                return { status: 'error', error: `${username} is registered but did not join the game. Call bot_status to check.` };
            }
            if (agents.length) {
                // Second bot joins the SAME MindServer via its create-agent API.
                const created = await this._emitAck('create-agent', 30000, {
                    profile: { name: username, model: { api: 'mock' } },
                    host, port, auth: resolved.auth,
                    minecraft_version: resolved.minecraft_version ?? 'auto',
                    load_memory: false, init_message: '', render_bot_view: false, narrate_behavior: false, // (T10)
                });
                if (created?.error) return { status: 'error', error: `create-agent for ${username} failed: ${created.error}` };
                if (created && created.success === false)
                    return { status: 'error', error: `create-agent for ${username} failed: ${created.error ?? 'unknown error'}` };
                if (await this._waitForAgent(username, 45000)) {
                    try { this.store?.addEvent(username, 'started', { created: true }); } catch { /* ignore */ }
                    return { status: 'running', reused: false, created: true, username, host, port, auth: resolved.auth, saved_profile: this._savedProfile(username) };
                }
                return { status: 'error', error: `${username} was created but did not join the game. Call bot_status to check.` };
            }
            // A MindServer with no agents: fall through and spawn would clash on the port.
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
                if (this.child === child) this.child = null;
                return { status: 'error', error: fatal };
            }
            try {
                await this.connect(2000);
                if (this._agentInGame(username)) {
                    try { this.store?.addEvent(username, 'started', { reused: false }); } catch { /* ignore */ }
                    return { status: 'running', reused: false, username, host, port, auth: resolved.auth, pid: child.pid, saved_profile: this._savedProfile(username) };
                }
            } catch { /* not up yet */ }
            await sleep(400);
        }
        return { status: 'error', error: `The bot did not join within ${this.spawn_timeout_ms / 1000}s. Is the Minecraft world open to LAN at ${host}:${port}?\nLast output:\n${this._readLogTail()}` };
    }

    _killChildTree(child) {
        if (!child || child.exitCode !== null) return;
        if (process.platform === 'win32') {
            try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore', windowsHide: true }); return; } catch { /* fall through */ }
        }
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* already gone */ } }, 3000).unref?.();
    }

    /** Stops the bot. A bot this bridge spawned is killed with its process; a reused one is only stopped. */
    async stopBot() {
        const spawned = this.child;
        if (spawned) {
            this._killChildTree(spawned);
            const deadline = Date.now() + 8000;
            while (spawned.exitCode === null && Date.now() < deadline) await sleep(200);
            if (spawned.exitCode === null) this._killChildTree(spawned);
            if (this.child === spawned) this.child = null;
            this.socket?.disconnect?.();
            this.socket = null;
            return { status: 'stopped', mode: 'spawned', note: 'The bot process started by this MCP server was stopped.' };
        }
        if (this.socket?.connected) {
            const name = this.defaultAgentName();
            if (name) this.socket.emit('stop-agent', name);
            return { status: 'stopped', mode: 'agent-only', agent: name, note: 'The agent was stopped. Its MindServer (started outside this MCP server) is still running.' };
        }
        return { status: 'not-running', note: 'No bot was started by this MCP server and no MindServer is reachable.' };
    }

    /** On MCP exit: clean up the spawned bot unless told to keep it running. */
    async close() {
        if (this.child && this.env.MCP_KEEP_BOT_RUNNING !== '1') await this.stopBot();
        this.socket?.disconnect?.();
        this.socket = null;
    }
}
