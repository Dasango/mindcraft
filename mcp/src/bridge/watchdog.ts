export interface WatchdogPosition {
    x: number;
    y: number;
    z: number;
}

export interface WatchdogWakeSignal {
    type: 'action_finished' | 'stalled_idle';
    agent: string;
    at: string;
    detail: Record<string, unknown>;
}

export interface WatchdogOptions {
    stallThresholdMs?: number;
    recoveryGraceMs?: number;
    actionEndGraceMs?: number;
    wakeCooldownMs?: number;
    minMoveDelta?: number;
    now?: () => number;
}

export interface WatchdogTickInput {
    agent: string;
    state: any;
    isIdle: boolean;
    actingCount: number;
    commandInFlight: boolean;
    jobRunning: boolean;
    activeJobName?: string | null;
    wanderRunning: boolean;
    rescuing: boolean;
    blockChangeCount: number;
}

export type WatchdogDecision =
    | { kind: 'none' }
    | { kind: 'recover'; reason: string; action: string | null; stalledMs: number; pos: WatchdogPosition | null }
    | { kind: 'wake'; signal: WatchdogWakeSignal };

interface AgentWatchState {
    armed: boolean;
    lastActionLabel: string | null;
    lastGoalLabel: string | null;
    lastPos: WatchdogPosition | null;
    lastInvSig: string;
    lastBlockCount: number;
    lastProgressAt: number;
    idleSince: number | null;
    recoveryAttempted: boolean;
    lastWakeAt: number;
    lastFailure: { action: string; reason: string; at: number } | null;
}

const NON_TRACKED_ACTIONS = new Set([
    'send_chat',
    'say',
    'wait_for_chat',
    'get_state',
    'bot_status',
    'list_agents',
    'load_skill',
    'get_history',
    'get_bot_memory',
    'stay',
    'lookAt',
    'stop',
    'stop_bot',
    'stop_agent',
    'moveAway',
    'wander',
    'door_closing',
    'idle',
    'Idle',
    'take_screenshot',
    'inspect_shelter',
    'verify_structure',
    'recall_memory',
    'blockAt',
    'scanBlocks',
    'inventory',
    'stats',
    'nearbyBlocks',
    'describeBlocks',
    'entities',
    'craftable',
    'getCraftingPlan',
    'locate',
    'viewChest',
    'modes',
    'getInventory',
    'getPosition',
]);

function isNonTrackedAction(actionName: string | null | undefined): boolean {
    if (!actionName) return true;
    if (NON_TRACKED_ACTIONS.has(actionName)) return true;
    if (actionName.startsWith('mode:')) return true;
    return false;
}

function isHoldingStill(state: any): boolean {
    const label = actionLabelFromState(state);
    if (!label) return false;
    const bare = label.replace(/^action:/, '');
    return bare === 'stay' || bare === 'sleep';
}

function readPos(state: any): WatchdogPosition | null {
    const p = state?.gameplay?.position;
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number') return null;
    return { x: p.x, y: p.y, z: p.z };
}

