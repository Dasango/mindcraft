import { bestCarriedFood } from '../bridge/survival_instincts.js';

export type BtStatus = 'success' | 'failure' | 'running';

export interface BtPosition {
    x: number;
    y: number;
    z: number;
}

export interface BtStateSnapshot {
    gameplay?: {
        health?: number;
        hunger?: number;
        food?: number;
        position?: BtPosition;
        timeOfDay?: number;
        isNight?: boolean;
        onFire?: boolean;
    };
    inventory?: {
        counts?: Record<string, number>;
    };
    surroundings?: {
        head?: string;
        legs?: string;
        feet?: string;
        below?: string;
        light?: number;
        blocks?: string[];
    };
    nearby?: {
        entities?: Array<{ name?: string; type?: string; distance?: number; hostile?: boolean; kind?: string; position?: BtPosition }>;
        players?: Array<{ name?: string; distance?: number; position?: BtPosition }>;
    };
    action?: {
        isIdle?: boolean;
        kind?: string;
        current?: string;
    };
    shelter?: {
        enclosed?: boolean;
        roofed?: boolean;
    };
}

export interface BtActionExecutor {
    runCommand(agent: string, name: string, params?: Record<string, unknown>, opts?: Record<string, unknown>): Promise<any>;
}

export interface BtWakeEvent {
    type: 'critical_health' | 'hazard' | 'stuck' | 'night_exposed' | 'hunger_no_food';
    agent: string;
    at: number;
    detail: Record<string, unknown>;
}

export interface BtContext {
    agent: string;
    state: BtStateSnapshot;
    now: number;
    counts: Record<string, number>;
    executor?: BtActionExecutor;
    cooldowns: Map<string, number>;
    stuckTicks: number;
    activeBranch: string | null;
    wakeEvents: BtWakeEvent[];
    emitWake(type: BtWakeEvent['type'], detail: Record<string, unknown>): void;
}

export interface BtNode {
    name: string;
    tick(ctx: BtContext): Promise<BtStatus> | BtStatus;
}

export class ConditionNode implements BtNode {
    name: string;
    private readonly predicate: (ctx: BtContext) => boolean;

    constructor(name: string, predicate: (ctx: BtContext) => boolean) {
        this.name = name;
        this.predicate = predicate;
    }

    tick(ctx: BtContext): BtStatus {
        return this.predicate(ctx) ? 'success' : 'failure';
    }
}

export class ActionNode implements BtNode {
    name: string;
    private readonly fn: (ctx: BtContext) => Promise<BtStatus> | BtStatus;

    constructor(name: string, fn: (ctx: BtContext) => Promise<BtStatus> | BtStatus) {
        this.name = name;
        this.fn = fn;
    }

    async tick(ctx: BtContext): Promise<BtStatus> {
        ctx.activeBranch = this.name;
        return await this.fn(ctx);
    }
}

export class SequenceNode implements BtNode {
    name: string;
    private readonly children: BtNode[];

    constructor(name: string, children: BtNode[]) {
        this.name = name;
        this.children = children;
    }

    async tick(ctx: BtContext): Promise<BtStatus> {
        for (const child of this.children) {
            const st = await child.tick(ctx);
            if (st !== 'success') return st;
        }
        return 'success';
    }
}

export class SelectorNode implements BtNode {
    name: string;
    private readonly children: BtNode[];

    constructor(name: string, children: BtNode[]) {
        this.name = name;
        this.children = children;
    }

    async tick(ctx: BtContext): Promise<BtStatus> {
        for (const child of this.children) {
            const st = await child.tick(ctx);
            if (st !== 'failure') return st;
        }
        return 'failure';
    }
}

export class InverterNode implements BtNode {
    name: string;
    private readonly child: BtNode;

    constructor(name: string, child: BtNode) {
        this.name = name;
        this.child = child;
    }

    async tick(ctx: BtContext): Promise<BtStatus> {
        const st = await this.child.tick(ctx);
        if (st === 'success') return 'failure';
        if (st === 'failure') return 'success';
        return 'running';
    }
}

export class CooldownNode implements BtNode {
    name: string;
    private readonly ms: number;
    private readonly child: BtNode;

    constructor(name: string, ms: number, child: BtNode) {
        this.name = name;
        this.ms = ms;
        this.child = child;
    }

    async tick(ctx: BtContext): Promise<BtStatus> {
        const last = ctx.cooldowns.get(this.name) ?? 0;
        if (ctx.now - last < this.ms) return 'failure';
        const st = await this.child.tick(ctx);
        if (st === 'success' || st === 'running') {
            ctx.cooldowns.set(this.name, ctx.now);
        }
        return st;
    }
}

const HAZARD_BLOCKS = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'cactus', 'sweet_berry_bush', 'wither_rose']);

