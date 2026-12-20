/**
 * Phase 4B — StepRunner: execute plan steps against a TaskStateMachine and report honest results.
 *
 *  - before each step: machine.checkActionAllowed (duplicate terminal actions such as a second
 *    givePlayer are not executed again, T44);
 *  - beginStep -> dispatch -> recordStepResult (receipts);
 *  - failures are classified with classifyActionFailure (T45) and retried up to maxStepRetries,
 *    then the task ends FAILED with an HonestFailureReport;
 *  - after the last step the task goes VERIFYING -> DONE (only verified steps reach DONE).
 */
import type { ActionResult, BotAction, PlanStep, TaskState } from '../types/index.js';
import type { StepReceipt, TaskStateMachine } from '../state/task_machine.js';
import { classifyActionFailure } from '../state/honest_errors.js';
import type { HonestFailureReport } from '../state/honest_errors.js';

export type ActionDispatcher = (action: BotAction, step: PlanStep) => Promise<ActionResult>;

export interface StepRunnerOptions {
    /** Goal text for intent-aware failure classification. */
    goal?: string;
    /** Optional verifier run after all steps; false -> FAILED. Default: trust the step results. */
    verify?: (results: readonly ActionResult[]) => boolean | Promise<boolean>;
    /** Optional hook turning a raw dispatcher error into a result. */
    maxAttemptsOverride?: number;
}

export interface StepAttempt {
    stepIndex: number;
    attempt: number;
    action: BotAction;
    result: ActionResult;
}

export interface RunStepOutcome {
    status: 'advanced' | 'retry' | 'failed' | 'blocked' | 'no_step';
    stepIndex: number;
    action: BotAction | null;
    result: ActionResult | null;
    attempts: number;
    state: TaskState;
    failureReport: HonestFailureReport | null;
    reason: string | null;
}

export interface RunPlanOutcome {
    status: 'done' | 'failed' | 'cancelled' | 'stopped';
    state: TaskState;
    results: ActionResult[];
    attempts: StepAttempt[];
    skippedDuplicates: Array<{ stepIndex: number; action: BotAction; reason: string }>;
    failureReport: HonestFailureReport | null;
    receipts: StepReceipt[];
}

const OK: ActionResult = { ok: true, error: null, reason: null, retryable: false };

function failResult(msg: string): ActionResult {
    return { ok: false, error: msg || 'action failed', reason: 'error', retryable: true };
}

export class StepRunner {
    private readonly results: ActionResult[] = [];
    private readonly attempts: StepAttempt[] = [];
    private readonly skipped: Array<{ stepIndex: number; action: BotAction; reason: string }> = [];
    private lastFailure: HonestFailureReport | null = null;

    constructor(
        readonly machine: TaskStateMachine,
        readonly dispatch: ActionDispatcher,
        readonly options: StepRunnerOptions = {},
    ) {}

    get recentResults(): ActionResult[] { return this.results.slice(); }

    private goal(): string {
        return this.options.goal ?? this.machine.currentTask?.goal ?? '';
    }

    private async exec(action: BotAction, step: PlanStep): Promise<ActionResult> {
        try {
            const r = await this.dispatch(action, step);
            if (!r || typeof r.ok !== 'boolean') return failResult('dispatcher returned no ActionResult');
            return r;
        } catch (e) {
            return failResult(e instanceof Error ? e.message : String(e));
        }
    }

    /**
     * Run the current step, retrying failures up to the machine's maxStepRetries.
     */
    async runStep(): Promise<RunStepOutcome> {
        const m = this.machine;
        const step = m.getCurrentStep();
        const stepIndex = m.stepIndex;
        if (!step || m.state !== 'EXECUTING') {
            return { status: 'no_step', stepIndex, action: null, result: null, attempts: 0, state: m.state, failureReport: null, reason: 'no executable step (state ' + m.state + ')' };
        }
        const action = step.action;
        const allowed = m.checkActionAllowed(action);
        if (!allowed.allowed) {
            // Duplicate terminal action: record it as skipped and advance without executing (T44).
            const why = allowed.reason ?? 'duplicate action';
            this.skipped.push({ stepIndex, action, reason: why });
            const b = m.beginStep();
            if (b.ok) m.recordStepResult(OK);
            return { status: 'blocked', stepIndex, action, result: null, attempts: 0, state: m.state, failureReport: null, reason: why };
        }

        const maxRetries = this.options.maxAttemptsOverride ?? m.maxStepRetries;
        let attempt = 0;
        for (;;) {
            attempt += 1;
            const begun = m.beginStep();
            if (!begun.ok) {
                return { status: 'no_step', stepIndex, action, result: null, attempts: attempt - 1, state: m.state, failureReport: null, reason: begun.error };
            }
            const result = await this.exec(action, step);
            this.results.push(result);
            this.attempts.push({ stepIndex, attempt, action, result });
            const rec = m.recordStepResult(result);
            if (result.ok) {
                return { status: 'advanced', stepIndex, action, result, attempts: attempt, state: m.state, failureReport: null, reason: null };
            }
            const report = classifyActionFailure(action, result, { goal: this.goal() });
            this.lastFailure = report;
            const exhausted = !rec.ok || rec.failure?.exhausted === true || m.isTerminal();
            if (exhausted || attempt > maxRetries) {
                if (m.isActive()) m.fail(result.reason ?? 'error', result.error ?? 'step failed');
                return { status: 'failed', stepIndex, action, result, attempts: attempt, state: m.state, failureReport: report, reason: result.error };
            }
            if (m.state !== 'EXECUTING') {
                return { status: 'retry', stepIndex, action, result, attempts: attempt, state: m.state, failureReport: report, reason: result.error };
            }
        }
    }

    /** Run every remaining step, then verify and complete (DONE) or fail honestly. */
    async runPlan(): Promise<RunPlanOutcome> {
        const m = this.machine;
        let guard = 0;
        while (m.state === 'EXECUTING' && m.getCurrentStep() && guard++ < 100) {
            const out = await this.runStep();
            if (out.status === 'failed' || out.status === 'no_step' || out.status === 'retry') break;
        }
        if (m.state === 'EXECUTING' && !m.getCurrentStep()) m.enterVerifying();
        if (m.state === 'VERIFYING') {
            let verified = true;
            if (this.options.verify) {
                try { verified = !!(await this.options.verify(this.results)); } catch { verified = false; }
            }
            if (verified) m.complete();
            else {
                m.fail('no_effect', 'verification failed');
                this.lastFailure = classifyActionFailure(null, { ok: false, error: 'verification failed', reason: 'no_effect', retryable: false }, { goal: this.goal() });
            }
        }
        const state = m.state;
        const status: RunPlanOutcome['status'] = state === 'DONE' ? 'done' : state === 'FAILED' ? 'failed' : state === 'CANCELLED' ? 'cancelled' : 'stopped';
        return {
            status,
            state,
            results: this.results.slice(),
            attempts: this.attempts.slice(),
            skippedDuplicates: this.skipped.slice(),
            failureReport: status === 'failed' ? this.lastFailure : null,
            receipts: m.getReceipts(),
        };
    }
}
