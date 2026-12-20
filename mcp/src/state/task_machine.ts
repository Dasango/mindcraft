/**
 * Task state machine: explicit, deterministic lifecycle of one player order per bot. Phase 3A.
 *
 *   IDLE -> PLANNING -> EXECUTING -> VERIFYING -> DONE
 *                    \-> FAILED / CANCELLED (from any active state)
 *
 * Rules:
 *  - transitions are checked against VALID_TRANSITIONS; an illegal transition returns
 *    { ok: false, error } and leaves the state untouched (never throws, never corrupts);
 *  - DONE is only reachable from VERIFYING (the effect was checked against world/inventory);
 *  - terminal states (DONE | FAILED | CANCELLED) never move anywhere except by starting a new
 *    task or reset(): a hit, death or pickup cannot revive a finished task (T42/T43/T44);
 *  - per-step retry cap (default 2 retries) -> FAILED with an honest reason (T45);
 *  - terminal actions (givePlayer...) get a receipt per task: a second attempt in the same task
 *    is reported as a duplicate and must not be executed again (no double delivery, T43);
 *  - interrupt() snapshots the active task for interruptedTtlMs (2 min) so it can be resumed
 *    or abandoned after combat / hurt; after the TTL the snapshot expires.
 * The clock is injectable (now?: () => number) for deterministic tests.
 */
import type { ActionFailureReason, ActionResult, BotAction, Plan, PlanStep, TaskRecord, TaskState } from '../types/index.js';
import { ACTION_FAILURE_REASONS, TASK_STATES, isTerminalTaskState } from '../types/index.js';

export type StateClock = () => number;

export const DEFAULT_INTERRUPTED_TTL_MS = 120_000;
export const DEFAULT_MAX_STEP_RETRIES = 2;

/** Actions whose effect is a one-shot handover/placement that must never be repeated inside one task. */
export const TERMINAL_ACTION_NAMES: readonly string[] = ['givePlayer', 'giveToPlayer', 'discard'];

/** Explicit valid transitions. Self-loops (retrying a step) are allowed only where listed. */
export const VALID_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = Object.freeze({
    IDLE: ['PLANNING'],
    PLANNING: ['EXECUTING', 'VERIFYING', 'FAILED', 'CANCELLED'],
    EXECUTING: ['EXECUTING', 'VERIFYING', 'FAILED', 'CANCELLED'],
    VERIFYING: ['DONE', 'EXECUTING', 'FAILED', 'CANCELLED'],
    DONE: [],
    FAILED: [],
    CANCELLED: [],
});

export function isValidTransition(from: TaskState, to: TaskState): boolean {
    return (VALID_TRANSITIONS[from] ?? []).includes(to);
}

export interface TaskMachineOptions {
    bot?: string;
    now?: StateClock;
    /** Retries allowed per step after the first failure. Default 2. */
    maxStepRetries?: number;
    /** How long an interrupted task can be resumed. Default 120 000 ms. */
    interruptedTtlMs?: number;
    /** Override the set of one-shot actions tracked with receipts. */
    terminalActions?: readonly string[];
}

export interface StartMeta {
    bot?: string;
    requestedBy?: string;
    id?: string;
}

export interface StepReceipt {
    taskId: string;
    stepIndex: number;
    action: string;
    /** Canonical key: action name + stable params. */
    key: string;
    at: number;
    ok: boolean;
}

export interface InterruptedTaskSnapshot {
    task: TaskRecord;
    /** State the task was in when interrupted (PLANNING | EXECUTING | VERIFYING). */
    state: TaskState;
    stepIndex: number;
    stepRetries: number;
    stepInProgress: boolean;
    receipts: StepReceipt[];
    reason: string;
    interruptedAt: number;
    expiresAt: number;
}

export type TransitionOutcome<T = unknown> =
    | ({ ok: true; state: TaskState } & T)
    | { ok: false; error: string; state: TaskState };

export interface StepFailureInfo {
    /** Retries used so far for the current step. */
    retries: number;
    maxRetries: number;
    /** true when the retry cap was hit and the task moved to FAILED. */
    exhausted: boolean;
    retryable: boolean;
}

function stableStringify(v: unknown): string {
    if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'undefined';
    if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).sort().map(k => JSON.stringify(k) + ':' + stableStringify(o[k])).join(',') + '}';
}

export function actionReceiptKey(action: BotAction | string): string {
    if (typeof action === 'string') return action.trim();
    return String(action.name ?? '').trim() + ':' + stableStringify(action.params ?? {});
}