export function detectEnvironmentalHazard(state: BtStateSnapshot): string | null {
    if (state.gameplay?.onFire) return 'fire';
    const sur = state.surroundings;
    if (!sur) return null;
    for (const key of ['head', 'legs', 'feet', 'below'] as const) {
        const b = sur[key];
        if (typeof b === 'string' && HAZARD_BLOCKS.has(b.toLowerCase())) {
            return b.toLowerCase();
        }
    }
    return null;
}

export function detectNightExposed(state: BtStateSnapshot): boolean {
    const tod = state.gameplay?.timeOfDay;
    const isNight = state.gameplay?.isNight === true || (typeof tod === 'number' && tod >= 12500 && tod <= 23500);
    if (!isNight) return false;
    if (state.shelter?.enclosed && state.shelter?.roofed) return false;
    return true;
}

export interface SurvivalTreeOptions {
    criticalHealth?: number;
    eatThreshold?: number;
    stuckThresholdTicks?: number;
    evadeCooldownMs?: number;
    eatCooldownMs?: number;
    unstuckCooldownMs?: number;
}

export function buildSurvivalBehaviorTree(opts: SurvivalTreeOptions = {}): BtNode {
    const criticalHealth = opts.criticalHealth ?? 7;
    const eatThreshold = opts.eatThreshold ?? 14;
    const stuckThreshold = opts.stuckThresholdTicks ?? 6;
    const evadeCooldownMs = opts.evadeCooldownMs ?? 5000;
    const eatCooldownMs = opts.eatCooldownMs ?? 8000;
    const unstuckCooldownMs = opts.unstuckCooldownMs ?? 10000;

    const p0Hazard = new CooldownNode('p0_hazard_cooldown', evadeCooldownMs, new SequenceNode('p0_hazard', [
        new ConditionNode('has_env_hazard', (ctx) => detectEnvironmentalHazard(ctx.state) !== null),
        new ActionNode('evade_hazard', async (ctx): Promise<BtStatus> => {
            const hazard = detectEnvironmentalHazard(ctx.state);
            ctx.emitWake('hazard', { hazard });
            if (!ctx.executor) return 'success';
            if (hazard === 'submerged') {
                await ctx.executor.runCommand(ctx.agent, 'goToSurface', {}, { timeout_ms: 20000, _reflex: true }).catch(() => {});
                return 'success';
            }
            await ctx.executor.runCommand(ctx.agent, 'moveAway', { distance: 6 }, { timeout_ms: 10000, _reflex: true }).catch(() => {});
            return 'success';
        }),
    ]));

    const p0CriticalHealth = new CooldownNode('p0_health_cooldown', evadeCooldownMs, new SequenceNode('p0_critical_health', [
        new ConditionNode('is_critical_health', (ctx) => {
            const hp = ctx.state.gameplay?.health;
            return typeof hp === 'number' && hp > 0 && hp <= criticalHealth;
        }),
        new ActionNode('evade_critical_health', async (ctx): Promise<BtStatus> => {
            ctx.emitWake('critical_health', { health: ctx.state.gameplay?.health });
            if (!ctx.executor) return 'success';
            const food = bestCarriedFood(ctx.counts);
            if (food) {
                await ctx.executor.runCommand(ctx.agent, 'consume', { item_name: food }, { timeout_ms: 8000, _reflex: true }).catch(() => {});
            }
            await ctx.executor.runCommand(ctx.agent, 'moveAway', { distance: 10 }, { timeout_ms: 10000, _reflex: true }).catch(() => {});
            return 'success';
        }),
    ]));

    const p1Hunger = new CooldownNode('p1_eat_cooldown', eatCooldownMs, new SequenceNode('p1_hunger', [
        new ConditionNode('is_hungry', (ctx) => {
            const food = ctx.state.gameplay?.hunger ?? ctx.state.gameplay?.food;
            return typeof food === 'number' && food <= eatThreshold;
        }),
        new ActionNode('auto_eat_or_warn', async (ctx): Promise<BtStatus> => {
            const food = bestCarriedFood(ctx.counts);
            if (!food) {
                ctx.emitWake('hunger_no_food', { hunger: ctx.state.gameplay?.hunger ?? ctx.state.gameplay?.food });
                return 'failure';
            }
            if (!ctx.executor) return 'success';
            await ctx.executor.runCommand(ctx.agent, 'consume', { item_name: food }, { timeout_ms: 8000, _reflex: true }).catch(() => {});
            return 'success';
        }),
    ]));

    const p2Stuck = new CooldownNode('p2_stuck_cooldown', unstuckCooldownMs, new SequenceNode('p2_stuck', [
        new ConditionNode('is_stuck', (ctx) => ctx.stuckTicks >= stuckThreshold && ctx.state.action?.isIdle !== true),
        new ActionNode('recover_stuck', async (ctx): Promise<BtStatus> => {
            ctx.emitWake('stuck', { stuck_ticks: ctx.stuckTicks, position: ctx.state.gameplay?.position ?? null });
            if (!ctx.executor) return 'success';
            await ctx.executor.runCommand(ctx.agent, 'moveAway', { distance: 2 }, { timeout_ms: 6000, _reflex: true }).catch(() => {});
            return 'success';
        }),
    ]));

    const p3Night = new CooldownNode('p3_night_cooldown', 30000, new SequenceNode('p3_night_awareness', [
        new ConditionNode('is_night_exposed', (ctx) => detectNightExposed(ctx.state)),
        new ActionNode('flag_night_exposed', (ctx) => {
            ctx.emitWake('night_exposed', { timeOfDay: ctx.state.gameplay?.timeOfDay ?? null });
            return 'success';
        }),
    ]));

    return new SelectorNode('system1_root', [
        p0Hazard,
        p0CriticalHealth,
        p1Hunger,
        p2Stuck,
        p3Night,
    ]);
}

