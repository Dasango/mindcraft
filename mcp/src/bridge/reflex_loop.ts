// Zero-LLM idle reflexes for agent-agnostic mode (MINDCRAFT_BRAIN=0).
//
// When an external agent (OpenCode, Claude Code, Codex, Pi, Grok Bot, ...) drives the bot, the built-in brain is
// off, and with it its idle wander. This loop keeps the bot alive-looking and safe with NO model calls:
//   - gentle idle wander: after ~20 s without an acting MCP tool call or player chat, and only while the bot is
//     idle, start a short wander (radius 7, 12 s). Any acting tool call stops it right away.
//   - anti-drowning: if the bot's head is under water and it is idle (or only doing the idle wander), stop and
//     swim up to the surface / shore (!goToSurface). If it is busy with the agent's own action, it is left alone.
// Reads only the cached state-update snapshots (no extra requests), ticks every 2 s, timers are unref'd.

type EnvLike = Record<string, string | undefined>;

export interface ReflexOptions {
    enabled?: boolean;
    wanderEnabled?: boolean;
    drownEnabled?: boolean;
    idleMs?: number;
    tickMs?: number;
    wanderRadius?: number;
    wanderSeconds?: number;
    wanderCooldownMs?: number;
    rescueCooldownMs?: number;
    now?: () => number;
    log?: (msg: string) => void;
}

export interface ReflexBridge {
    states: Record<string, any>;
    agents?: Array<{ name: string; in_game?: boolean }>;
    jobs?: Map<string, { agent?: string; status?: string }>;
    env?: EnvLike;
    runCommand(agent: string, name: string, params?: Record<string, unknown>, opts?: Record<string, unknown>): Promise<any>;
}

const OFF = new Set(['0', 'false', 'off', 'no']);
const isOff = (v: string | undefined) => typeof v === 'string' && OFF.has(v.trim().toLowerCase());

