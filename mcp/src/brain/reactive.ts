import { z } from 'zod';
import { MemoryManager } from '../memory/index.js';
import { MEMORY_TIERS, type MemoryOperation, type MemoryTier, type SemanticFact } from '../types/index.js';
import { memoryOperationSchema, safeParseLlmJson } from '../schemas/brain.js';
import { TOOL_CATEGORIES, formatToolListCompact, toolsForCategories, type CategorizedToolDef, type ToolCategory } from './tool_registry.js';

export const toolCategorySchema = z.enum(TOOL_CATEGORIES);

export const stage1DecisionSchema = z.object({
    say: z.string().nullable().optional(),
    needs_action: z.boolean().default(false),
    categories: z.array(toolCategorySchema).default([]),
    memory_query: z.string().optional(),
    memory_tiers: z.array(z.enum(MEMORY_TIERS)).optional(),
});

export type Stage1Decision = z.output<typeof stage1DecisionSchema>;

export const stage2ActionSchema = z.object({
    tool: z.string().min(1),
    params: z.record(z.string(), z.unknown()).default({}),
});

export const stage2DecisionSchema = z.object({
    actions: z.array(stage2ActionSchema).default([]),
    memory_ops: z.array(memoryOperationSchema).optional(),
    silent: z.boolean().default(true),
    say: z.string().nullable().optional(),
});

export type Stage2Decision = z.output<typeof stage2DecisionSchema>;

export interface ChatTurn {
    from: string;
    text: string;
    channel?: string;
    at?: number;
}

export interface MinimalBotState {
    pos: [number, number, number] | null;
    indoors: boolean;
    active_job: string | null;
}

export interface Stage1Payload {
    bot: string;
    state: MinimalBotState;
    recent_chat: ChatTurn[];
    system: string;
    user: string;
}

export interface Stage2Payload {
    bot: string;
    state: MinimalBotState;
    incoming: ChatTurn;
    already_said: string | null;
    memories: SemanticFact[];
    tools: CategorizedToolDef[];
    system: string;
    user: string;
}

export type ReactiveLlmCaller = (req: { stage: 1 | 2; system: string; user: string }) => Promise<string>;

export interface ReactiveBrainOptions {
    callLlm: ReactiveLlmCaller;
    dataDir?: string;
    maxRecentChat?: number;
    memoryLimit?: number;
    now?: () => number;
    enabled?: boolean;
}

export interface ReactiveTurnResult {
    stage1: Stage1Decision;
    stage2: Stage2Decision | null;
    stage1Payload: Stage1Payload;
    stage2Payload: Stage2Payload | null;
    executed: Array<{ tool: string; result: unknown }>;
    spoke: string[];
}

export function extractMinimalState(bridge: any, agent: string): MinimalBotState {
    const st = bridge?.states?.[agent];
    const p = st && !st.error ? st.gameplay?.position : null;
    const pos: [number, number, number] | null = p ? [Math.round(p.x), Math.round(p.y), Math.round(p.z)] : null;
    const indoors = Boolean(st && !st.error && (st.indoors || st.surroundings?.indoors));
    let active_job: string | null = null;
    if (bridge?.jobs && typeof bridge.jobs.values === 'function') {
        for (const j of bridge.jobs.values()) {
            if (j.status === 'running' && (!agent || j.agent === agent)) {
                active_job = j.name + ':' + j.id;
                break;
            }
        }
    }
    return { pos, indoors, active_job };
}

export function buildStage1Payload(bot: string, state: MinimalBotState, recentChat: readonly ChatTurn[]): Stage1Payload {
    const system = 'You are Stage 1 fast router for Minecraft bot "' + bot + '". Reply ONLY with compact JSON: '
        + '{"say":string|null,"needs_action":boolean,"categories":Array<"move"|"build"|"inventory"|"memory"|"combat"|"world">,"memory_query"?:string,"memory_tiers"?:Array<"permanent"|"month"|"day"|"hour"|"minute"|"ephemeral">}. '
        + 'Keep say short if acknowledging immediately. Request only the categories and memory query actually needed.';
    const user = JSON.stringify({ bot, state, recent_chat: recentChat });
    return { bot, state, recent_chat: [...recentChat], system, user };
}

