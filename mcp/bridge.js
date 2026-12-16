// The bridge between this MCP server and a running MindCraft MindServer.
//
// No model of its own: the caller (an MCP host agent) is the brain. The bridge talks to
// the MindServer over the same socket.io events the web page uses (send-message,
// run-command, get-commands, get-agent-statuses, listen-to-agents), and can spawn/stop
// `node main.js` itself with the keyless mock model when no MindServer is already up.
// Existing repo code is only imported, never modified.

import { spawn, execSync } from 'child_process';
import { existsSync, openSync, closeSync, readFileSync, writeFileSync, mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { io } from 'socket.io-client';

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
    }

    _createSocket() {
        const socket = this._socket_factory(`http://localhost:${this.mindserver_port}`, { reconnection: false });
        socket.on('agents-status', (agents) => { this.agents = Array.isArray(agents) ? agents : []; });
        socket.on('state-update', (states) => { if (states && typeof states === 'object') this.states = states; });
        // The MindServer rebroadcasts agent chat/print output as 'bot-output'; without this
        // listener in-game chat died in the bot log and never reached the MCP host.
        socket.on('bot-output', (agentName, message) => {
            this.bot_output.push({ agent: agentName, message: String(message), at: new Date().toISOString() });
            if (this.bot_output.length > 200) this.bot_output.splice(0, this.bot_output.length - 200);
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
            socket.on('connect', () => { clearTimeout(timer); resolve(); });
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
            if (state && !state.error) return state;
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
    async runCommand(agent_name, name, params = {}, { timeout_ms = DEFAULT_COMMAND_TIMEOUT_MS } = {}) {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { result: null, error: 'No agent to run the command on. Call start_bot first.' };
        if (!(await this._ensureConnected(3000)))
            return { result: null, error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        const res = await this._emitAck('run-command', timeout_ms, agent, { from: 'MCP', name, params: params ?? {} });
        return { result: res?.result ?? null, error: res?.error ?? null };
    }

    async sendChat(agent_name, message, from = 'MCP') {
        const agent = agent_name ?? this.defaultAgentName();
        if (!agent) return { error: 'No agent to send chat to. Call start_bot first.' };
        if (!(await this._ensureConnected(3000))) return { error: `MindServer on port ${this.mindserver_port} is not reachable.` };
        this.socket.emit('send-message', agent, { from, message: String(message) });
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
                if (await this._waitForAgent(username, 30000))
                    return { status: 'running', reused: true, username, host, port, auth: resolved.auth };
                return { status: 'error', error: `${username} is registered but did not join the game. Call bot_status to check.` };
            }
            if (agents.length) {
                const names = agents.map(a => a.name).join(', ');
                return { status: 'error', error: `A MindServer is already running on port ${this.mindserver_port} with agent(s): ${names}. Pass that username to start_bot to reuse it, or stop_bot first.` };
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
                if (this._agentInGame(username))
                    return { status: 'running', reused: false, username, host, port, auth: resolved.auth, pid: child.pid };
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
