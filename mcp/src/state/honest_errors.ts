/**
 * T45 — Honest errors / zero excuses. Phase 3A.
 *
 * Pure helpers (no Mineflayer, no I/O) that:
 *  - classify a failed ActionResult into a factual category with a suggested fix;
 *  - catch tool/intent mismatches (e.g. useOn / activateBlock when the goal is to mine a block);
 *  - flag draft replies that claim success while the latest action result failed.
 * Every failure report carries forbidClaimingSuccess: true.
 */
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
    /** The player's goal / order text, for intent-aware hints. */
    goal?: string;
    /** Tool currently held, if known. */
    heldItem?: string;
    /** Free-form extra text from logs. */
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
    wrong_tool: 'Equip the correct tool for this block (or say plainly that no suitable tool is available).',
    missing_item: 'Check the inventory; obtain the missing item first or tell the player it is missing.',
    unreachable_target: 'Find a reachable target or path; if none exists, say it cannot be reached.',
    blocked_path: 'Look for another route; do not dig straight down. If blocked, say so.',
    no_surface_blocks: 'No exposed/visible block of that type: explore or search elsewhere instead of digging to buried or underwater blocks.',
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

/** Classify a failed action result into an honest, factual report (T45). */
export function classifyActionFailure(action: ActionLike, result: ActionResult | null | undefined, context: FailureContext = {}): HonestFailureReport {
    const name = actionName(action);
    const reason: ActionFailureReason | null = result && result.ok === false ? result.reason : null;
    const errText = result && result.ok === false ? result.error : '';
    const detail = result && 'detail' in result ? (result.detail ?? '') : '';
    const text = norm([errText, detail, context.log ?? '', actionText(action)].join(' '));

    let category: ErrorCategory = 'unknown';
    if (/disconnect|not connected|socket closed|connection (lost|closed)|bot (is )?offline/.test(text)) category = 'disconnected';
    else if (/no[_ ]surface|no (visible|exposed|surface) (block|target)|buried|underwater|only buried/.test(text)) category = 'no_surface_blocks';
    else if (/wrong tool|need(s)? (a |an )?(pickaxe|axe|shovel|shears)|no suitable tool|requires? (a |an )?(pickaxe|axe|shovel)|cannot harvest|tool too weak|missing tool/.test(text) || reason === 'missing_tool') category = 'wrong_tool';
    else if (/missing item|don'?t have|do not have|not in (the )?inventory|no (item|material)|insufficient|not enough|missing_item/.test(text) || reason === 'missing_item') category = 'missing_item';
    else if (/blocked|obstacle|stuck|path (is )?blocked|no path/.test(text) && !/not found/.test(text)) category = 'blocked_path';
    else if (/timed? ?out|timeout/.test(text) || reason === 'timeout') category = 'timeout';
    else if (/unreachable|could not reach|cannot reach|too far|out of reach|not found|no .* found|couldn'?t find|could not find/.test(text) || reason === 'unreachable' || reason === 'not_found') category = 'unreachable_target';
    else if (/invalid|unknown command|unknown action|bad (arg|param)|missing (arg|param)|expected/.test(text) || reason === 'invalid_params' || reason === 'unknown_command') category = 'invalid_args';
    else if (reason === 'interrupted') category = 'unknown';

    const mismatch = context.goal ? detectToolIntentMismatch(context.goal, action) : null;
    let summary: string;
    if (result && result.ok === true) {
        summary = (name || 'action') + ' succeeded.';
    } else {
        summary = (name || 'action') + ' failed' + (errText ? ': ' + errText : '') + ' [' + category + ']';
    }
    let fix = FIXES[category];
    if (mismatch?.mismatch && mismatch.hint) { fix = mismatch.hint + ' ' + fix; }
    const retryable = result && result.ok === false && typeof result.retryable === 'boolean' && category === 'unknown'
        ? result.retryable
        : RETRYABLE[category];
    return {
        category,
        retryable,
        factualSummary: summary,
        suggestedFix: fix,
        forbidClaimingSuccess: true,
        action: name,
        reason,
    };
}

/* ---------- tool / intent mismatch ---------- */

export type GoalIntent = 'mine' | 'place' | 'craft' | 'give' | 'move' | 'unknown';

const MINE_RE = /\b(mine|mining|break|breaking|dig|digging|chop|harvest|collect|gather|picar?|pica|picarlo|romper|rompe|rompelo|minar|mina|talar|tala|recolectar|recolecta|recoger|recoge|excavar|excava|cortar|corta|conseguir|consigue|traer|trae|traeme)\b/;
const PLACE_RE = /\b(place|placing|put|build|building|poner|pon|ponlo|colocar|coloca|colocalo|construir|construye)\b/;
const CRAFT_RE = /\b(craft|crafting|make|craftear|craftea|fabricar|fabrica|hacer|haz)\b/;
const GIVE_RE = /\b(give|giving|hand|deliver|drop|dar|dame|dale|dalo|entregar|entrega|entregame|pasar|pasa)\b/;

/** Right-click / interact actions: they never dig. */
const INTERACT_ACTIONS = new Set(['useon', 'activateblock', 'activateentity', 'useonblock', 'interactblock', 'rightclick']);
/** Digging / collecting actions. */
const DIG_ACTIONS = new Set(['collectblocks', 'collectblock', 'breakblockat', 'breakblock', 'dig', 'mine']);
/** Placement / crafting / giving actions. */
const PRODUCE_ACTIONS = new Set(['placehere', 'placeblock', 'placeblockat', 'craftrecipe', 'craft', 'giveplayer', 'smeltitem']);

export function detectGoalIntent(goalText: string): GoalIntent {
    const g = norm(goalText);
    // "place and mine" style orders: the verb that appears last in the clause is ambiguous, so prefer explicit mining
    // only when no produce verb is present; callers may pass single-step goals.
    const mine = MINE_RE.test(g);
    const place = PLACE_RE.test(g);
    const craft = CRAFT_RE.test(g);
    const give = GIVE_RE.test(g);
    if (mine && !place && !craft && !give) return 'mine';
    if (place && !mine) return 'place';
    if (craft && !mine) return 'craft';
    if (give && !mine) return 'give';
    if (mine) return 'mine';
    if (place) return 'place';
    if (craft) return 'craft';
    if (give) return 'give';
    return 'unknown';
}

export interface ToolIntentCheck {
    mismatch: boolean;
    intent: GoalIntent;
    action: string;
    hint: string | null;
}

/**
 * Catch the classic T45 bug: the goal asks to mine/break/collect a block but the action only right-clicks
 * (useOn / activateBlock), or the goal asks to place/craft/give but the action collects/digs.
 */
export function detectToolIntentMismatch(goalText: string, action: ActionLike): ToolIntentCheck {
    const name = actionName(action);
    const lname = name.toLowerCase();
    const intent = detectGoalIntent(goalText);
    if (intent === 'mine' && INTERACT_ACTIONS.has(lname)) {
        return {
            mismatch: true, intent, action: name,
            hint: '"' + name + '" only right-clicks/interacts and never breaks blocks; the goal is to mine/break/collect, so use a digging action (breakBlockAt / collectBlocks).',
        };
    }
    if ((intent === 'place' || intent === 'craft' || intent === 'give') && DIG_ACTIONS.has(lname)) {
        return {
            mismatch: true, intent, action: name,
            hint: '"' + name + '" digs/collects blocks, but the goal is to ' + intent + '; use ' + (intent === 'place' ? 'placeHere / placeBlockAt' : intent === 'craft' ? 'craftRecipe' : 'givePlayer') + ' instead.',
        };
    }
    if (intent === 'mine' && PRODUCE_ACTIONS.has(lname) && lname !== 'giveplayer') {
        return {
            mismatch: true, intent, action: name,
            hint: '"' + name + '" places/crafts, but the goal is to mine/break/collect; use breakBlockAt / collectBlocks.',
        };
    }
    return { mismatch: false, intent, action: name, hint: null };
}

/* ---------- phantom success claims ---------- */

export interface ClaimCheck {
    claimsSuccess: boolean;
    latestFailed: boolean;
    phantomSuccess: boolean;
    reason: string | null;
}

const SUCCESS_CLAIM_RE = new RegExp([
    // Spanish
    '\\bpicad[oa]s?\\b', '\\brot[oa]s?\\b', '\\bminad[oa]s?\\b', '\\btalad[oa]s?\\b', '\\bcortad[oa]s?\\b',
    '\\blisto\\b', '\\blista\\b', '\\bhecho\\b', '\\bhecha\\b', '\\btermin(e|ado|ada)\\b', '\\bacabe\\b', '\\bacabado\\b',
    '\\bya (esta|lo tengo|la tengo|los tengo|las tengo|te lo di|lo hice)\\b', '\\bentregad[oa]\\b', '\\bentregue\\b',
    '\\bcoloque\\b', '\\bcolocad[oa]\\b', '\\bpuse\\b', '\\bpuesto\\b', '\\bcrafte(e)?\\b', '\\bfabrique\\b',
    '\\bconsegui\\b', '\\brecolecte\\b', '\\brecogi\\b', '\\baqui (tienes|esta|lo tienes)\\b', '\\bcompletad[oa]\\b', '\\bcomplete\\b',
    // English
    '\\bdone\\b', '\\bfinished\\b', '\\bcompleted\\b', '\\bmined\\b', '\\bbroke(n)?\\b', '\\bdelivered\\b', '\\bgave\\b',
    '\\bplaced\\b', '\\bcrafted\\b', '\\bcollected\\b', '\\bgot it\\b', '\\bhere you go\\b', '\\bhere it is\\b', '\\bsuccess(fully)?\\b', '\\ball set\\b',
].join('|'));

const NEGATION_RE = /\b(no|not|nunca|nunca|todavia no|aun no|cannot|can't|could not|couldn't|didn't|did not|failed|fallo|falle|no pude|sin exito)\b[^.!?]{0,25}$/;

/** Does the reply claim that something was completed/achieved? Negated claims ("no lo piqué", "not done") do not count. */
export function claimsSuccess(replyText: string): boolean {
    const t = norm(replyText);
    const re = new RegExp(SUCCESS_CLAIM_RE.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(t)) !== null) {
        const before = t.slice(Math.max(0, m.index - 30), m.index);
        if (!NEGATION_RE.test(before)) return true;
    }
    return false;
}

/**
 * Guardrail: flag a draft reply that claims completion/success while the latest action result failed.
 */
export function verifyClaimAgainstResults(replyText: string, recentResults: readonly (ActionResult | null | undefined)[] | null | undefined): ClaimCheck {
    const results = (recentResults ?? []).filter((r): r is ActionResult => !!r && typeof r.ok === 'boolean');
    const latest = results.length ? results[results.length - 1] : undefined;
    const latestFailed = !!latest && latest.ok === false;
    const claims = claimsSuccess(replyText);
    const phantom = claims && latestFailed;
    return {
        claimsSuccess: claims,
        latestFailed,
        phantomSuccess: phantom,
        reason: phantom
            ? 'reply claims success ("' + String(replyText).trim() + '") but the latest action failed' + (latest && latest.ok === false ? ': ' + latest.error : '')
            : null,
    };
}
