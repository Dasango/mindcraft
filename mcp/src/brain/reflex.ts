/**
 * Phase 4A — ReflexEngine: parse the reflex model reply safely and apply guardrails.
 */
import type { BotAction, ReflexDecision } from '../types/index.js';
import type { TaskStateMachine } from '../state/task_machine.js';
import { parseReflexDecision } from '../schemas/brain.js';
import { checkDuplicateTerminalAction, checkIdlePickupGuard, checkToolMismatchGuard, guardReplyAgainstFailures } from './guardrails.js';
import type { ActionResult } from '../types/index.js';

export interface ReflexContext {
    goal?: string;
    machine?: TaskStateMachine | null;
    isPickup?: boolean;
    hasActivePlan?: boolean;
    hasRecentItemChat?: boolean;
    recentResults?: readonly (ActionResult | null | undefined)[];
}

export interface ReflexResult {
    ok: boolean;
    parseError: string | null;
    say: string;
    action: BotAction | null;
    plan: boolean;
    /** Raw validated decision before guardrails. */
    decision: ReflexDecision | null;
    /** Human-readable notes about guardrails that fired. */
    notes: string[];
    blocked: { action: boolean; plan: boolean };
}

export class ReflexEngine {
    constructor(private readonly defaults: ReflexContext = {}) {}

    decide(raw: unknown, ctx: ReflexContext = {}): ReflexResult {
        const c = { ...this.defaults, ...ctx };
        const notes: string[] = [];
        const parsed = parseReflexDecision(raw);
        if (!parsed.ok) {
            return { ok: false, parseError: parsed.error, say: '', action: null, plan: false, decision: null, notes: ['invalid reflex reply: ' + parsed.error], blocked: { action: false, plan: false } };
        }
        const d = parsed.data;
        let say = d.say ?? '';
        let action: BotAction | null = d.action ?? null;
        let plan = !!d.plan;
        const blocked = { action: false, plan: false };

        if (c.isPickup) {
            const g = checkIdlePickupGuard({ event: 'bot_pickup', hasActivePlan: c.hasActivePlan, hasRecentItemChat: c.hasRecentItemChat, action, plan, say });
            if (g.idle) {
                if (g.dropAction) { action = null; plan = false; blocked.action = true; notes.push('T42: ' + g.reason); }
                if (g.dropPlan && plan) { plan = false; blocked.plan = true; notes.push('T42: idle pickup plan dropped'); }
                if (g.dropSay) { say = ''; notes.push('T42: phantom handover line dropped'); }
            }
        }

        if (action && c.goal) {
            const mm = checkToolMismatchGuard(c.goal, action);
            if (mm.mismatch) notes.push('T45 tool mismatch: ' + (mm.hint ?? mm.action));
        }

        if (action && c.machine) {
            const dup = checkDuplicateTerminalAction(c.machine, action);
            if (!dup.allowed) { action = null; blocked.action = true; notes.push('T44: ' + (dup.reason ?? 'duplicate terminal action')); }
        }

        if (say && c.recentResults) {
            const rg = guardReplyAgainstFailures(say, c.recentResults, action);
            if (rg.repaired) { say = rg.text; notes.push('T45: ' + (rg.reason ?? 'phantom success repaired')); }
        }

        return { ok: true, parseError: null, say, action, plan, decision: d, notes, blocked };
    }
}