export function buildStage2Payload(
    bot: string,
    state: MinimalBotState,
    incoming: ChatTurn,
    alreadySaid: string | null,
    memories: SemanticFact[],
    tools: CategorizedToolDef[]
): Stage2Payload {
    const system = 'You are Stage 2 executor for Minecraft bot "' + bot + '". Reply ONLY with compact JSON: '
        + '{"actions":[{"tool":string,"params":object}],"memory_ops"?:Array<MemoryOp>,"silent":boolean,"say":string|null}. '
        + 'Use silent:true if Stage 1 already answered the player so you do not repeat yourself.\nTools:\n'
        + (tools.length ? formatToolListCompact(tools) : '(none)');
    const compactMemories = memories.map(m => ({ id: m.id, category: m.category, key: m.key, tier: m.tier ?? 'permanent', text: m.text }));
    const user = JSON.stringify({
        bot,
        state,
        incoming,
        ...(alreadySaid ? { already_said: alreadySaid } : {}),
        memories: compactMemories,
    });
    return { bot, state, incoming, already_said: alreadySaid, memories, tools, system, user };
}

export class ReactiveBrain {
    readonly bridge: any;
    readonly callLlm: ReactiveLlmCaller;
    readonly dataDir: string | undefined;
    readonly maxRecentChat: number;
    readonly memoryLimit: number;
    readonly now: () => number;
    enabled: boolean;
    llmCalls = 0;
    private readonly memories = new Map<string, MemoryManager>();
    private readonly chatHistory = new Map<string, ChatTurn[]>();
    private readonly _listener: (entry: any) => void;

    constructor(bridge: any, opts: ReactiveBrainOptions) {
        this.bridge = bridge;
        this.callLlm = opts.callLlm;
        this.dataDir = opts.dataDir;
        this.maxRecentChat = Math.max(1, opts.maxRecentChat ?? 6);
        this.memoryLimit = Math.max(1, opts.memoryLimit ?? 6);
        this.now = opts.now ?? (() => Date.now());
        this.enabled = opts.enabled !== false;
        this._listener = (entry: any) => {
            if (!this.enabled) return;
            if (!entry || entry.kind !== 'player_chat') return;
            this.handlePlayerChat(entry).catch(() => {});
        };
        if (Array.isArray(bridge?.chat_listeners)) {
            bridge.chat_listeners.push(this._listener);
        }
    }

    stop(): void {
        this.enabled = false;
        if (Array.isArray(this.bridge?.chat_listeners)) {
            const idx = this.bridge.chat_listeners.indexOf(this._listener);
            if (idx >= 0) this.bridge.chat_listeners.splice(idx, 1);
        }
    }

    memoryFor(agent: string): MemoryManager {
        const k = agent.toLowerCase();
        let mem = this.memories.get(k);
        if (!mem) {
            mem = new MemoryManager({
                bot: agent,
                now: this.now,
                ...(this.dataDir ? { dataDir: this.dataDir } : {}),
            });
            this.memories.set(k, mem);
        }
        return mem;
    }

    private recordChat(agent: string, turn: ChatTurn): ChatTurn[] {
        const k = agent.toLowerCase();
        const arr = this.chatHistory.get(k) ?? [];
        arr.push(turn);
        if (arr.length > this.maxRecentChat) arr.splice(0, arr.length - this.maxRecentChat);
        this.chatHistory.set(k, arr);
        return [...arr];
    }