export const FLUID_NAMES = new Set(['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);

/** Tools that only read / listen: they do not count as the agent driving the bot. */
export const PASSIVE_TOOLS = new Set([
    'wait_for_chat', 'get_state', 'bot_status', 'list_agents', 'get_history', 'get_bot_memory', 'inbox', 'bot_events',
    'job_status', 'list_jobs', 'get_vision', 'brain_status',
]);

const STOP_TOOLS = new Set(['stop_agent', 'stop_wander', 'stop_bot']);

export function isPassiveTool(name: string): boolean {
    return PASSIVE_TOOLS.has(name);
}

/** Resolve reflex settings from env. Active only in agent-agnostic mode unless MCP_IDLE_REFLEX=1. */
export function resolveReflexConfig(env: EnvLike = {}, brainEnabled = true) {
    const forced = typeof env.MCP_IDLE_REFLEX === 'string' && ['1', 'true', 'on', 'yes'].includes(env.MCP_IDLE_REFLEX.trim().toLowerCase());
    const enabled = forced || !brainEnabled;
    return {
        enabled,
        wanderEnabled: enabled && !isOff(env.MCP_IDLE_WANDER),
        drownEnabled: enabled && !isOff(env.MCP_ANTI_DROWN),
    };
}

/** Head under water according to the cached full state (surroundings.head). */
export function isHeadUnderwater(state: any): boolean {
    const head = state?.surroundings?.head;
    return typeof head === 'string' && FLUID_NAMES.has(head);
}

export function isBotIdle(state: any): boolean {
    if (!state?.gameplay) return false;
    if ((state.gameplay.health ?? 1) <= 0) return false;
    const a = state.action ?? {};
    if (a.isIdle === true) return true;
    return a.kind === 'idle' || a.current === 'Idle' || a.current === undefined && a.kind === undefined;
}

interface BotReflexState {
    lastActive: number;
    acting: number;
    wanderRunning: boolean;
    wanderStarted: number;
    lastWanderEnd: number;
    lastRescue: number;
    wetTicks: number;
    rescuing: boolean;
}

export class IdleReflexLoop {
    bridge: ReflexBridge;
    enabled: boolean;
    wanderEnabled: boolean;
    drownEnabled: boolean;
    idleMs: number;
    tickMs: number;
    wanderRadius: number;
    wanderSeconds: number;
    wanderCooldownMs: number;
    rescueCooldownMs: number;
    now: () => number;
    log: (msg: string) => void;
    bots = new Map<string, BotReflexState>();
    timer: ReturnType<typeof setInterval> | null = null;
    stopped = false;
    ticking = false;

    constructor(bridge: ReflexBridge, opts: ReflexOptions = {}) {
        this.bridge = bridge;
        this.enabled = opts.enabled ?? true;
        this.wanderEnabled = opts.wanderEnabled ?? true;
        this.drownEnabled = opts.drownEnabled ?? true;
        this.idleMs = opts.idleMs ?? 20000;
        this.tickMs = opts.tickMs ?? 2000;
        this.wanderRadius = opts.wanderRadius ?? 7;
        this.wanderSeconds = opts.wanderSeconds ?? 12;
        this.wanderCooldownMs = opts.wanderCooldownMs ?? 15000;
        this.rescueCooldownMs = opts.rescueCooldownMs ?? 8000;
        this.now = opts.now ?? (() => Date.now());
        this.log = opts.log ?? ((m) => console.error(m));
    }

    start() {
        if (!this.enabled || this.timer || (!this.wanderEnabled && !this.drownEnabled)) return false;
        this.stopped = false;
        this.timer = setInterval(() => { this.tick().catch(() => {}); }, this.tickMs);
        (this.timer as any).unref?.();
        return true;
    }

    stop() {
        this.stopped = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.bots.clear();
    }

    private bot(name: string): BotReflexState {
        let b = this.bots.get(name);
        if (!b) {
            b = { lastActive: this.now(), acting: 0, wanderRunning: false, wanderStarted: 0, lastWanderEnd: 0, lastRescue: 0, wetTicks: 0, rescuing: false };
            this.bots.set(name, b);
        }
        return b;
    }

    private names(args: any): string[] {
        const a = args?.agent;
        if (typeof a === 'string' && a) return [a];
        const known = new Set<string>([...Object.keys(this.bridge.states ?? {}), ...this.bots.keys()]);
        return [...known];
    }

    /** An MCP tool call started. Acting tools reset the idle clock and stop a running idle wander. */
    onToolStart(name: string, args: any = {}) {
        if (!this.enabled || this.stopped || isPassiveTool(name)) return;
        for (const n of this.names(args)) {
            const b = this.bot(n);
            b.acting++;
            b.lastActive = this.now();
            if (b.wanderRunning) {
                // The agent's own command interrupts the wander action by itself. No '!stop' here: a late stop
                // could cancel the agent's command instead. Read-only tools (stop, set_mode) are the exception.
                b.wanderRunning = false;
                b.lastWanderEnd = this.now();
                if (STOP_TOOLS.has(name)) {
                    Promise.resolve().then(() => this.bridge.runCommand(n, 'stop', {}, { timeout_ms: 5000 })).catch(() => {});
                }
            }
        }
    }

    onToolEnd(name: string, args: any = {}) {
        if (!this.enabled || this.stopped) return;
        const passive = isPassiveTool(name);
        for (const n of this.names(args)) {
            const b = this.bot(n);
            if (!passive) b.acting = Math.max(0, b.acting - 1);
            if (!passive) b.lastActive = this.now();
            if (name === 'stop_bot') this.bots.delete(n);
        }
        if (name === 'stop_bot' && !args?.agent) this.bots.clear();
    }

    /** Player chat arrived: the agent is about to react, so reset the idle clock. */
    onChat(agent?: string) {
        if (!this.enabled || this.stopped) return;
        const list = agent ? [agent] : [...this.bots.keys()];
        for (const n of list) this.bot(n).lastActive = this.now();
    }

    private connected(name: string): boolean {
        const list = this.bridge.agents;
        if (Array.isArray(list) && list.length > 0) {
            const a = list.find(x => x?.name === name);
            if (a && a.in_game === false) return false;
        }
        return !!this.bridge.states?.[name]?.gameplay;
    }

    private jobRunning(name: string): boolean {
        const jobs = this.bridge.jobs;
        if (!jobs || typeof jobs.values !== 'function') return false;
        for (const j of jobs.values()) if (j && j.agent === name && j.status === 'running') return true;
        return false;
    }

    async tick() {
        if (!this.enabled || this.stopped || this.ticking) return;
        this.ticking = true;
        try {
            for (const [name, state] of Object.entries(this.bridge.states ?? {})) {
                if (this.stopped) break;
                await this.tickBot(name, state);
            }
        } finally {
            this.ticking = false;
        }
    }

    async tickBot(name: string, state: any) {
        if (!state?.gameplay) return;
        const b = this.bot(name);
        const now = this.now();
        if (!this.connected(name)) { b.wanderRunning = false; return; }

        // track whether our idle wander is still going
        if (b.wanderRunning && (!isBotIdle(state) ? false : now - b.wanderStarted > (this.wanderSeconds + 5) * 1000)) {
            b.wanderRunning = false;
            b.lastWanderEnd = now;
        }
        if (b.wanderRunning && state.action?.isIdle === true && now - b.wanderStarted > 3000) {
            b.wanderRunning = false;
            b.lastWanderEnd = now;
        }

        // --- anti-drowning ---
        if (this.drownEnabled) {
            if (isHeadUnderwater(state) && (state.gameplay.health ?? 1) > 0) b.wetTicks++;
            else b.wetTicks = 0;
            if (b.wetTicks >= 2 && !b.rescuing && now - b.lastRescue >= this.rescueCooldownMs) {
                const idle = isBotIdle(state);
                if (idle || b.wanderRunning) {
                    b.rescuing = true;
                    b.lastRescue = now;
                    b.wanderRunning = false;
                    try {
                        this.log(`mindcraft-mcp reflex: ${name} is underwater and idle; swimming up to the surface`);
                        await this.bridge.runCommand(name, 'stop', {}, { timeout_ms: 5000 }).catch(() => {});
                        await this.bridge.runCommand(name, 'goToSurface', {}, { timeout_ms: 30000 });
                    } catch { /* never break the server */ }
                    finally { b.rescuing = false; b.lastActive = this.now(); }
                    return;
                }
            }
            if (b.wetTicks > 0) return; // never wander while submerged
        }

        // --- gentle idle wander ---
        if (!this.wanderEnabled) return;
        if (b.acting > 0 || b.wanderRunning || b.rescuing) return;
        if (now - b.lastActive < this.idleMs) return;
        if (now - b.lastWanderEnd < this.wanderCooldownMs) return;
        if (!isBotIdle(state) || this.jobRunning(name)) return;
        const legs = state.surroundings?.legs;
        if (typeof legs === 'string' && FLUID_NAMES.has(legs)) return; // in water: leave it to anti-drowning / the agent
        b.wanderRunning = true;
        b.wanderStarted = now;
        this.log(`mindcraft-mcp reflex: ${name} idle for ${Math.round((now - b.lastActive) / 1000)} s; gentle wander`);
        Promise.resolve()
            .then(() => this.bridge.runCommand(name, 'wander', { seconds: this.wanderSeconds, radius: this.wanderRadius }, { timeout_ms: (this.wanderSeconds + 20) * 1000 }))
            .catch(() => {})
            .finally(() => { b.wanderRunning = false; b.lastWanderEnd = this.now(); });
    }
}
