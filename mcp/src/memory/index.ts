import type { GameEvent, MemoryTier, SemanticCategory, SemanticFact } from '../types/index.js';
import { WorkingMemory, formatAge } from './working.js';
import type { Clock, WorkingMemoryOptions } from './working.js';
import { EpisodicMemory } from './episodic.js';
import type { EpisodicMemoryOptions } from './episodic.js';
import { SemanticMemory } from './semantic.js';
import type { MemoryOpResult, SemanticMemoryOptions, TierFilterOptions } from './semantic.js';

export * from './working.js';
export * from './episodic.js';
import { HdkgGraph, type HdkgOptions } from './hdkg.js';
import { AgenticCache, type AgenticCacheOptions } from './agentic_cache.js';

export * from './semantic.js';
export * from './hdkg.js';
export * from './agentic_cache.js';

export interface MemoryManagerOptions {
    bot?: string;
    now?: Clock;
    working?: Omit<WorkingMemoryOptions, 'now'>;
    episodic?: Omit<EpisodicMemoryOptions, 'now'>;
    semantic?: Omit<SemanticMemoryOptions, 'now' | 'bot'>;
    hdkg?: Omit<HdkgOptions, 'now' | 'bot'>;
    procedural?: Omit<AgenticCacheOptions, 'now' | 'bot'>;
    dataDir?: string;
}

export interface PromptContextOptions extends TierFilterOptions {
    query?: string;
    maxItems?: number;
    k?: number;
    categories?: readonly SemanticCategory[];
    now?: number;
    maxChars?: number;
}

export interface RecallOptions extends TierFilterOptions {
    query?: string;
    categories?: readonly SemanticCategory[];
    limit?: number;
    now?: number;
}

