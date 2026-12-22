

export type ActionParams = Record<string, unknown>;

export interface BotAction {
    name: string;
    params: ActionParams;
}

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

export interface GameEvent {
    type: GameEventType;
    agent: string;
    t: number;

    from?: string;

    message?: string;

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

export const TERMINAL_TASK_STATES: readonly TaskState[] = ['DONE', 'FAILED', 'CANCELLED'];

export function isTerminalTaskState(state: TaskState): boolean {
    return TERMINAL_TASK_STATES.includes(state);
}

export interface PlanStep {
    action: BotAction;

    say?: string;
    max_seconds?: number;
}

export interface Plan {
    goal: string;
    steps: PlanStep[];

    continue: boolean;
}

export interface TaskRecord {
    id: string;
    bot: string;

    goal: string;
    requestedBy?: string;
    state: TaskState;
    plan?: Plan;
    stepIndex: number;
    createdAt: number;
    updatedAt: number;

    failure?: { reason: ActionFailureReason; error: string };

    lastResult?: ActionResult;
}

export interface WorkingEntry {
    layer: 'working';
    id: string;
    kind: 'active_task' | 'own_utterance' | 'conversation' | 'ephemeral_action';
    text: string;
    createdAt: number;

    expiresAt: number | null;
}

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

export type FactImportance = 'core' | 'minor';

export type MemoryTier = 'permanent' | 'month' | 'day' | 'hour' | 'minute' | 'ephemeral';

export const MEMORY_TIERS = [
    'permanent', 'month', 'day', 'hour', 'minute', 'ephemeral',
] as const satisfies readonly MemoryTier[];

export const MEMORY_TIER_TTL_MS: Record<MemoryTier, number | null> = {
    permanent: null,
    month: 30 * 24 * 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
    hour: 60 * 60 * 1000,
    minute: 10 * 60 * 1000,
    ephemeral: 30 * 1000,
};

export const MEMORY_TIER_RANK: Record<MemoryTier, number> = {
    ephemeral: 0,
    minute: 1,
    hour: 2,
    day: 3,
    month: 4,
    permanent: 5,
};

export interface SemanticFact {
    layer: 'semantic';
    id: string;
    category: SemanticCategory;
    key: string;
    text: string;
    importance: FactImportance;
    tier?: MemoryTier;
    createdAt: number;
    updatedAt: number;
    expiresAt?: number | null;
    tags?: string[];
}

export type MemoryEntry = WorkingEntry | EpisodicEntry | SemanticFact;
export type MemoryLayer = MemoryEntry['layer'];

export interface ReflexDecision {
    say: string;
    action: BotAction | null;
    plan: boolean;
}

export type MemoryOperation =
    | { op: 'write'; id?: string; category: SemanticCategory; key: string; text: string; importance?: FactImportance; tier?: MemoryTier; ttl_ms?: number; resolved?: boolean; tags?: string[] }
    | { op: 'update'; id?: string; category?: SemanticCategory; key?: string; text: string; importance?: FactImportance; tier?: MemoryTier; ttl_ms?: number; resolved?: boolean; tags?: string[] }
    | { op: 'forget'; id?: string; category?: SemanticCategory; key?: string };