function clone<T>(v: T): T {
    return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

function toFailureReason(reason: ActionFailureReason | string): ActionFailureReason {
    return (ACTION_FAILURE_REASONS as readonly string[]).includes(reason) ? (reason as ActionFailureReason) : 'error';
}

export class TaskStateMachine {
    readonly bot: string | undefined;
    readonly maxStepRetries: number;
    readonly interruptedTtlMs: number;
    private readonly now: StateClock;
    private readonly terminalActions: Set<string>;
    private _state: TaskState = 'IDLE';
    private task: TaskRecord | null = null;
    private lastFinished: TaskRecord | null = null;
    private stepRetries = 0;
    private stepInProgress = false;
    private receipts: StepReceipt[] = [];
    private interrupted: InterruptedTaskSnapshot | null = null;
    private summary: string | null = null;
    private cancelReason: string | null = null;
    private counter = 0;

    constructor(opts: TaskMachineOptions = {}) {
        this.bot = opts.bot;
        this.now = opts.now ?? (() => Date.now());
        this.maxStepRetries = Math.max(0, Math.floor(opts.maxStepRetries ?? DEFAULT_MAX_STEP_RETRIES));
        this.interruptedTtlMs = Math.max(0, opts.interruptedTtlMs ?? DEFAULT_INTERRUPTED_TTL_MS);
        this.terminalActions = new Set((opts.terminalActions ?? TERMINAL_ACTION_NAMES).map(a => a.toLowerCase()));
    }

    /* ---------- read-only views ---------- */

    get state(): TaskState { return this._state; }

    /** Copy of the current task (null when IDLE or after the task finished and was cleared). */
    get currentTask(): TaskRecord | null { return this.task ? clone(this.task) : null; }

    /** Copy of the most recently finished task (DONE / FAILED / CANCELLED), if any. */
    get lastFinishedTask(): TaskRecord | null { return this.lastFinished ? clone(this.lastFinished) : null; }

    get stepIndex(): number { return this.task?.stepIndex ?? 0; }

    get currentStepRetries(): number { return this.stepRetries; }

    get isStepInProgress(): boolean { return this.stepInProgress; }

    getSteps(): PlanStep[] { return this.task?.plan ? clone(this.task.plan.steps) : []; }

    getCurrentStep(): PlanStep | null {
        const steps = this.task?.plan?.steps;
        if (!steps) return null;
        return this.task && this.task.stepIndex < steps.length ? clone(steps[this.task.stepIndex] ?? null) : null;
    }

    getReceipts(): StepReceipt[] { return clone(this.receipts); }

    isActive(): boolean { return this._state === 'PLANNING' || this._state === 'EXECUTING' || this._state === 'VERIFYING'; }

    isTerminal(): boolean { return isTerminalTaskState(this._state); }

    /* ---------- transitions ---------- */

    private reject<T = unknown>(error: string): TransitionOutcome<T> {
        return { ok: false, error, state: this._state };
    }

    private ok<T extends object>(extra: T): TransitionOutcome<T> {
        return { ok: true, state: this._state, ...extra };
    }

    private move(to: TaskState): string | null {
        if (!isValidTransition(this._state, to)) {
            return 'illegal transition ' + this._state + ' -> ' + to;
        }
        this._state = to;
        if (this.task) {
            this.task.state = to;
            this.task.updatedAt = this.now();
        }
        return null;
    }

    private touch(): void { if (this.task) this.task.updatedAt = this.now(); }

    private finish(state: TaskState): void {
        if (this.task) {
            this.task.state = state;
            this.task.updatedAt = this.now();
            this.lastFinished = clone(this.task);
        }
        this._state = state;
        this.stepInProgress = false;
    }

    /** IDLE / terminal -> PLANNING with a fresh task record. Rejected while another task is active. */
    startPlanning(goal: string, meta: StartMeta = {}): TransitionOutcome<{ task: TaskRecord }> {
        if (this.isActive()) return this.reject('cannot start a new task while task "' + (this.task?.goal ?? '') + '" is ' + this._state + ' (cancel it first)');
        const t = this.now();
        const bot = meta.bot ?? this.bot ?? '';
        this.counter += 1;
        const rec: TaskRecord = {
            id: meta.id ?? (bot || 'bot') + '-' + t + '-' + this.counter,
            bot,
            goal: String(goal ?? ''),
            state: 'PLANNING',
            stepIndex: 0,
            createdAt: t,
            updatedAt: t,
        };
        if (meta.requestedBy !== undefined) rec.requestedBy = meta.requestedBy;
        this.task = rec;
        this._state = 'PLANNING';
        this.stepRetries = 0;
        this.stepInProgress = false;
        this.receipts = [];
        this.summary = null;
        this.cancelReason = null;
        return this.ok({ task: clone(rec) });
    }

    /**
     * Attach a plan. PLANNING -> EXECUTING (or stays PLANNING when the plan has no steps but continue=true).
     * In EXECUTING / VERIFYING it replaces the remaining plan (replan) and goes to EXECUTING.
     */
    setPlan(plan: Plan): TransitionOutcome<{ task: TaskRecord }> {
        if (!this.task || !this.isActive()) return this.reject('setPlan requires an active task (state is ' + this._state + ')');
        if (!plan || !Array.isArray(plan.steps)) return this.reject('setPlan requires a plan with steps');
        const target: TaskState = plan.steps.length === 0 && plan.continue && this._state === 'PLANNING' ? 'PLANNING' : 'EXECUTING';
        if (target !== this._state || this._state !== 'EXECUTING') {
            if (target === 'PLANNING') { /* empty plan, keep planning */ }
            else {
                const err = this.move(target);
                if (err) return this.reject(err);
            }
        }
        this.task.plan = clone(plan);
        this.task.stepIndex = 0;
        this.stepRetries = 0;
        this.stepInProgress = false;
        this.touch();
        return this.ok({ task: clone(this.task) });
    }

    /** Mark the current step as started (EXECUTING only). */
    beginStep(): TransitionOutcome<{ step: PlanStep; stepIndex: number; attempt: number }> {
        if (this._state !== 'EXECUTING' || !this.task) return this.reject('beginStep requires EXECUTING (state is ' + this._state + ')');
        const step = this.getCurrentStep();
        if (!step) return this.reject('no step at index ' + this.task.stepIndex + ' (all steps done: call enterVerifying)');
        if (this.stepInProgress) return this.reject('step ' + this.task.stepIndex + ' is already in progress');
        this.stepInProgress = true;
        this.touch();
        return this.ok({ step, stepIndex: this.task.stepIndex, attempt: this.stepRetries + 1 });
    }

    /**
     * Record the verified result of the current step.
     *  - success: receipt stored, advance to next step; after the last step -> VERIFYING;
     *  - failure: retry the same step while retries <= maxStepRetries, then -> FAILED with the honest reason.
     */
    recordStepResult(result: ActionResult): TransitionOutcome<{ advanced: boolean; failure?: StepFailureInfo }> {
        if (this._state !== 'EXECUTING' || !this.task) return this.reject('recordStepResult requires EXECUTING (state is ' + this._state + ')');
        if (!result || typeof result.ok !== 'boolean') return this.reject('recordStepResult requires an ActionResult');
        const step = this.getCurrentStep();
        if (!step) return this.reject('no current step to record a result for');
        this.stepInProgress = false;
        this.task.lastResult = clone(result);
        const name = step.action?.name ?? '';
        this.receipts.push({
            taskId: this.task.id, stepIndex: this.task.stepIndex, action: name,
            key: actionReceiptKey(step.action ?? name), at: this.now(), ok: result.ok,
        });
        if (result.ok) {
            this.stepRetries = 0;
            this.task.stepIndex += 1;
            const total = this.task.plan?.steps.length ?? 0;
            if (this.task.stepIndex >= total) {
                const err = this.move('VERIFYING');
                if (err) return this.reject(err);
            } else {
                this.touch();
            }
            return this.ok({ advanced: true });
        }
        this.stepRetries += 1;
        const exhausted = this.stepRetries > this.maxStepRetries || result.retryable === false;
        const info: StepFailureInfo = {
            retries: Math.min(this.stepRetries - 1, this.maxStepRetries),
            maxRetries: this.maxStepRetries,
            exhausted,
            retryable: !exhausted,
        };
        if (exhausted) {
            const reason = result.reason ?? 'error';
            const msg = result.error ?? 'step failed';
            this.task.failure = { reason, error: msg };
            this.finish('FAILED');
        } else {
            this.touch();
        }
        return this.ok({ advanced: false, failure: info });
    }

    /** EXECUTING / PLANNING -> VERIFYING (explicit verification phase before DONE). */
    enterVerifying(): TransitionOutcome<{ task: TaskRecord }> {
        if (!this.task) return this.reject('enterVerifying requires an active task');
        if (this._state === 'VERIFYING') return this.ok({ task: clone(this.task) });
        const err = this.move('VERIFYING');
        if (err) return this.reject(err);
        this.stepInProgress = false;
        return this.ok({ task: clone(this.task) });
    }

    /** VERIFYING -> DONE. Only allowed after verification. */
    complete(summary?: string): TransitionOutcome<{ task: TaskRecord }> {
        if (!this.task) return this.reject('complete requires a task in VERIFYING (state is ' + this._state + ')');
        if (this._state !== 'VERIFYING') return this.reject('illegal transition ' + this._state + ' -> DONE (DONE is only reachable from VERIFYING)');
        this.summary = summary ?? null;
        this.finish('DONE');
        return this.ok({ task: clone(this.task) });
    }

    /** Any active state -> FAILED with an honest reason (T45). */
    fail(reason: ActionFailureReason | string, error?: string): TransitionOutcome<{ task: TaskRecord }> {
        if (!this.task || !this.isActive()) return this.reject('fail requires an active task (state is ' + this._state + ')');
        const err = this.move('FAILED');
        if (err) return this.reject(err);
        this.task.failure = { reason: toFailureReason(reason), error: error ?? String(reason) };
        this.finish('FAILED');
        return this.ok({ task: clone(this.task) });
    }

    /** Any active state -> CANCELLED (player said stop, new order, etc.). */
    cancel(reason?: string): TransitionOutcome<{ task: TaskRecord }> {
        if (!this.task || !this.isActive()) return this.reject('cancel requires an active task (state is ' + this._state + ')');
        const err = this.move('CANCELLED');
        if (err) return this.reject(err);
        this.cancelReason = reason ?? null;
        this.finish('CANCELLED');
        return this.ok({ task: clone(this.task) });
    }

    /* ---------- receipts for one-shot terminal actions ---------- */

    isTerminalAction(name: string): boolean {
        return this.terminalActions.has(String(name ?? '').trim().toLowerCase());
    }

    /** Receipt of a successful execution of this action in the current (or last finished) task, if any. */
    findReceipt(action: BotAction | string): StepReceipt | null {
        const key = actionReceiptKey(action);
        const name = (typeof action === 'string' ? action : action.name).trim().toLowerCase();
        const taskId = this.task?.id ?? this.lastFinished?.id;
        const hit = this.receipts.find(r => r.ok && r.taskId === taskId && (r.key === key || (this.isTerminalAction(name) && r.action.toLowerCase() === name)));
        return hit ? clone(hit) : null;
    }

    /**
     * Ask before executing an action. Terminal actions (givePlayer...) already done successfully in this
     * task are duplicates: { allowed: false, duplicate: true } — do not execute them again.
     * Also refuses any action once the task is terminal.
     */
    checkActionAllowed(action: BotAction | string): { allowed: boolean; duplicate: boolean; reason: string | null } {
        if (this.isTerminal() && this.lastFinished) {
            const dup = this.findReceipt(action);
            if (dup) return { allowed: false, duplicate: true, reason: 'task already ' + this._state + ' and "' + dup.action + '" was already done' };
        }
        const name = typeof action === 'string' ? action : action.name;
        if (!this.isTerminalAction(name)) return { allowed: true, duplicate: false, reason: null };
        const dup = this.findReceipt(action);
        if (dup) return { allowed: false, duplicate: true, reason: '"' + dup.action + '" was already executed successfully in this task (step ' + dup.stepIndex + '); do not repeat it' };
        return { allowed: true, duplicate: false, reason: null };
    }

    /** Record that an action ran outside the step flow (e.g. a reflex givePlayer). Returns duplicate=true if it was already done. */
    recordActionExecution(action: BotAction | string, ok = true): { recorded: boolean; duplicate: boolean } {
        const check = this.checkActionAllowed(action);
        if (check.duplicate) return { recorded: false, duplicate: true };
        const taskId = this.task?.id ?? this.lastFinished?.id ?? '';
        const name = typeof action === 'string' ? action : action.name;
        this.receipts.push({ taskId, stepIndex: this.task?.stepIndex ?? -1, action: String(name ?? ''), key: actionReceiptKey(action), at: this.now(), ok });
        return { recorded: true, duplicate: false };
    }

    /* ---------- interruptions (combat / hurt) ---------- */

    /**
     * Snapshot the active task and go IDLE. The snapshot lives interruptedTtlMs (2 min).
     * No-op failure when nothing is active.
     */
    interrupt(reason: string): TransitionOutcome<{ snapshot: InterruptedTaskSnapshot }> {
        if (!this.task || !this.isActive()) return this.reject('interrupt requires an active task (state is ' + this._state + ')');
        const t = this.now();
        const snap: InterruptedTaskSnapshot = {
            task: clone(this.task),
            state: this._state,
            stepIndex: this.task.stepIndex,
            stepRetries: this.stepRetries,
            stepInProgress: false,
            receipts: clone(this.receipts),
            reason: String(reason ?? ''),
            interruptedAt: t,
            expiresAt: t + this.interruptedTtlMs,
        };
        this.interrupted = snap;
        this.lastFinished = null;
        this.task = null;
        this._state = 'IDLE';
        this.stepRetries = 0;
        this.stepInProgress = false;
        this.receipts = [];
        return this.ok({ snapshot: clone(snap) });
    }

    /** The interrupted snapshot if it exists and has not expired (expiresAt inclusive boundary: expired when now > expiresAt). */
    getInterrupted(now?: number): InterruptedTaskSnapshot | null {
        if (!this.interrupted) return null;
        const t = now ?? this.now();
        if (t > this.interrupted.expiresAt) { this.interrupted = null; return null; }
        return clone(this.interrupted);
    }

    /** Restore the interrupted task into its previous state. Fails if expired, missing, or another task is active. */
    resume(now?: number): TransitionOutcome<{ task: TaskRecord }> {
        const snap = this.getInterrupted(now);
        if (!snap) return this.reject('no interrupted task to resume (missing or expired)');
        if (this.isActive()) return this.reject('cannot resume while another task is ' + this._state);
        this.task = clone(snap.task);
        this.task.state = snap.state;
        this._state = snap.state;
        this.stepRetries = snap.stepRetries;
        this.stepInProgress = false;
        this.receipts = clone(snap.receipts);
        this.interrupted = null;
        this.touch();
        return this.ok({ task: clone(this.task) });
    }

    /** Drop the interrupted task (it is not resumed). */
    abandon(): { ok: boolean; abandoned: InterruptedTaskSnapshot | null } {
        const snap = this.interrupted;
        this.interrupted = null;
        return { ok: snap !== null, abandoned: snap ? clone(snap) : null };
    }

    /** Back to IDLE, clearing the current task, receipts and any interrupted snapshot. */
    reset(): void {
        if (this.task && this.isActive()) { this.task.state = 'CANCELLED'; this.lastFinished = clone(this.task); }
        this.task = null;
        this._state = 'IDLE';
        this.stepRetries = 0;
        this.stepInProgress = false;
        this.receipts = [];
        this.interrupted = null;
        this.summary = null;
        this.cancelReason = null;
    }

    /** Compact one/two-line summary for prompts. */
    getPromptSummary(now?: number): string {
        const parts: string[] = [];
        const t = this.task;
        if (this._state === 'IDLE' || !t) {
            const lf = this.lastFinished;
            parts.push(lf ? 'task: ' + this._state + ' — "' + lf.goal + '"' + (lf.failure ? ' (' + lf.failure.reason + ': ' + lf.failure.error + ')' : '') + (this.summary ? ' — ' + this.summary : '') + (this.cancelReason ? ' (' + this.cancelReason + ')' : '') : 'task: IDLE (no active task)');
        } else {
            let s = 'task: ' + this._state + ' — "' + t.goal + '"';
            if (t.failure) s += ' (' + t.failure.reason + ': ' + t.failure.error + ')';
            if (this.summary) s += ' — ' + this.summary;
            if (this.cancelReason) s += ' (' + this.cancelReason + ')';
            const steps = t.plan?.steps ?? [];
            if (steps.length) {
                s += ' step ' + Math.min(t.stepIndex + 1, steps.length) + '/' + steps.length;
                const cur = steps[t.stepIndex];
                if (cur && this._state === 'EXECUTING') s += ' (' + cur.action.name + (this.stepInProgress ? ', running' : '') + ')';
                if (this.stepRetries > 0) s += ' retries ' + Math.min(Math.max(0, this.stepRetries - 1), this.maxStepRetries) + '/' + this.maxStepRetries;
            }
            parts.push(s);
        }
        const snap = this.getInterrupted(now);
        if (snap) {
            const left = Math.max(0, Math.round((snap.expiresAt - (now ?? this.now())) / 1000));
            parts.push('interrupted: "' + snap.task.goal + '" (' + snap.state + ', ' + snap.reason + ') resumable for ' + left + 's');
        }
        return parts.join(' | ');
    }
}

export { TASK_STATES };