    private async executeTool(agent: string, tool: string, params: Record<string, unknown>, mem: MemoryManager): Promise<unknown> {
        if (tool === 'enter_building') {
            return this.bridge.enterBuilding(agent, params.x, params.y, params.z, params.timeout_ms ?? 30000, { no_dig: params.no_dig });
        }
        if (tool === 'save_plan') {
            const saved = this.bridge.savePlan(agent, params);
            if (params.execute) {
                const job = this.bridge.startExecutePlanJob(agent, saved.plan.id, { mode: params.mode });
                return { ...saved, job };
            }
            return saved;
        }
        if (tool === 'execute_plan') {
            return this.bridge.startExecutePlanJob(agent, String(params.id), { mode: params.mode, resume: params.resume });
        }
        if (tool === 'list_plans') {
            return this.bridge.listPlans(agent, { include_ops: Boolean(params.include_ops) });
        }
        if (tool === 'break_block') {
            return this.bridge.breakBlock(agent, params.x, params.y, params.z, params.timeout_ms ?? 30000);
        }
        if (tool === 'fill_blocks_safe') {
            return this.bridge.fillBlocksSafe(agent, params, { move_out: params.move_out !== false });
        }
        if (tool === 'remember') {
            return mem.semantic.write(
                params.category as any,
                String(params.key ?? params.fact ?? 'note'),
                String(params.fact ?? ''),
                {
                    ...(params.tier ? { tier: params.tier as MemoryTier } : {}),
                    ...(params.resolved !== undefined ? { resolved: Boolean(params.resolved) } : {}),
                }
            );
        }
        if (tool === 'recall_memory') {
            return mem.recall({
                ...(params.query ? { query: String(params.query) } : {}),
                ...(params.tiers ? { tiers: params.tiers as MemoryTier[] } : {}),
                ...(params.min_tier ? { minTier: params.min_tier as MemoryTier } : {}),
                limit: typeof params.limit === 'number' ? params.limit : this.memoryLimit,
            });
        }
        if (tool === 'forget_memory') {
            return mem.semantic.apply({ op: 'forget', ...(params.key ? { key: String(params.key) } : {}), ...(params.id ? { id: String(params.id) } : {}) });
        }
        return this.bridge.runCommand(agent, tool, params);
    }

    async handlePlayerChat(entry: { agent?: string; from: string; text: string; channel?: string }): Promise<ReactiveTurnResult> {
        const agent = entry.agent ?? this.bridge.defaultAgentName?.() ?? 'default';
        const turn: ChatTurn = { from: entry.from, text: entry.text, channel: entry.channel ?? 'public', at: this.now() };
        const recent = this.recordChat(agent, turn);
        const state = extractMinimalState(this.bridge, agent);
        const spoke: string[] = [];
        const executed: Array<{ tool: string; result: unknown }> = [];

        const stage1Payload = buildStage1Payload(agent, state, recent);
        this.llmCalls++;
        const raw1 = await this.callLlm({ stage: 1, system: stage1Payload.system, user: stage1Payload.user });
        const parsed1 = safeParseLlmJson(stage1DecisionSchema, raw1);
        const stage1: Stage1Decision = parsed1.ok
            ? parsed1.data
            : { say: null, needs_action: false, categories: [] };

        const firstSay = stage1.say ? stage1.say.trim() : '';
        if (firstSay) {
            await this.bridge.runCommand(agent, 'say', { message: firstSay });
            spoke.push(firstSay);
            this.recordChat(agent, { from: agent, text: firstSay, channel: 'bot', at: this.now() });
        }

        if (!stage1.needs_action) {
            return { stage1, stage2: null, stage1Payload, stage2Payload: null, executed, spoke };
        }

        const mem = this.memoryFor(agent);
        const recalled = mem.recall({
            ...(stage1.memory_query ? { query: stage1.memory_query } : {}),
            ...(stage1.memory_tiers && stage1.memory_tiers.length ? { tiers: stage1.memory_tiers } : {}),
            limit: this.memoryLimit,
        });
        const tools = toolsForCategories(stage1.categories);
        const stage2Payload = buildStage2Payload(agent, state, turn, firstSay || null, recalled, tools);

        this.llmCalls++;
        const raw2 = await this.callLlm({ stage: 2, system: stage2Payload.system, user: stage2Payload.user });
        const parsed2 = safeParseLlmJson(stage2DecisionSchema, raw2);
        const stage2: Stage2Decision = parsed2.ok
            ? parsed2.data
            : { actions: [], silent: true, say: null };

        if (stage2.memory_ops) {
            for (const op of stage2.memory_ops as MemoryOperation[]) {
                mem.applyMemoryOperation(op);
            }
        }
        for (const act of stage2.actions) {
            const result = await this.executeTool(agent, act.tool, act.params ?? {}, mem);
            executed.push({ tool: act.tool, result });
        }
        const secondSay = !stage2.silent && stage2.say ? stage2.say.trim() : '';
        if (secondSay && secondSay !== firstSay) {
            await this.bridge.runCommand(agent, 'say', { message: secondSay });
            spoke.push(secondSay);
            this.recordChat(agent, { from: agent, text: secondSay, channel: 'bot', at: this.now() });
        }

        return { stage1, stage2, stage1Payload, stage2Payload, executed, spoke };
    }
}
