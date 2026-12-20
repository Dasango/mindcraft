/**
 * Core domain types for the MCP brain (Phase 1 scaffold).
 * Types only: nothing here changes the behaviour of the existing .js code.
 */

/** Parameters of a Mindcraft command, as the model proposes them. */
export type ActionParams = Record<string, unknown>;

/** A command the bot can execute, e.g. { name: "goTo", params: { target: { player: "Alejo28mil" } } }. */
export interface BotAction {
    name: string;
    params: ActionParams;
}

/** Honest classification of why an action did not succeed (T45). */
export type ActionFailureReason =
    | 'unknown_command'
    | 'invalid_params'
    | 'not_found'
    | 'unreachable'
    | 'missing_item'
    | 'missing_tool'
    | 'no_effect'
    | 'interrupted'
    | 'timeout'
    | 'unsafe'
    | 'error';

export const ACTION_FAILURE_REASONS = [
    'unknown_command', 'invalid_params', 'not_found', 'unreachable', 'missing_item',
    'missing_tool', 'no_effect', 'interrupted', 'timeout', 'unsafe', 'error',
] as const satisfies readonly ActionFailureReason[];

/**
 * Verified outcome of executing an action. ok is only true when the effect was
 * checked (world/inventory), never just because the call did not throw (T45).
 */
export type ActionResult =
    | { ok: true; error: null; reason: null; retryable: false; detail?: string }
    | { ok: false; error: string; reason: ActionFailureReason; retryable: boolean; detail?: string };

export type GameEventType =
    | 'chat'
    | 'game_hurt'
    | 'game_died'
    | 'game_respawn'
    | 'bot_pickup'
    | 'bot_disconnected';

export const GAME_EVENT_TYPES = [
    'chat', 'game_hurt', 'game_died', 'game_respawn', 'bot_pickup', 'bot_disconnected',
] as const satisfies readonly GameEventType[];

/** Something that happened in the game or chat and may wake the brain. t is epoch ms. */
export interface GameEvent {
    type: GameEventType;
    agent: string;
    t: number;
    /** Who caused it / spoke (player or bot name), when known. */
    from?: string;
    /** Chat text, pickup description, disconnect reason, etc. */
    message?: string;
    /** Origin tag used today by the bridge, e.g. "game". */
    source?: string;
    data?: Record<string, unknown>;
}

export type TaskState =
    | 'IDLE'
    | 'PLANNING'
    | 'EXECUTING'
    | 'VERIFYING'
    | 'DONE'
    | 'FAILED'
    | 'CANCELLED';

export const TASK_STATES = [
    'IDLE', 'PLANNING', 'EXECUTING', 'VERIFYING', 'DONE', 'FAILED', 'CANCELLED',
] as const satisfies readonly TaskState[];

/** Terminal states: a hit, death or pickup must never move a task out of these. */
export const TERMINAL_TASK_STATES: readonly TaskState[] = ['DONE', 'FAILED', 'CANCELLED'];

export function isTerminalTaskState(state: TaskState): boolean {
    return TERMINAL_TASK_STATES.includes(state);
}

/** One step of a planner plan. */
export interface PlanStep {
    action: BotAction;
    /** Short line spoken AFTER the step succeeds. */
    say?: string;
    max_seconds?: number;
}

export interface Plan {
    goal: string;
    steps: PlanStep[];
    /** true = inspect the new state and plan more afterwards. */
    continue: boolean;
}

/** A player order tracked by the task state machine (Phase 3). */
export interface TaskRecord {
    id: string;
    bot: string;
    /** The order as the player said it. */
    goal: string;
    requestedBy?: string;
    state: TaskState;
    plan?: Plan;
    stepIndex: number;
    createdAt: number;
    updatedAt: number;
    /** Set when the task ends in FAILED (honest reason, T45). */
    failure?: { reason: ActionFailureReason; error: string };
    /** Result of the last verified step, if any. */
    lastResult?: ActionResult;
}

/* ---------- Memory: three layers ---------- */

/** Layer 1: working memory (RAM). Strict TTL; ephemeral actions are dropped when they finish. */
export interface WorkingEntry {
    layer: 'working';
    id: string;
    kind: 'active_task' | 'own_utterance' | 'conversation' | 'ephemeral_action';
    text: string;
    createdAt: number;
    /** epoch ms; null = cleared explicitly (e.g. when the action ends). */
    expiresAt: number | null;
}

/** Layer 2: episodic log (ring buffer of recent chat/events/actions with timestamps). */
export interface EpisodicEntry {
    layer: 'episodic';
    id: string;
    kind: 'chat' | 'event' | 'action';
    text: string;
    actor?: string;
    t: number;
}

export type SemanticCategory = 'player' | 'place' | 'completed_deed' | 'rule' | 'goal';

export const SEMANTIC_CATEGORIES = [
    'player', 'place', 'completed_deed', 'rule', 'goal',
] as const satisfies readonly SemanticCategory[];

/** core facts never expire on their own; minor facts may. */
export type FactImportance = 'core' | 'minor';

/** Layer 3: durable semantic memory, per bot. key is the dedupe key within a category. */
export interface SemanticFact {
    layer: 'semantic';
    id: string;
    category: SemanticCategory;
    key: string;
    text: string;
    importance: FactImportance;
    createdAt: number;
    updatedAt: number;
    expiresAt?: number | null;
    tags?: string[];
}

export type MemoryEntry = WorkingEntry | EpisodicEntry | SemanticFact;
export type MemoryLayer = MemoryEntry['layer'];

/** Reflex model reply: { say, action, plan }. */
export interface ReflexDecision {
    say: string;
    action: BotAction | null;
    plan: boolean;
}

/** Memory operations the model (or code) may request on layer 3. */
export type MemoryOperation =
    | { op: 'write'; category: SemanticCategory; key: string; text: string; importance?: FactImportance; tags?: string[] }
    | { op: 'update'; id?: string; category?: SemanticCategory; key?: string; text: string; importance?: FactImportance; tags?: string[] }
    | { op: 'forget'; id?: string; category?: SemanticCategory; key?: string };