function posDistance(a: WatchdogPosition | null, b: WatchdogPosition | null): number {
    if (!a || !b) return 0;
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function inventorySignature(state: any): string {
    const counts = state?.inventory?.counts;
    if (!counts || typeof counts !== 'object') return '';
    return Object.keys(counts)
        .sort()
        .map((k) => k + ':' + String(counts[k] ?? 0))
        .join('|');
}

function actionLabelFromState(state: any): string | null {
    const a = state?.action;
    if (!a) return null;
    if (typeof a.current === 'string' && a.current && a.current !== 'Idle') return a.current;
    if (typeof a.kind === 'string' && a.kind && a.kind !== 'idle') return a.kind;
    return null;
}

export class ActionProgressWatchdog {
    private readonly stallThresholdMs: number;
    private readonly recoveryGraceMs: number;
    private readonly actionEndGraceMs: number;
    private readonly wakeCooldownMs: number;
    private readonly minMoveDelta: number;
    private readonly now: () => number;
    private readonly agents = new Map<string, AgentWatchState>();

    constructor(opts: WatchdogOptions = {}) {
        this.stallThresholdMs = opts.stallThresholdMs ?? 10000;
        this.recoveryGraceMs = opts.recoveryGraceMs ?? 6000;
        this.actionEndGraceMs = opts.actionEndGraceMs ?? 1500;
        this.wakeCooldownMs = opts.wakeCooldownMs ?? 15000;
        this.minMoveDelta = opts.minMoveDelta ?? 0.35;
        this.now = opts.now ?? (() => Date.now());
    }

    private ensure(agent: string): AgentWatchState {
        let s = this.agents.get(agent);
        if (!s) {
            s = {
                armed: false,
                lastActionLabel: null,
                lastGoalLabel: null,
                lastPos: null,
                lastInvSig: '',
                lastBlockCount: 0,
                lastProgressAt: this.now(),
                idleSince: null,
                recoveryAttempted: false,
                lastWakeAt: 0,
                lastFailure: null,
            };
            this.agents.set(agent, s);
        }
        return s;
    }

    onActionStart(agent: string, actionName: string, state?: any): void {
        if (isNonTrackedAction(actionName)) return;
        const s = this.ensure(agent);
        const now = this.now();
        s.armed = true;
        s.lastActionLabel = actionName;
        s.lastGoalLabel = actionName;
        s.lastProgressAt = now;
        s.idleSince = null;
        s.recoveryAttempted = false;
        s.lastFailure = null;
        if (state) {
            s.lastPos = readPos(state);
            s.lastInvSig = inventorySignature(state);
        }
    }

    onActionEnd(agent: string, actionName: string, outcome?: { ok?: boolean; error?: string | null }, state?: any): void {
        if (isNonTrackedAction(actionName)) return;
        const s = this.ensure(agent);
        if (outcome && outcome.ok === false) {
            const now = this.now();
            s.armed = true;
            s.lastActionLabel = actionName;
            s.lastGoalLabel = s.lastGoalLabel ?? actionName;
            s.lastFailure = { action: actionName, reason: String(outcome.error ?? 'action_failed'), at: now };
            s.idleSince = null;
            s.recoveryAttempted = false;
            s.lastProgressAt = now;
            if (state) {
                s.lastPos = readPos(state);
                s.lastInvSig = inventorySignature(state);
            }
        }
    }

    onRecoveryComplete(agent: string, state?: any): void {
        const s = this.ensure(agent);
        s.lastProgressAt = this.now();
        if (state) {
            s.lastPos = readPos(state);
            s.lastInvSig = inventorySignature(state);
        }
    }

    clear(agent?: string): void {
        if (agent) this.agents.delete(agent);
        else this.agents.clear();
    }

    evaluate(input: WatchdogTickInput): WatchdogDecision {
        const {
            agent,
            state,
            isIdle,
            actingCount,
            commandInFlight,
            jobRunning,
            activeJobName,
            wanderRunning,
            rescuing,
            blockChangeCount,
        } = input;

        if (!state?.gameplay || (state.gameplay.health ?? 1) <= 0) return { kind: 'none' };
        if (wanderRunning || rescuing) return { kind: 'none' };
        if (isHoldingStill(state)) return { kind: 'none' };

        const now = this.now();
        const s = this.ensure(agent);
        const pos = readPos(state);
        const invSig = inventorySignature(state);
        const stateAction = actionLabelFromState(state);

        if (!isIdle && stateAction && !isNonTrackedAction(stateAction)) {
            if (!s.armed) {
                s.armed = true;
                s.lastProgressAt = now;
                s.recoveryAttempted = false;
                s.lastPos = pos;
                s.lastInvSig = invSig;
                s.lastBlockCount = blockChangeCount;
            }
            s.lastActionLabel = stateAction;
            if (activeJobName) s.lastGoalLabel = activeJobName;
        } else if (jobRunning && activeJobName) {
            if (!s.armed) {
                s.armed = true;
                s.lastProgressAt = now;
                s.recoveryAttempted = false;
                s.lastPos = pos;
                s.lastInvSig = invSig;
                s.lastBlockCount = blockChangeCount;
            }
            s.lastGoalLabel = activeJobName;
        }

        if (!s.armed) {
            s.lastPos = pos;
            s.lastInvSig = invSig;
            s.lastBlockCount = blockChangeCount;
            s.idleSince = null;
            return { kind: 'none' };
        }

        const windowType = state?.action?.openWindow;
        if (typeof windowType === 'string' && windowType.includes('furnace')) {
            s.lastProgressAt = now;
            s.recoveryAttempted = false;
        }

        const moved = posDistance(s.lastPos, pos) >= this.minMoveDelta;
        const invChanged = invSig !== s.lastInvSig;
        const blocksChanged = blockChangeCount !== s.lastBlockCount;

        if (moved || invChanged || blocksChanged) {
            s.lastProgressAt = now;
            s.lastPos = pos;
            s.lastInvSig = invSig;
            s.lastBlockCount = blockChangeCount;
            s.recoveryAttempted = false;
        }

        const busy = !isIdle || actingCount > 0 || commandInFlight || jobRunning;

        if (!busy && isIdle) {
            if (s.lastFailure) {
                const failure = s.lastFailure;
                if (!s.recoveryAttempted) {
                    s.recoveryAttempted = true;
                    s.idleSince = now;
                    return {
                        kind: 'recover',
                        reason: failure.reason,
                        action: failure.action,
                        stalledMs: Math.max(0, now - failure.at),
                        pos,
                    };
                }
                if (s.idleSince === null) {
                    s.idleSince = now;
                    return { kind: 'none' };
                }
                if (now - s.idleSince >= this.actionEndGraceMs) {
                    const activeGoal = s.lastGoalLabel ?? failure.action;
                    const stalledMs = Math.max(0, now - failure.at);
                    s.armed = false;
                    s.idleSince = null;
                    s.recoveryAttempted = false;
                    s.lastFailure = null;
                    s.lastWakeAt = now;
                    return {
                        kind: 'wake',
                        signal: {
                            type: 'stalled_idle',
                            agent,
                            at: new Date(now).toISOString(),
                            detail: {
                                cause: 'action_failed_stalled',
                                reason: failure.reason,
                                action: failure.action,
                                active_goal: activeGoal,
                                stalled_ms: stalledMs,
                                recovery_attempted: true,
                                pos,
                            },
                        },
                    };
                }
                return { kind: 'none' };
            }
            if (s.idleSince === null) {
                s.idleSince = now;
                return { kind: 'none' };
            }
            if (now - s.idleSince >= this.actionEndGraceMs) {
                const previousAction = s.lastActionLabel ?? s.lastGoalLabel ?? 'action';
                const activeGoal = s.lastGoalLabel;
                s.armed = false;
                s.idleSince = null;
                s.recoveryAttempted = false;
                s.lastWakeAt = now;
                return {
                    kind: 'wake',
                    signal: {
                        type: 'action_finished',
                        agent,
                        at: new Date(now).toISOString(),
                        detail: {
                            cause: 'action_returned_to_idle',
                            previous_action: previousAction,
                            active_goal: activeGoal,
                            pos,
                        },
                    },
                };
            }
            return { kind: 'none' };
        }

        s.idleSince = null;
        const stalledMs = now - s.lastProgressAt;
        const threshold = s.recoveryAttempted ? this.recoveryGraceMs : this.stallThresholdMs;

        if (stalledMs < threshold) return { kind: 'none' };

        if (!s.recoveryAttempted) {
            s.recoveryAttempted = true;
            s.lastProgressAt = now;
            return {
                kind: 'recover',
                reason: 'no_physical_progress',
                action: s.lastActionLabel ?? s.lastGoalLabel,
                stalledMs,
                pos,
            };
        }

        if (now - s.lastWakeAt < this.wakeCooldownMs) return { kind: 'none' };

        const activeGoal = s.lastGoalLabel ?? s.lastActionLabel;
        s.armed = false;
        s.recoveryAttempted = false;
        s.lastWakeAt = now;
        return {
            kind: 'wake',
            signal: {
                type: 'stalled_idle',
                agent,
                at: new Date(now).toISOString(),
                detail: {
                    cause: 'no_physical_progress_after_recovery',
                    action: s.lastActionLabel,
                    active_goal: activeGoal,
                    stalled_ms: stalledMs,
                    recovery_attempted: true,
                    pos,
                },
            },
        };
    }
}
