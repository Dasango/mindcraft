import { HumanPolishController } from './human_polish.js';
import { System1Controller, type System1Digest } from '../brain/bt.js';
import { ActionProgressWatchdog } from './watchdog.js';

type EnvLike = Record<string, string | undefined>;

export interface ReflexOptions {
    enabled?: boolean;
    wanderEnabled?: boolean;
    drownEnabled?: boolean;
    watchdogEnabled?: boolean;
    idleMs?: number;
    tickMs?: number;
    wanderRadius?: number;
    wanderSeconds?: number;
    wanderCooldownMs?: number;
    rescueCooldownMs?: number;
    stallThresholdMs?: number;
    recoveryGraceMs?: number;
    actionEndGraceMs?: number;
    now?: () => number;
    log?: (msg: string) => void;
}

export interface ReflexBridge {
    states: Record<string, any>;
    agents?: Array<{ name: string; in_game?: boolean }>;
    jobs?: Map<string, { agent?: string; name?: string; status?: string }>;
    last_activity_at?: Record<string, number>;
    in_flight_commands?: Record<string, number>;
    block_changes?: { recentStructured?(agent: string): any[] };
    env?: EnvLike;
    _recordLifecycleEvent?(type: any, agent: any, detail: any, at: string): void;
    runCommand(agent: string, name: string, params?: Record<string, unknown>, opts?: Record<string, unknown>): Promise<any>;
}

const OFF = new Set(['0', 'false', 'off', 'no']);
const isOff = (v: string | undefined) => typeof v === 'string' && OFF.has(v.trim().toLowerCase());

