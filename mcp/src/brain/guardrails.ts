/**
 * Phase 4A — declarative guardrails for the brain.
 *  - T42: stray idle pickups must not trigger givePlayer / plan reactions;
 *  - T45: tool/intent mismatch (useOn when asked to mine) and phantom success replies;
 *  - T44: duplicate terminal actions (double givePlayer) inside one task.
 */
import type { ActionResult, BotAction } from '../types/index.js';
import type { TaskStateMachine } from '../state/task_machine.js';
import { classifyActionFailure, detectToolIntentMismatch, verifyClaimAgainstResults } from '../state/honest_errors.js';
import type { ToolIntentCheck } from '../state/honest_errors.js';

export interface GuardDecision {
    block: boolean;
    reason: string | null;
}

export interface IdlePickupGuardInput {
    /** Game event type ("bot_pickup") or an event-like object. */
    event?: string | { type?: string; pickup?: boolean } | null;
    hasActivePlan?: boolean;
    hasRecentItemChat?: boolean;
    /** The reflex reaction being proposed. */
    action?: BotAction | null;
    plan?: boolean;
    say?: string;
}

const HANDOVER_SAY_RE = /(aqu[ií]\s+(tienes|tiene|esta|está|lo tienes|la tienes)|\btoma\b|\btome\b|here you go|here'?s (your|the|a|some)|here is (your|the)|te (lo|la|los|las) (doy|paso|entrego))/i;

function isPickup(ev: IdlePickupGuardInput['event']): boolean {
    if (!ev) return false;
    if (typeof ev === 'string') return ev === 'bot_pickup' || ev === 'pickup';
    return ev.type === 'bot_pickup' || ev.pickup === true;
}

/**
 * T42: a pickup with no active plan and no recent item-related chat is idle noise.
 * Block when the reaction would hand items over, start a plan, or say a handover line.
 */
export function checkIdlePickupGuard(input: IdlePickupGuardInput): GuardDecision & { idle: boolean; dropAction: boolean; dropPlan: boolean; dropSay: boolean } {
    const idle = isPickup(input.event) && !input.hasActivePlan && !input.hasRecentItemChat;
    if (!idle) return { block: false, idle: false, dropAction: false, dropPlan: false, dropSay: false, reason: null };
    const dropAction = input.action?.name === 'givePlayer';
    const dropPlan = !!input.plan;
    const dropSay = !!input.say && HANDOVER_SAY_RE.test(String(input.say)) && input.action?.name !== 'givePlayer';
    const block = dropAction || dropPlan || dropSay || (input.action === undefined && input.plan === undefined && input.say === undefined);
    return {
        block,
        idle: true,
        dropAction,
        dropPlan,
        dropSay,
        reason: block ? 'idle pickup (no active plan, no recent item chat): do not hand over or plan a delivery' : null,
    };
}

/** T45: obvious tool/intent mismatch, e.g. useOn when the order is to mine a block. */
export function checkToolMismatchGuard(goalText: string, action: BotAction | string | null | undefined): ToolIntentCheck {
    return detectToolIntentMismatch(goalText ?? '', action);
}

export interface ReplyGuardResult {
    repaired: boolean;
    text: string;
    reason: string | null;
}

function lastFailure(recentResults: readonly (ActionResult | null | undefined)[] | null | undefined): Extract<ActionResult, { ok: false }> | null {
    const results = (recentResults ?? []).filter((r): r is ActionResult => !!r && typeof r.ok === 'boolean');
    const latest = results.length ? results[results.length - 1] : undefined;
    return latest && latest.ok === false ? latest : null;
}

/** Short factual Spanish failure line (T45). */
export function factualFailureLine(action: BotAction | string | null | undefined, failure: Extract<ActionResult, { ok: false }>): string {
    const rep = classifyActionFailure(action ?? null, failure);
    const name = rep.action ? rep.action + ' ' : '';
    const err = String(failure.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return 'No pude hacerlo: ' + name + 'falló' + (err ? ' (' + err + ')' : '') + '.';
}

/**
 * T45: if the reply claims success while the latest action failed, replace it with a factual
 * failure summary. Otherwise the reply is returned unchanged.
 */
export function guardReplyAgainstFailures(
    replyText: string,
    recentResults: readonly (ActionResult | null | undefined)[] | null | undefined,
    action?: BotAction | string | null,
): ReplyGuardResult {
    const text = String(replyText ?? '');
    const check = verifyClaimAgainstResults(text, recentResults);
    const failure = lastFailure(recentResults);
    if (!check.phantomSuccess || !failure) return { repaired: false, text, reason: null };
    return { repaired: true, text: factualFailureLine(action ?? null, failure), reason: check.reason };
}

/** T44: duplicate terminal action (e.g. second givePlayer in the same task). */
export function checkDuplicateTerminalAction(
    machine: TaskStateMachine | null | undefined,
    action: BotAction | string,
): { allowed: boolean; duplicate: boolean; reason: string | null } {
    if (!machine) return { allowed: true, duplicate: false, reason: null };
    return machine.checkActionAllowed(action);
}
