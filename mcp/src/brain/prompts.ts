/**
 * Phase 4A — compact, low-token prompt builders for the reflex and the planner.
 * They reuse the existing rules of mcp/brain.js only in condensed form and add the
 * T45 honest-error rule and the T46 inventory-first guidance.
 */
import type { MemoryManager, PromptContextOptions } from '../memory/index.js';
import type { TaskStateMachine } from '../state/task_machine.js';

/** T45: never invent progress or claim success after a failed action. */
export const T45_HONEST_RULE =
    'Honesty (T45): never invent progress or claim success ("listo", "picado", "done", "aqui tienes") when an action failed or was not verified. If something failed, say briefly what really failed and why.';

/** T46: check inventory first; prefer exposed surface blocks. */
export const T46_INVENTORY_FIRST_RULE =
    'Inventory first (T46): before collectBlocks, check Inventory; if you already have enough of the item, do NOT gather it again. Collect only visible surface blocks, never buried or underwater ones.';

export const COMPACT_REFLEX_RULES: readonly string[] = [
    'You are the instant reflex of NAME, a Minecraft bot. Decide the FIRST action to do now and a short reply (max 10 words, language of the new message).',
    'Multi-part orders: start only the first action and set "plan": true. Questions: answer with exact numbers, "action": null. Stop/cancel: "action": {"name":"stop"}.',
    'A hit, death or pickup is NOT a new request: never redo a finished or delivered task because of it. A pickup is not a gift: do not give it back unless asked.',
    'Bring/deliver: collect if missing, else goTo the player, "plan": true so the planner ends with givePlayer.',
    T45_HONEST_RULE,
    T46_INVENTORY_FIRST_RULE,
    'Targets: {"player":"<name>"} | {"entity_type":"cow"} | {"block_type":"oak_log"} | {"block_loc":[x,y,z]}.',
    'Mid-task (T25): if a plan is running and the new message adds something for later use "plan_intent": "append"; to change the task use "replace"; to stop use "cancel"; to wait use "pause"; to go on with a paused task use "resume"; for a question that must not interrupt use "continue". Multi-step orders (T24): keep every part of the order.',
    'Memory (T34): to remember/forget something durable ("recuerda que...", "olvida...") add "memory_ops": [{"op": "write"|"update"|"forget", "category": "player"|"place"|"rule"|"goal"|"completed_deed", "key": "short_stable_key", "text": "..."}]. Reuse the same key to correct a fact.',
    'Output ONLY JSON: {"say": string, "action": {"name": string, "params": object} | null, "plan": boolean, "plan_intent"?: string, "memory_ops"?: [...]}',
];

export const COMPACT_PLANNER_RULES: readonly string[] = [
    'You plan multi-step work for NAME, a Minecraft bot. The first action already started; plan what comes after it (max 6 steps).',
    'Each step: {"action": {"name", "params"}, "say": optional line said AFTER the step succeeds, "max_seconds"}. "continue": true only if you must inspect and plan more.',
    'Delivery: collect/craft if missing, goTo the player, then givePlayer. Never repeat a handover already done.',
    'Counts are exact: rely on the measured inventory change, not on beliefs.',
    T45_HONEST_RULE,
    T46_INVENTORY_FIRST_RULE,
    'Memory (T34): you may add "memory_ops" (same format as the reflex) to save a finished deed, a place or a future goal.',
    'Output ONLY JSON: {"goal": string, "steps": [...], "continue": boolean, "memory_ops"?: [...]}',
];

export interface PromptInput {
    botName: string;
    /** 3-layer memory; its buildPromptContext() text is embedded. */
    memory?: MemoryManager | null;
    memoryOptions?: PromptContextOptions;
    /** Prebuilt memory text (used when memory is not given). */
    memoryText?: string;
    /** Task state machine; its getPromptSummary() is embedded. */
    machine?: TaskStateMachine | null;
    taskSummary?: string;
    /** Compact command manual (one line per command). */
    commands?: string;
    /** Extra context lines (world state, inventory...). */
    context?: string;
}

export interface ReflexPromptInput extends PromptInput {
    /** The new player message / game event description. */
    message: string;
    from?: string;
    isEvent?: boolean;
}

export interface PlannerPromptInput extends PromptInput {
    order: string;
    firstAction?: string;
    progress?: readonly string[];
    verify?: boolean;
}

export interface BuiltPrompt {
    system: string;
    user: string;
}

function memoryBlock(input: PromptInput): string {
    if (input.memory) {
        try { return input.memory.buildPromptContext(input.memoryOptions ?? {}).text; } catch { /* fall through */ }
    }
    return input.memoryText ?? '';
}

function taskBlock(input: PromptInput): string {
    if (input.taskSummary !== undefined) return input.taskSummary;
    if (input.machine) {
        try { return input.machine.getPromptSummary(); } catch { /* ignore */ }
    }
    return '';
}

function joinLines(lines: ReadonlyArray<string | undefined | null>): string {
    return lines.filter((l): l is string => typeof l === 'string' && l.trim() !== '').join('\n');
}

/** Compact reflex prompt: system = rules (+ commands), user = memory + task + new message. */
export function buildReflexPrompt(input: ReflexPromptInput): BuiltPrompt {
    const system = joinLines([
        COMPACT_REFLEX_RULES.join('\n').replace(/\bNAME\b/g, input.botName),
        input.commands ? 'Commands:\n' + input.commands : '',
    ]);
    const task = taskBlock(input);
    const label = input.isEvent ? 'GAME EVENT (not a request): ' : 'New message' + (input.from ? ' from ' + input.from : '') + ': ';
    const user = joinLines([
        input.context,
        memoryBlock(input),
        task ? 'Task state: ' + task : '',
        label + '"' + String(input.message ?? '') + '"',
    ]);
    return { system, user };
}

/** Compact planner prompt: system = rules (+ commands), user = memory + task + order + progress. */
export function buildPlannerPrompt(input: PlannerPromptInput): BuiltPrompt {
    const system = joinLines([
        COMPACT_PLANNER_RULES.join('\n').replace(/\bNAME\b/g, input.botName),
        input.commands ? 'Commands:\n' + input.commands : '',
    ]);
    const task = taskBlock(input);
    const progress = input.progress ?? [];
    const user = joinLines([
        input.context,
        memoryBlock(input),
        task ? 'Task state: ' + task : '',
        'Order: ' + String(input.order ?? ''),
        'First action already started: ' + (input.firstAction || 'none'),
        progress.length ? 'Progress so far:\n- ' + progress.join('\n- ') : '',
        input.verify ? 'VERIFY: the steps finished. If the order is fully done, return {"goal": ..., "steps": [], "continue": false}; otherwise plan the fix.' : '',
    ]);
    return { system, user };
}
