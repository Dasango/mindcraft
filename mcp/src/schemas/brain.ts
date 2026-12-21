/**
 * Zod schemas (Zod 4) validating LLM replies, action payloads, results, events,
 * task states and memory operations (Phase 1 scaffold).
 */
import { z } from 'zod';
import type {
    ActionResult, BotAction, GameEvent, MemoryOperation, Plan, ReflexDecision, SemanticFact, TaskRecord,
} from '../types/index.js';
import { ACTION_FAILURE_REASONS, GAME_EVENT_TYPES, SEMANTIC_CATEGORIES, TASK_STATES } from '../types/index.js';

const nonEmpty = z.string().trim().min(1);

export const actionParamsSchema = z.record(z.string(), z.unknown());

export const botActionSchema = z.object({
    name: nonEmpty,
    params: actionParamsSchema.default({}),
});

export const actionFailureReasonSchema = z.enum(ACTION_FAILURE_REASONS);

/** ok:true requires no error; ok:false requires a message and an honest reason (T45). */
export const actionResultSchema = z.discriminatedUnion('ok', [
    z.object({
        ok: z.literal(true),
        error: z.null().default(null),
        reason: z.null().default(null),
        retryable: z.literal(false).default(false),
        detail: z.string().optional(),
    }),
    z.object({
        ok: z.literal(false),
        error: nonEmpty,
        reason: actionFailureReasonSchema,
        retryable: z.boolean(),
        detail: z.string().optional(),
    }),
]);

export const gameEventTypeSchema = z.enum(GAME_EVENT_TYPES);

export const gameEventSchema = z.object({
    type: gameEventTypeSchema,
    agent: nonEmpty,
    t: z.number().int().nonnegative(),
    from: z.string().optional(),
    message: z.string().optional(),
    source: z.string().optional(),
    data: z.record(z.string(), z.unknown()).optional(),
});

export const taskStateSchema = z.enum(TASK_STATES);

export const planStepSchema = z.object({
    action: botActionSchema,
    say: z.string().optional(),
    max_seconds: z.number().positive().optional(),
});

/** Planner reply as specified in PLANNER_RULES: {"goal", "steps" (max 6), "continue"}. */
/** (T25/T24) optional intent of a reflex/planner reply toward the running plan. */
export const planIntentSchema = z.enum(['replace', 'append', 'pause', 'resume', 'cancel', 'continue']);

export const plannerReplySchema = z.object({
    goal: z.string(),
    steps: z.array(planStepSchema).max(6),
    continue: z.boolean().default(false),
    // (T25/T24) how this reply relates to a plan already running; (T34) durable memory updates.
    plan_intent: planIntentSchema.optional(),
    memory_ops: z.array(z.unknown()).optional(),
});

export const planSchema = plannerReplySchema;

/** Reflex reply as specified in REFLEX_RULES: {"say", "action"|null, "plan"}. */
export const reflexDecisionSchema = z.object({
    say: z.string().default(''),
    action: botActionSchema.nullable().default(null),
    plan: z.boolean().default(false),
    // (T25/T24) how this reply relates to a plan already running; (T34) durable memory updates.
    plan_intent: planIntentSchema.optional(),
    memory_ops: z.array(z.unknown()).optional(),
});

export const taskRecordSchema = z.object({
    id: nonEmpty,
    bot: nonEmpty,
    goal: z.string(),
    requestedBy: z.string().optional(),
    state: taskStateSchema,
    plan: planSchema.optional(),
    stepIndex: z.number().int().nonnegative().default(0),
    createdAt: z.number().nonnegative(),
    updatedAt: z.number().nonnegative(),
    failure: z.object({ reason: actionFailureReasonSchema, error: nonEmpty }).optional(),
    lastResult: actionResultSchema.optional(),
});

/* ---------- Memory ---------- */

export const semanticCategorySchema = z.enum(SEMANTIC_CATEGORIES);
export const factImportanceSchema = z.enum(['core', 'minor']);

export const workingEntrySchema = z.object({
    layer: z.literal('working'),
    id: nonEmpty,
    kind: z.enum(['active_task', 'own_utterance', 'conversation', 'ephemeral_action']),
    text: z.string(),
    createdAt: z.number().nonnegative(),
    expiresAt: z.number().nonnegative().nullable(),
});

export const episodicEntrySchema = z.object({
    layer: z.literal('episodic'),
    id: nonEmpty,
    kind: z.enum(['chat', 'event', 'action']),
    text: z.string(),
    actor: z.string().optional(),
    t: z.number().nonnegative(),
});