export interface BotSystem1Telemetry {
    agent: string;
    tickCount: number;
    lastTickAt: number;
    lastStatus: BtStatus;
    activeBranch: string | null;
    stuckTicks: number;
    lastPos: BtPosition | null;
    cooldowns: Map<string, number>;
    recentWakes: BtWakeEvent[];
}

export interface System1Digest {
    agent: string;
    tick_count: number;
    last_status: BtStatus;
    active_branch: string | null;
    stuck_ticks: number;
    hazard: string | null;
    night_exposed: boolean;
    health: number | null;
    hunger: number | null;
    recent_wakes: BtWakeEvent[];
}

export class System1Controller {
    private readonly root: BtNode;
    private readonly now: () => number;
    private readonly bots = new Map<string, BotSystem1Telemetry>();

    constructor(opts: SurvivalTreeOptions & { now?: () => number; root?: BtNode } = {}) {
        this.root = opts.root ?? buildSurvivalBehaviorTree(opts);
        this.now = opts.now ?? (() => Date.now());
    }

    private ensure(agent: string): BotSystem1Telemetry {
        let t = this.bots.get(agent);
        if (!t) {
            t = {
                agent,
                tickCount: 0,
                lastTickAt: 0,
                lastStatus: 'failure',
                activeBranch: null,
                stuckTicks: 0,
                lastPos: null,
                cooldowns: new Map(),
                recentWakes: [],
            };
            this.bots.set(agent, t);
        }
        return t;
    }

    async tick(agent: string, state: BtStateSnapshot, executor?: BtActionExecutor): Promise<BtStatus> {
        const t = this.ensure(agent);
        const now = this.now();
        const pos = state.gameplay?.position ?? null;
        if (pos && t.lastPos && state.action?.isIdle !== true) {
            const dx = Math.abs(pos.x - t.lastPos.x);
            const dy = Math.abs(pos.y - t.lastPos.y);
            const dz = Math.abs(pos.z - t.lastPos.z);
            if (dx < 0.15 && dy < 0.15 && dz < 0.15) t.stuckTicks++;
            else t.stuckTicks = 0;
        } else {
            t.stuckTicks = 0;
        }
        if (pos) t.lastPos = { x: pos.x, y: pos.y, z: pos.z };

        const wakes: BtWakeEvent[] = [];
        const ctx: BtContext = {
            agent,
            state,
            now,
            counts: state.inventory?.counts ?? {},
            executor,
            cooldowns: t.cooldowns,
            stuckTicks: t.stuckTicks,
            activeBranch: null,
            wakeEvents: wakes,
            emitWake: (type, detail) => {
                wakes.push({ type, agent, at: now, detail });
            },
        };

        const status = await this.root.tick(ctx);
        t.tickCount++;
        t.lastTickAt = now;
        t.lastStatus = status;
        t.activeBranch = ctx.activeBranch;
        if (wakes.length > 0) {
            t.recentWakes.push(...wakes);
            if (t.recentWakes.length > 10) {
                t.recentWakes.splice(0, t.recentWakes.length - 10);
            }
        }
        return status;
    }

    getDigest(agent: string, state?: BtStateSnapshot): System1Digest {
        const t = this.ensure(agent);
        return {
            agent,
            tick_count: t.tickCount,
            last_status: t.lastStatus,
            active_branch: t.activeBranch,
            stuck_ticks: t.stuckTicks,
            hazard: state ? detectEnvironmentalHazard(state) : null,
            night_exposed: state ? detectNightExposed(state) : false,
            health: state?.gameplay?.health ?? null,
            hunger: state?.gameplay?.hunger ?? state?.gameplay?.food ?? null,
            recent_wakes: t.recentWakes.slice(-5),
        };
    }

    listDigests(states?: Record<string, BtStateSnapshot>): System1Digest[] {
        const names = new Set<string>([...this.bots.keys(), ...Object.keys(states ?? {})]);
        return [...names].map((n) => this.getDigest(n, states?.[n]));
    }

    clear(agent?: string): void {
        if (agent) this.bots.delete(agent);
        else this.bots.clear();
    }
}