export interface PromptContext {
    activeTask: string;
    recent: string[];
    ownWords: string[];
    episodes: string[];
    semantic: string[];
    completedDeeds: string[];
    text: string;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export class MemoryManager {
    readonly bot: string | undefined;
    readonly working: WorkingMemory;
    readonly episodic: EpisodicMemory;
    readonly semantic: SemanticMemory;
    readonly hdkg: HdkgGraph;
    readonly procedural: AgenticCache;
    private readonly now: Clock;

    constructor(opts: MemoryManagerOptions = {}) {
        this.bot = opts.bot;
        this.now = opts.now ?? (() => Date.now());
        this.working = new WorkingMemory({ ...(opts.working ?? {}), now: this.now });
        this.episodic = new EpisodicMemory({ ...(opts.episodic ?? {}), now: this.now });
        const sem: SemanticMemoryOptions = { ...(opts.semantic ?? {}), now: this.now };
        if (opts.bot !== undefined) sem.bot = opts.bot;
        if (!sem.filePath && opts.dataDir && opts.bot) sem.filePath = SemanticMemory.defaultPath(opts.bot, opts.dataDir);
        this.semantic = new SemanticMemory(sem);
        const hdkgOpts: HdkgOptions = { ...(opts.hdkg ?? {}), now: this.now };
        if (opts.bot !== undefined) hdkgOpts.bot = opts.bot;
        if (!hdkgOpts.filePath && opts.dataDir && opts.bot) hdkgOpts.filePath = HdkgGraph.defaultPath(opts.bot, opts.dataDir);
        this.hdkg = new HdkgGraph(hdkgOpts);
        const cacheOpts: AgenticCacheOptions = { ...(opts.procedural ?? {}), now: this.now };
        if (opts.bot !== undefined) cacheOpts.bot = opts.bot;
        if (!cacheOpts.filePath && opts.dataDir && opts.bot) cacheOpts.filePath = AgenticCache.defaultPath(opts.bot, opts.dataDir);
        this.procedural = new AgenticCache(cacheOpts);
    }

    coalaSummary() {
        return {
            working: this.working.activeTaskLine(),
            episodic_count: this.episodic.lines(50).length,
            semantic_count: this.semantic.size(),
            hdkg: this.hdkg.summary(),
            procedural_cache: this.procedural.stats(),
        };
    }

    noteChat(from: string, text: string, channel: 'public' | 'whisper' | 'bot' = 'public'): void {
        if (this.bot !== undefined && from === this.bot) { this.working.addOwnUtterance(text); return; }
        this.working.addConversation(from + ' (' + channel + '): ' + text, { actor: from, channel });
    }

    noteOwnUtterance(text: string): void {
        this.working.addOwnUtterance(text);
    }

    noteGameEvent(ev: GameEvent): void {
        const msg = ev.message ?? ev.type;
        if (ev.type === 'chat') { this.noteChat(ev.from ?? '?', msg); this.episodic.record({ kind: 'chat', text: msg, t: ev.t, ...(ev.from ? { actor: ev.from } : {}) }); return; }
        this.working.addEvent(msg, { t: ev.t });
        const kind = ev.type === 'game_hurt' ? 'hurt' : ev.type === 'game_died' ? 'death' : ev.type === 'game_respawn' ? 'respawn'
            : ev.type === 'bot_pickup' ? 'pickup' : 'event';
        this.episodic.record({ kind, text: msg, t: ev.t });
    }

    noteAction(name: string, params: unknown, ok: boolean, detail?: string, ids: { orderId?: string; taskId?: string } = {}): void {
        this.working.addAction(name, params);
        this.episodic.record({ kind: 'action_outcome', text: name + (detail ? ': ' + detail : ''), ok, ...ids });
    }

    applyMemoryOperation(op: unknown): MemoryOpResult {
        return this.semantic.apply(op);
    }

    noteCompletedDeed(key: string, text: string, tier: MemoryTier = 'permanent'): MemoryOpResult {
        return this.semantic.write('completed_deed', key, text, { importance: 'core', tier });
    }

    recall(opts: RecallOptions = {}): SemanticFact[] {
        const now = opts.now ?? this.now();
        const k = Math.max(1, opts.limit ?? 8);
        const filter: TierFilterOptions = {};
        if (opts.tiers && opts.tiers.length) filter.tiers = opts.tiers;
        if (opts.minTier) filter.minTier = opts.minTier;
        if (opts.query && opts.query.trim()) {
            return this.semantic.retrieveTopK(opts.query.trim(), {
                k,
                now,
                ...(opts.categories && opts.categories.length ? { categories: opts.categories } : {}),
                ...filter,
            });
        }
        const cats = opts.categories && opts.categories.length ? new Set(opts.categories) : null;
        return this.semantic.all(now, filter).filter(f => !cats || cats.has(f.category)).slice(-k);
    }

    buildPromptContext(opts: PromptContextOptions = {}): PromptContext {
        const now = opts.now ?? this.now();
        const maxItems = Math.max(0, opts.maxItems ?? 5);
        const k = Math.max(0, opts.k ?? maxItems);
        const tierFilter: TierFilterOptions = {};
        if (opts.tiers && opts.tiers.length) tierFilter.tiers = opts.tiers;
        if (opts.minTier) tierFilter.minTier = opts.minTier;

        const activeTask = this.working.activeTaskLine();
        const recent = this.working.recentLines(now);
        const own = this.working.ownUtterances(now);
        const ownWords = own.map(u => '"' + u.text + '" (' + formatAge(now - u.createdAt) + ')');
        const episodes = this.episodic.lines(maxItems, now);

        const top = this.semantic.retrieveTopK(opts.query ?? '', {
            k: k + this.semantic.byCategory('completed_deed', now, tierFilter).length,
            now,
            ...(opts.categories ? { categories: opts.categories } : {}),
            ...tierFilter,
        });
        const deeds = this.semantic.byCategory('completed_deed', now, tierFilter)
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, Math.max(maxItems, 1) * 2);
        const deedIds = new Set(deeds.map(d => d.id));
        const others = top.filter(f => !deedIds.has(f.id) && f.category !== 'completed_deed').slice(0, k);

        const fmt = (f: SemanticFact) => '[' + f.category + '] ' + clip(f.text, 140) + ' (' + formatAge(now - f.updatedAt) + ')';
        const completedDeeds = deeds.map(fmt);
        const semantic = others.map(fmt);

        const lines: string[] = [activeTask];
        lines.push('Recent:' + (recent.length ? '' : ' nothing recent.'));
        for (const r of recent) lines.push('- ' + r);
        if (ownWords.length) {
            lines.push('What YOU yourself said in chat recently (newest last): ' + ownWords.join(', ') + '. If asked about what you said, use this.');
        }
        if (episodes.length) {
            lines.push('Episode log:');
            for (const e of episodes) lines.push('- ' + e);
        }
        if (completedDeeds.length) {
            lines.push('Past completed facts (already done, do NOT repeat unless asked again): ' + completedDeeds
                .map(d => d.replace(/^\[completed_deed\] /, '')).join(' | '));
        }
        if (semantic.length) {
            lines.push('Relevant memories:');
            for (const s of semantic) lines.push('- ' + s);
        }
        let text = lines.join('\n');
        const budget = opts.maxChars ?? 2400;
        if (text.length > budget) text = text.slice(0, Math.max(0, budget - 1)) + '…';

        return { activeTask, recent, ownWords, episodes, semantic, completedDeeds, text };
    }
}