export const semanticFactSchema = z.object({
    layer: z.literal('semantic'),
    id: nonEmpty,
    category: semanticCategorySchema,
    key: nonEmpty,
    text: nonEmpty,
    importance: factImportanceSchema.default('minor'),
    createdAt: z.number().nonnegative(),
    updatedAt: z.number().nonnegative(),
    expiresAt: z.number().nonnegative().nullable().optional(),
    tags: z.array(z.string()).optional(),
});

export const memoryEntrySchema = z.discriminatedUnion('layer', [
    workingEntrySchema, episodicEntrySchema, semanticFactSchema,
]);

export const memoryWriteSchema = z.object({
    op: z.literal('write'),
    category: semanticCategorySchema,
    key: nonEmpty,
    text: nonEmpty,
    importance: factImportanceSchema.optional(),
    tags: z.array(z.string()).optional(),
});

export const memoryUpdateSchema = z.object({
    op: z.literal('update'),
    id: nonEmpty.optional(),
    category: semanticCategorySchema.optional(),
    key: nonEmpty.optional(),
    text: nonEmpty,
    importance: factImportanceSchema.optional(),
    tags: z.array(z.string()).optional(),
}).refine(v => Boolean(v.id || v.key), { message: 'update needs "id" or "key"' });

export const memoryForgetSchema = z.object({
    op: z.literal('forget'),
    id: nonEmpty.optional(),
    category: semanticCategorySchema.optional(),
    key: nonEmpty.optional(),
}).refine(v => Boolean(v.id || v.key || v.category), { message: 'forget needs "id", "key" or "category"' });

export const memoryOperationSchema = z.union([memoryWriteSchema, memoryUpdateSchema, memoryForgetSchema]);

/* ---------- Safe parse helpers ---------- */

export type SafeParseResult<T> =
    | { ok: true; data: T; error: null }
    | { ok: false; data: null; error: string };

function formatIssues(err: z.ZodError): string {
    return err.issues
        .map(i => (i.path.length ? i.path.map(String).join('.') + ': ' : '') + i.message)
        .join('; ');
}

/** Validate an already-parsed value. Never throws. */
export function safeParse<S extends z.ZodType>(schema: S, value: unknown): SafeParseResult<z.output<S>> {
    const r = schema.safeParse(value);
    if (r.success) return { ok: true, data: r.data, error: null };
    return { ok: false, data: null, error: formatIssues(r.error) };
}

/** First JSON object in a model reply (tolerates code fences and chatter), like brain.js parseJsonReply. */
export function extractJsonObject(text: unknown): unknown {
    const s = String(text ?? '');
    const start = s.indexOf('{');
    if (start < 0) return undefined;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) {
            try { return JSON.parse(s.slice(start, i + 1)); } catch { return undefined; }
        }
    }
    return undefined;
}

/** Parse raw LLM text (or an already-parsed object) and validate it. Never throws. */
export function safeParseLlmJson<S extends z.ZodType>(schema: S, raw: unknown): SafeParseResult<z.output<S>> {
    let value: unknown = raw;
    if (typeof raw === 'string' || raw == null) {
        value = extractJsonObject(raw);
        if (value === undefined) return { ok: false, data: null, error: 'no valid JSON object in reply' };
    }
    return safeParse(schema, value);
}

export const parseReflexDecision = (raw: unknown): SafeParseResult<ReflexDecision> =>
    safeParseLlmJson(reflexDecisionSchema, raw);
export const parsePlannerReply = (raw: unknown): SafeParseResult<Plan> =>
    safeParseLlmJson(plannerReplySchema, raw);
export const parseBotAction = (raw: unknown): SafeParseResult<BotAction> =>
    safeParseLlmJson(botActionSchema, raw);
export const parseActionResult = (raw: unknown): SafeParseResult<ActionResult> =>
    safeParseLlmJson(actionResultSchema, raw);
export const parseGameEvent = (raw: unknown): SafeParseResult<GameEvent> =>
    safeParseLlmJson(gameEventSchema, raw);
export const parseTaskRecord = (raw: unknown): SafeParseResult<TaskRecord> =>
    safeParseLlmJson(taskRecordSchema, raw);
export const parseSemanticFact = (raw: unknown): SafeParseResult<SemanticFact> =>
    safeParseLlmJson(semanticFactSchema, raw);
export const parseMemoryOperation = (raw: unknown): SafeParseResult<MemoryOperation> =>
    safeParseLlmJson(memoryOperationSchema, raw);
