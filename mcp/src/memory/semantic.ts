import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FactImportance, MemoryOperation, MemoryTier, SemanticCategory, SemanticFact } from '../types/index.js';
import { MEMORY_TIER_RANK, MEMORY_TIER_TTL_MS, MEMORY_TIERS, SEMANTIC_CATEGORIES } from '../types/index.js';
import { memoryOperationSchema, safeParse, semanticFactSchema } from '../schemas/brain.js';
import type { Clock } from './working.js';

export const SEMANTIC_FILE_VERSION = 1;

export interface SemanticFile {
    version: number;
    bot?: string;
    facts: SemanticFact[];
}

export interface SemanticMemoryOptions {
    now?: Clock;
    filePath?: string;
    bot?: string;
    maxCompletedDeeds?: number;
    maxPerCategory?: number;
    autoSave?: boolean;
}

export type MemoryOpResult =
    | { ok: true; op: MemoryOperation['op']; fact: SemanticFact | null; removed: number; created: boolean; deduped: boolean }
    | { ok: false; op: string | null; error: string };

export interface TierFilterOptions {
    tiers?: readonly MemoryTier[];
    minTier?: MemoryTier;
}

export interface RetrieveOptions extends TierFilterOptions {
    k?: number;
    categories?: readonly SemanticCategory[];
    now?: number;
    minScore?: number;
    recencyHalfLifeMs?: number;
}

export interface ScoredFact {
    fact: SemanticFact;
    score: number;
}

const CATEGORY_WEIGHT: Record<SemanticCategory, number> = {
    completed_deed: 1.2,
    goal: 1.15,
    player: 1.0,
    place: 1.0,
    rule: 0.95,
};

const STOPWORDS = new Set([
    'the', 'a', 'an', 'of', 'to', 'in', 'on', 'at', 'is', 'are', 'and', 'or', 'for', 'it', 'me', 'my', 'you', 'your',
    'el', 'la', 'los', 'las', 'un', 'una', 'de', 'del', 'a', 'al', 'en', 'y', 'o', 'que', 'por', 'para', 'con', 'mi', 'tu', 'es',
]);

export function normalizeText(s: string): string {
    return String(s ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

export function stem(t: string): string {
    if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
    return t;
}

export function tokenize(s: string): string[] {
    const n = normalizeText(s);
    if (!n) return [];
    return n.split(' ').filter(t => t.length > 1 && !STOPWORDS.has(t)).map(stem);
}

export function atomicWriteJson(filePath: string, data: unknown): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = filePath + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    try {
        renameSync(tmp, filePath);
    } catch {
        const bak = filePath + '.bak';
        rmSync(bak, { force: true });
        if (existsSync(filePath)) renameSync(filePath, bak);
        try {
            renameSync(tmp, filePath);
            rmSync(bak, { force: true });
        } catch (e) {
            if (existsSync(bak) && !existsSync(filePath)) renameSync(bak, filePath);
            rmSync(tmp, { force: true });
            throw e;
        }
    }
}

export function inferTierForLegacyFact(fact: SemanticFact): MemoryTier {
    if (fact.tier && (MEMORY_TIERS as readonly string[]).includes(fact.tier)) return fact.tier;
    if (fact.importance === 'core' || fact.expiresAt == null) return 'permanent';
    const span = Math.max(0, fact.expiresAt - fact.createdAt);
    if (span <= MEMORY_TIER_TTL_MS.ephemeral!) return 'ephemeral';
    if (span <= MEMORY_TIER_TTL_MS.minute!) return 'minute';
    if (span <= MEMORY_TIER_TTL_MS.hour!) return 'hour';
    if (span <= MEMORY_TIER_TTL_MS.day!) return 'day';
    return 'month';
}

export function computeExpiresAt(now: number, tier: MemoryTier, ttlMs?: number): number | null {
    if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0) return now + ttlMs;
    const tierTtl = MEMORY_TIER_TTL_MS[tier];
    return tierTtl === null ? null : now + tierTtl;
}

export function matchesTierFilter(fact: SemanticFact, filter?: TierFilterOptions): boolean {
    if (!filter) return true;
    const tier = fact.tier ?? 'permanent';
    if (filter.tiers && filter.tiers.length > 0 && !filter.tiers.includes(tier)) return false;
    if (filter.minTier && MEMORY_TIER_RANK[tier] < MEMORY_TIER_RANK[filter.minTier]) return false;
    return true;
}

