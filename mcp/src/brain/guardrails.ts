import type { ActionResult, BotAction } from '../types/index.js';
import type { TaskStateMachine } from '../state/task_machine.js';
import { latestActionFailed } from '../state/honest_errors.js';

export interface GuardDecision {
    block: boolean;
    reason: string | null;
}

export interface IdlePickupGuardInput {
    event?: string | { type?: string; pickup?: boolean } | null;
    hasActivePlan?: boolean;
    hasActiveDelivery?: boolean;
    action?: BotAction | null;
    plan?: boolean;
}

function isPickup(ev: IdlePickupGuardInput['event']): boolean {
    if (!ev) return false;
    if (typeof ev === 'string') return ev === 'bot_pickup' || ev === 'pickup';
    return ev.type === 'bot_pickup' || ev.pickup === true;
}

export function checkIdlePickupGuard(input: IdlePickupGuardInput): GuardDecision & { idle: boolean; dropAction: boolean; dropPlan: boolean } {
    const idle = isPickup(input.event) && !input.hasActivePlan && !input.hasActiveDelivery;
    if (!idle) return { block: false, idle: false, dropAction: false, dropPlan: false, reason: null };
    const dropAction = input.action?.name === 'givePlayer';
    const dropPlan = !!input.plan;
    const block = dropAction || dropPlan || (input.action === undefined && input.plan === undefined);
    return {
        block,
        idle: true,
        dropAction,
        dropPlan,
        reason: block ? 'idle pickup without an active delivery task' : null,
    };
}

export function checkDuplicateTerminalAction(
    machine: TaskStateMachine | null | undefined,
    action: BotAction | string,
): { allowed: boolean; duplicate: boolean; reason: string | null } {
    if (!machine) return { allowed: true, duplicate: false, reason: null };
    return machine.checkActionAllowed(action);
}

export function guardLatestFailure(
    recentResults: readonly (ActionResult | null | undefined)[] | null | undefined,
): { failed: boolean; error: string | null } {
    const f = latestActionFailed(recentResults);
    return { failed: f.failed, error: f.error };
}
