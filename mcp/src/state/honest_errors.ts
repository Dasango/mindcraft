import type { ActionFailureReason, ActionResult, BotAction } from '../types/index.js';

export type ErrorCategory =
    | 'wrong_tool'
    | 'missing_item'
    | 'unreachable_target'
    | 'blocked_path'
    | 'no_surface_blocks'
    | 'timeout'
    | 'disconnected'
    | 'invalid_args'
    | 'unknown';

export const ERROR_CATEGORIES: readonly ErrorCategory[] = [
    'wrong_tool', 'missing_item', 'unreachable_target', 'blocked_path', 'no_surface_blocks',
    'timeout', 'disconnected', 'invalid_args', 'unknown',
];

export interface FailureContext {
    goal?: string;
    heldItem?: string;
    log?: string;
}

export interface HonestFailureReport {
    category: ErrorCategory;
    retryable: boolean;
    factualSummary: string;
    suggestedFix: string;
    forbidClaimingSuccess: true;
    action: string;
    reason: ActionFailureReason | null;
}

type ActionLike = BotAction | string | null | undefined;

function actionName(a: ActionLike): string {
    if (!a) return '';
    return typeof a === 'string' ? a.trim() : String(a.name ?? '').trim();
}

function actionText(a: ActionLike): string {
    if (!a) return '';
    if (typeof a === 'string') return a;
    try { return a.name + ' ' + JSON.stringify(a.params ?? {}); } catch { return a.name; }
}

function norm(s: unknown): string {
    return String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

const FIXES: Record<ErrorCategory, string> = {
    wrong_tool: 'Equip the correct tool for this block (or report that no suitable tool is available).',
    missing_item: 'Check the inventory; obtain the missing item first or report that it is missing.',
    unreachable_target: 'Find a reachable target or path; if none exists, report it cannot be reached.',
    blocked_path: 'Look for another route; do not dig straight down. If blocked, report it.',
    no_surface_blocks: 'No exposed surface block of that type nearby: explore or search elsewhere.',
    timeout: 'The action did not finish in time; re-check the world state before retrying or report the timeout.',
    disconnected: 'The bot is not connected to the world; reconnect before acting.',
    invalid_args: 'Fix the command name or parameters before retrying.',
    unknown: 'Inspect the world/inventory to find the real cause and report it plainly.',
};

const RETRYABLE: Record<ErrorCategory, boolean> = {
    wrong_tool: true,
    missing_item: false,
    unreachable_target: true,
    blocked_path: true,
    no_surface_blocks: false,
    timeout: true,
    disconnected: false,
    invalid_args: false,
    unknown: true,
};

export function classifyActionFailure(action: ActionLike, result: ActionResult | null | undefined, context: FailureContext = {}): HonestFailureReport {
    const name = actionName(action);
    const reason: ActionFailureReason | null = result && result.ok === false ? result.reason : null;
    const errText = result && result.ok === false ? result.error : '';
    const detail = result && 'detail' in result ? (result.detail ?? '') : '';
    const text = norm([errText, detail, context.log ?? '', actionText(action)].join(' '));

    let category: ErrorCategory = 'unknown';
    if (/disconnect|not connected|socket closed|connection (lost|closed)|bot (is )?offline/.test(text)) category = 'disconnected';
    else if (/no[_ ]surface|no (visible|exposed|surface) (block|target)|buried|underwater|only buried/.test(text)) category = 'no_surface_blocks';
    else if (/wrong tool|need(s)? (a |an )?(pickaxe|axe|shovel|shears)|no suitable tool|requires? (a |an )?(pickaxe|axe|shovel)|cannot harvest|tool too weak|missing tool|right tools/.test(text) || reason === 'missing_tool') category = 'wrong_tool';
    else if (/missing item|don'?t have|do not have|not in (the )?inventory|no .+ in inventory|out of /.test(text)) category = 'missing_item';
    else if (/timeout|timed out|exceeded/.test(text) || reason === 'timeout') category = 'timeout';
    else if (/blocked|obstruct|stuck|cannot dig/.test(text)) category = 'blocked_path';
    else if (/unreachable|no path|cannot reach|can'?t reach|too far|not found|no .* nearby/.test(text) || reason === 'unreachable' || reason === 'not_found') category = 'unreachable_target';
    else if (/invalid|unknown command|bad param|schema|required/.test(text) || reason === 'invalid_params') category = 'invalid_args';

    const errClean = String(errText || detail || 'failed').replace(/\s+/g, ' ').trim().slice(0, 160);
    const factualSummary = (name ? name + ' failed' : 'action failed') + ' (' + category + '): ' + errClean;
    return {
        category,
        retryable: RETRYABLE[category],
        factualSummary,
        suggestedFix: FIXES[category],
        forbidClaimingSuccess: true,
        action: name,
        reason,
    };
}

export function latestActionFailed(recentResults: readonly (ActionResult | null | undefined)[] | null | undefined): {
    failed: boolean;
    error: string | null;
    reason: ActionFailureReason | null;
} {
    const results = (recentResults ?? []).filter((r): r is ActionResult => !!r && typeof r.ok === 'boolean');
    const latest = results.length ? results[results.length - 1] : undefined;
    if (!latest || latest.ok) return { failed: false, error: null, reason: null };
    return { failed: true, error: latest.error, reason: latest.reason };
}

export function verifyBlockBroken(beforeBlock: string | null | undefined, afterBlock: string | null | undefined): ActionResult {
    const before = String(beforeBlock ?? '').toLowerCase();
    const after = String(afterBlock ?? '').toLowerCase();
    const isAir = (b: string) => b === 'air' || b === 'cave_air' || b === 'void_air';
    if (!before || isAir(before)) return { ok: false, error: 'target block was already empty', reason: 'not_found', retryable: false };
    if (isAir(after) || after !== before) return { ok: true, error: null, reason: null, retryable: false, detail: before + ' -> ' + (after || 'air') };
    return { ok: false, error: 'block remained ' + after + ' after dig attempt', reason: 'no_effect', retryable: true };
}

export function verifyInventoryGain(
    beforeCounts: Readonly<Record<string, number>> | null | undefined,
    afterCounts: Readonly<Record<string, number>> | null | undefined,
    item: string,
    minDelta = 1,
): ActionResult {
    const key = String(item ?? '').trim().toLowerCase();
    const before = Number(beforeCounts?.[key] ?? 0);
    const after = Number(afterCounts?.[key] ?? 0);
    const gained = after - before;
    if (gained >= minDelta) return { ok: true, error: null, reason: null, retryable: false, detail: key + ' +' + gained };
    return { ok: false, error: 'expected gain of ' + minDelta + ' ' + key + ', measured ' + gained, reason: 'no_effect', retryable: true };
}