export class SemanticMemory {
    private readonly now: Clock;
    private readonly filePath: string | null;
    private readonly bot: string | undefined;
    private readonly maxDeeds: number;
    private readonly maxPerCategory: number;
    private readonly autoSave: boolean;
    private facts: SemanticFact[] = [];
    private seq = 0;
    loadError: string | null = null;

    constructor(opts: SemanticMemoryOptions = {}) {
        this.now = opts.now ?? (() => Date.now());
        this.filePath = opts.filePath ?? null;
        this.bot = opts.bot;
        this.maxDeeds = Math.max(1, opts.maxCompletedDeeds ?? 20);
        this.maxPerCategory = Math.max(1, opts.maxPerCategory ?? 50);
        this.autoSave = opts.autoSave ?? true;
        if (this.filePath) this.load();
    }

    static defaultPath(bot: string, dataDir = 'data'): string {
        const safe = String(bot).replace(/[^A-Za-z0-9_.-]/g, '_');
        return dataDir.replace(/[\\/]+$/, '') + '/bots/' + safe + '.memory.json';
    }

    get path(): string | null {
        return this.filePath;
    }

    load(): void {
        this.facts = [];
        this.loadError = null;
        const file = this.filePath;
        if (!file) return;
        let raw: string;
        try {
            if (!existsSync(file)) {
                const bak = file + '.bak';
                if (!existsSync(bak)) return;
                renameSync(bak, file);
            }
            raw = readFileSync(file, 'utf8');
        } catch (e) {
            this.loadError = 'read failed: ' + ((e as Error)?.message ?? String(e));
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch (e) {
            this.corrupt(file, 'invalid JSON: ' + ((e as Error)?.message ?? String(e)));
            return;
        }
        const list = Array.isArray(parsed) ? parsed
            : parsed && typeof parsed === 'object' && Array.isArray((parsed as { facts?: unknown }).facts)
                ? (parsed as { facts: unknown[] }).facts : null;
        if (!list) { this.corrupt(file, 'unexpected shape'); return; }
        const good: SemanticFact[] = [];
        for (const item of list) {
            const r = semanticFactSchema.safeParse(item);
            if (r.success) {
                const f = r.data as SemanticFact;
                const tier = inferTierForLegacyFact(f);
                f.tier = tier;
                if (tier === 'permanent' && f.expiresAt === undefined) f.expiresAt = null;
                good.push(f);
            }
        }
        this.facts = good;
        for (const f of good) {
            const m = /^sem-(\d+)$/.exec(f.id);
            if (m) this.seq = Math.max(this.seq, Number(m[1]));
        }
        this.dropExpired(this.now(), false);
        this.enforceCaps();
    }

    private corrupt(file: string, why: string): void {
        this.loadError = why;
        this.facts = [];
        try { renameSync(file, file + '.corrupt'); } catch { }
    }

    save(): void {
        if (!this.filePath) return;
        this.dropExpired(this.now(), false);
        const data: SemanticFile = { version: SEMANTIC_FILE_VERSION, facts: this.facts };
        if (this.bot !== undefined) data.bot = this.bot;
        atomicWriteJson(this.filePath, data);
    }

    private changed(): void {
        if (this.autoSave && this.filePath) this.save();
    }

    private newId(): string {
        return 'sem-' + (++this.seq);
    }

    all(now: number = this.now(), filter?: TierFilterOptions): SemanticFact[] {
        this.dropExpired(now);
        return this.facts.filter(f => matchesTierFilter(f, filter)).map(f => ({ ...f }));
    }

    byCategory(category: SemanticCategory, now: number = this.now(), filter?: TierFilterOptions): SemanticFact[] {
        return this.all(now, filter).filter(f => f.category === category);
    }

    get(id: string, now: number = this.now()): SemanticFact | null {
        this.dropExpired(now);
        const f = this.facts.find(x => x.id === id);
        return f ? { ...f } : null;
    }

    size(now: number = this.now()): number {
        this.dropExpired(now);
        return this.facts.length;
    }

    pruneExpired(now: number = this.now()): number {
        return this.dropExpired(now);
    }

    private dropExpired(now: number, persist = true): number {
        const before = this.facts.length;
        this.facts = this.facts.filter(f => {
            const tier = f.tier ?? 'permanent';
            if (tier === 'permanent' && f.expiresAt == null) return true;
            if (f.expiresAt == null) return true;
            return now <= f.expiresAt;
        });
        const removed = before - this.facts.length;
        if (removed > 0 && persist) this.changed();
        return removed;
    }

    private enforceCaps(): void {
        const byAge = (a: SemanticFact, b: SemanticFact) => a.updatedAt - b.updatedAt;
        for (const cat of SEMANTIC_CATEGORIES) {
            const cap = cat === 'completed_deed' ? this.maxDeeds : this.maxPerCategory;
            const inCat = this.facts.filter(f => f.category === cat);
            if (inCat.length <= cap) continue;
            const order = [...inCat].sort((a, b) => {
                const ra = MEMORY_TIER_RANK[a.tier ?? 'permanent'];
                const rb = MEMORY_TIER_RANK[b.tier ?? 'permanent'];
                if (ra !== rb) return ra - rb;
                if (a.importance !== b.importance) return a.importance === 'minor' ? -1 : 1;
                return byAge(a, b);
            });
            const drop = new Set(order.slice(0, inCat.length - cap).map(f => f.id));
            this.facts = this.facts.filter(f => !drop.has(f.id));
        }
    }

    private findDuplicate(category: SemanticCategory, key: string, text: string, id?: string): SemanticFact | undefined {
        if (id) {
            const byId = this.facts.find(f => f.id === id);
            if (byId) return byId;
        }
        const nk = normalizeText(key);
        const nt = normalizeText(text);
        return this.facts.find(f => f.category === category
            && (normalizeText(f.key) === nk || (nt !== '' && normalizeText(f.text) === nt)));
    }

    apply(op: unknown): MemoryOpResult {
        const parsed = safeParse(memoryOperationSchema, op);
        if (!parsed.ok) {
            const rawOp = op && typeof op === 'object' && typeof (op as { op?: unknown }).op === 'string' ? (op as { op: string }).op : null;
            return { ok: false, op: rawOp, error: parsed.error };
        }
        const o = parsed.data as MemoryOperation;
        const now = this.now();
        this.dropExpired(now);
        if (o.op === 'write') {
            const dup = this.findDuplicate(o.category, o.key, o.text, o.id);
            if (o.resolved) {
                if (!dup) return { ok: true, op: 'write', fact: null, removed: 0, created: false, deduped: false };
                this.facts = this.facts.filter(f => f.id !== dup.id);
                this.changed();
                return { ok: true, op: 'write', fact: null, removed: 1, created: false, deduped: true };
            }
            if (dup) {
                if (o.id) {
                    dup.category = o.category;
                    dup.key = o.key;
                }
                dup.text = o.text;
                if (o.importance) dup.importance = o.importance;
                if (o.tier !== undefined || o.ttl_ms !== undefined) {
                    const nextTier = o.tier ?? dup.tier ?? 'permanent';
                    dup.tier = nextTier;
                    dup.expiresAt = computeExpiresAt(now, nextTier, o.ttl_ms);
                }
                if (o.tags) dup.tags = [...o.tags];
                dup.updatedAt = now;
                this.enforceCaps();
                this.changed();
                return { ok: true, op: 'write', fact: { ...dup }, removed: 0, created: false, deduped: true };
            }
            const importance: FactImportance = o.importance ?? (o.category === 'completed_deed' || o.tier === 'permanent' ? 'core' : 'minor');
            const tier: MemoryTier = o.tier ?? 'permanent';
            const expiresAt = computeExpiresAt(now, tier, o.ttl_ms);
            const id = o.id ?? this.newId();
            const m = /^sem-(\d+)$/.exec(id);
            if (m) this.seq = Math.max(this.seq, Number(m[1]));
            const fact: SemanticFact = {
                layer: 'semantic',
                id,
                category: o.category,
                key: o.key,
                text: o.text,
                importance,
                tier,
                createdAt: now,
                updatedAt: now,
                expiresAt,
            };
            if (o.tags) fact.tags = [...o.tags];
            this.facts.push(fact);
            this.enforceCaps();
            this.changed();
            return { ok: true, op: 'write', fact: { ...fact }, removed: 0, created: true, deduped: false };
        }
        if (o.op === 'update') {
            const target = this.locate(o.id, o.category, o.key);
            if (!target) return { ok: false, op: 'update', error: 'no fact matches ' + JSON.stringify({ id: o.id, category: o.category, key: o.key }) };
            if (o.resolved) {
                this.facts = this.facts.filter(f => f.id !== target.id);
                this.changed();
                return { ok: true, op: 'update', fact: null, removed: 1, created: false, deduped: false };
            }
            target.text = o.text;
            if (o.importance) target.importance = o.importance;
            if (o.tier !== undefined || o.ttl_ms !== undefined) {
                const nextTier = o.tier ?? target.tier ?? 'permanent';
                target.tier = nextTier;
                target.expiresAt = computeExpiresAt(now, nextTier, o.ttl_ms);
            }
            if (o.tags) target.tags = [...o.tags];
            target.updatedAt = now;
            this.changed();
            return { ok: true, op: 'update', fact: { ...target }, removed: 0, created: false, deduped: false };
        }
        const before = this.facts.length;
        if (o.id) this.facts = this.facts.filter(f => f.id !== o.id);
        else if (o.key) {
            const nk = normalizeText(o.key);
            this.facts = this.facts.filter(f => !(normalizeText(f.key) === nk && (!o.category || f.category === o.category)));
        } else if (o.category) this.facts = this.facts.filter(f => f.category !== o.category);
        const removed = before - this.facts.length;
        if (removed) this.changed();
        return { ok: true, op: 'forget', fact: null, removed, created: false, deduped: false };
    }

    private locate(id?: string, category?: SemanticCategory, key?: string): SemanticFact | undefined {
        if (id) {
            const f = this.facts.find(x => x.id === id);
            if (f) return f;
        }
        if (key) {
            const nk = normalizeText(key);
            return this.facts.find(f => normalizeText(f.key) === nk && (!category || f.category === category));
        }
        return undefined;
    }

    write(
        category: SemanticCategory,
        key: string,
        text: string,
        extra: { id?: string; importance?: FactImportance; tier?: MemoryTier; ttl_ms?: number; resolved?: boolean; tags?: string[] } = {}
    ): MemoryOpResult {
        return this.apply({ op: 'write', category, key, text, ...extra });
    }

    retrieveTopKScored(query: string, opts: RetrieveOptions = {}): ScoredFact[] {
        const now = opts.now ?? this.now();
        this.dropExpired(now);
        const k = Math.max(0, opts.k ?? 5);
        const half = opts.recencyHalfLifeMs ?? 24 * 60 * 60 * 1000;
        const q = new Set(tokenize(query));
        const cats = opts.categories && opts.categories.length ? new Set(opts.categories) : null;
        const scored: ScoredFact[] = [];
        for (const f of this.facts) {
            if (cats && !cats.has(f.category)) continue;
            if (!matchesTierFilter(f, opts)) continue;
            let lex = 0;
            if (q.size) {
                const keyT = new Set(tokenize(f.key));
                const textT = new Set(tokenize(f.text + ' ' + (f.tags ?? []).join(' ')));
                let hit = 0;
                for (const t of q) {
                    if (keyT.has(t)) hit += 1.5;
                    else if (textT.has(t)) hit += 1;
                }
                lex = hit / q.size;
                if (lex <= 0) continue;
            } else {
                lex = 0.5;
            }
            const age = Math.max(0, now - f.updatedAt);
            const recency = Math.pow(0.5, age / half);
            const importance = f.importance === 'core' ? 1.15 : 1;
            const score = lex * CATEGORY_WEIGHT[f.category] * importance + 0.1 * recency;
            if (score < (opts.minScore ?? 0)) continue;
            scored.push({ fact: { ...f }, score });
        }
        scored.sort((a, b) => b.score - a.score || b.fact.updatedAt - a.fact.updatedAt || a.fact.id.localeCompare(b.fact.id));
        return scored.slice(0, k);
    }

    retrieveTopK(query: string, opts: RetrieveOptions = {}): SemanticFact[] {
        return this.retrieveTopKScored(query, opts).map(s => s.fact);
    }

    clear(): void {
        this.facts = [];
        this.changed();
    }
}