export const FLUID_NAMES = new Set(['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);

export const PASSIVE_TOOLS = new Set([
    'wait_for_chat', 'get_state', 'bot_status', 'list_agents', 'get_history', 'get_bot_memory', 'inbox', 'bot_events',
    'job_status', 'list_jobs', 'get_vision', 'brain_status', 'list_plans', 'load_skill',
    'take_screenshot', 'inspect_shelter', 'verify_structure', 'recall_memory',
    'blockAt', 'scanBlocks', 'inventory', 'stats', 'nearbyBlocks', 'describeBlocks', 'entities',
    'craftable', 'getCraftingPlan', 'locate', 'viewChest', 'modes', 'getInventory', 'getPosition',
]);

const STOP_TOOLS = new Set(['stop_agent', 'stop_wander', 'stop_bot']);

export function isPassiveTool(name: string, args: any = {}): boolean {
    if (PASSIVE_TOOLS.has(name)) return true;
    return name === 'run_command' && typeof args?.name === 'string' && PASSIVE_TOOLS.has(args.name);
}

export function resolveReflexConfig(env: EnvLike = {}, brainEnabled = true) {
    const forced = typeof env.MCP_IDLE_REFLEX === 'string' && ['1', 'true', 'on', 'yes'].includes(env.MCP_IDLE_REFLEX.trim().toLowerCase());
    const enabled = forced || !brainEnabled;
    const rawIdle = env.MCP_IDLE_MS !== undefined ? Number(env.MCP_IDLE_MS) : NaN;
    const idleMs = Number.isFinite(rawIdle) && rawIdle > 0 ? Math.floor(rawIdle) : undefined;
    return {
        enabled,
        wanderEnabled: enabled && !isOff(env.MCP_IDLE_WANDER),
        drownEnabled: enabled && !isOff(env.MCP_ANTI_DROWN),
        ...(idleMs !== undefined ? { idleMs } : {}),
    };
}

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
    watchdogEnabled: boolean;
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
    system1: System1Controller;
    humanPolish: HumanPolishController;
    watchdog: ActionProgressWatchdog;

    constructor(bridge: ReflexBridge, opts: ReflexOptions = {}) {
        this.bridge = bridge;
        this.enabled = opts.enabled ?? true;
        this.wanderEnabled = opts.wanderEnabled ?? true;
        this.drownEnabled = opts.drownEnabled ?? true;
        this.watchdogEnabled = opts.watchdogEnabled ?? (this.enabled && !isOff(bridge?.env?.MCP_WATCHDOG));
        this.idleMs = opts.idleMs ?? 60000;
        this.tickMs = opts.tickMs ?? 2000;
        this.wanderRadius = opts.wanderRadius ?? 7;
        this.wanderSeconds = opts.wanderSeconds ?? 12;
        this.wanderCooldownMs = opts.wanderCooldownMs ?? 15000;
        this.rescueCooldownMs = opts.rescueCooldownMs ?? 8000;
        this.now = opts.now ?? (() => Date.now());
        this.log = opts.log ?? ((m) => console.error(m));
        this.system1 = new System1Controller({ now: this.now });
        this.humanPolish = new HumanPolishController(this.now);
        this.watchdog = new ActionProgressWatchdog({
            stallThresholdMs: opts.stallThresholdMs,
            recoveryGraceMs: opts.recoveryGraceMs,
            actionEndGraceMs: opts.actionEndGraceMs,
            now: this.now,
        });
    }

    start() {
        if (!this.enabled || this.timer || (!this.wanderEnabled && !this.drownEnabled && !this.watchdogEnabled)) return false;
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
        this.system1.clear();
        this.humanPolish.clear();
        this.watchdog.clear();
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

    onToolStart(name: string, args: any = {}) {
        if (!this.enabled || this.stopped || isPassiveTool(name, args)) return;
        const actionName = name === 'run_command' && typeof args?.name === 'string' ? args.name : name;
        for (const n of this.names(args)) {
            const b = this.bot(n);
            b.acting++;
            b.lastActive = this.now();
            if (this.watchdogEnabled) {
                this.watchdog.onActionStart(n, actionName, this.bridge.states?.[n]);
            }
            if (b.wanderRunning) {
                b.wanderRunning = false;
                b.lastWanderEnd = this.now();
                if (STOP_TOOLS.has(name)) {
                    Promise.resolve().then(() => this.bridge.runCommand(n, 'stop', {}, { timeout_ms: 5000, _reflex: true })).catch(() => {});
                }
            }
        }
    }

    onToolEnd(name: string, args: any = {}, outcome?: { ok?: boolean; error?: string | null }) {
        if (!this.enabled || this.stopped) return;
        const passive = isPassiveTool(name, args);
        const actionName = name === 'run_command' && typeof args?.name === 'string' ? args.name : name;
        for (const n of this.names(args)) {
            const b = this.bot(n);
            if (!passive) b.acting = Math.max(0, b.acting - 1);
            if (!passive) b.lastActive = this.now();
            if (!passive && this.watchdogEnabled && outcome) {
                this.watchdog.onActionEnd(n, actionName, outcome, this.bridge.states?.[n]);
            }
            if (name === 'stop_bot') {
                this.bots.delete(n);
                this.watchdog.clear(n);
            }
        }
        if (name === 'stop_bot' && !args?.agent) {
            this.bots.clear();
            this.watchdog.clear();
        }
    }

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

    private activeJob(name: string): { name?: string } | null {
        const jobs = this.bridge.jobs;
        if (!jobs || typeof jobs.values !== 'function') return null;
        for (const j of jobs.values()) if (j && j.agent === name && j.status === 'running') return j;
        return null;
    }

    private jobRunning(name: string): boolean {
        return this.activeJob(name) !== null;
    }

    private commandInFlight(name: string): boolean {
        return (this.bridge.in_flight_commands?.[name] ?? 0) > 0;
    }

    getSystem1Status(agent?: string): System1Digest | System1Digest[] {
        if (agent) return this.system1.getDigest(agent, this.bridge.states?.[agent]);
        return this.system1.listDigests(this.bridge.states);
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

        if (b.wanderRunning && (!isBotIdle(state) ? false : now - b.wanderStarted > (this.wanderSeconds + 5) * 1000)) {
            b.wanderRunning = false;
            b.lastWanderEnd = now;
        }
        if (b.wanderRunning && state.action?.isIdle === true && now - b.wanderStarted > 3000) {
            b.wanderRunning = false;
            b.lastWanderEnd = now;
        }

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
                        await this.bridge.runCommand(name, 'stop', {}, { timeout_ms: 5000, _reflex: true }).catch(() => {});
                        await this.bridge.runCommand(name, 'goToSurface', {}, { timeout_ms: 30000, _reflex: true });
                    } catch { }
                    finally { b.rescuing = false; b.lastActive = this.now(); }
                    return;
                }
            }
            if (b.wetTicks > 0) return;
        }

        if (this.watchdogEnabled) {
            const job = this.activeJob(name);
            const blockChangeCount = this.bridge.block_changes?.recentStructured?.(name)?.length ?? 0;
            const decision = this.watchdog.evaluate({
                agent: name,
                state,
                isIdle: isBotIdle(state),
                actingCount: b.acting,
                commandInFlight: this.commandInFlight(name),
                jobRunning: job !== null,
                activeJobName: job?.name ?? null,
                wanderRunning: b.wanderRunning,
                rescuing: b.rescuing,
                blockChangeCount,
            });
            if (decision.kind === 'recover') {
                try {
                    const btRes = await this.system1.tick(name, state, this.bridge);
                    if (btRes !== 'success') {
                        await this.bridge.runCommand(name, 'moveAway', { distance: 2 }, { timeout_ms: 6000, _reflex: true }).catch(() => {});
                    }
                } catch { }
                this.watchdog.onRecoveryComplete(name, this.bridge.states?.[name] ?? state);
                return;
            }
            if (decision.kind === 'wake') {
                this.bridge._recordLifecycleEvent?.(decision.signal.type, name, decision.signal.detail, decision.signal.at);
            }
        }

        if (b.acting === 0 && !b.rescuing && !this.commandInFlight(name) && isBotIdle(state) && !this.jobRunning(name)) {
            const btStatus = await this.system1.tick(name, state, this.bridge);
            if (btStatus === 'success' && this.system1.getDigest(name, state).active_branch === 'evade_hazard') return;
        }

        if (!this.wanderEnabled) return;
        if (b.acting > 0 || b.wanderRunning || b.rescuing || this.commandInFlight(name)) return;
        const bridgeActivity = this.bridge.last_activity_at?.[name] ?? 0;
        const lastActive = Math.max(b.lastActive, bridgeActivity);
        if (now - lastActive < this.idleMs) return;
        if (now - b.lastWanderEnd < this.wanderCooldownMs) return;
        if (!isBotIdle(state) || this.jobRunning(name)) return;
        const legs = state.surroundings?.legs;
        if (typeof legs === 'string' && FLUID_NAMES.has(legs)) return;
        b.wanderRunning = true;
        b.wanderStarted = now;
        this.log(`mindcraft-mcp reflex: ${name} idle for ${Math.round((now - lastActive) / 1000)} s; gentle wander`);
        Promise.resolve()
            .then(() => this.bridge.runCommand(name, 'wander', { seconds: this.wanderSeconds, radius: this.wanderRadius }, { timeout_ms: (this.wanderSeconds + 20) * 1000, _reflex: true }))
            .catch(() => {})
            .finally(() => { b.wanderRunning = false; b.lastWanderEnd = this.now(); });
    }
}
