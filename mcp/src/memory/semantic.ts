/**
 * Layer 3 — Durable semantic memory, per bot (JSON file). Phase 2.
 * Categories: player | place | completed_deed | rule | goal.
 * Explicit operations write / update / forget (validated with the Phase 1 Zod schema),
 * dedupe by category+key or by normalized text, cap on completed_deed, and a light
 * deterministic top-K retrieval (token overlap + category weight + recency + importance).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { FactImportance, MemoryOperation, SemanticCategory, SemanticFact } from '../types/index.js';
import { SEMANTIC_CATEGORIES } from '../types/index.js';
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
    /** JSON file path. Omit for an in-memory store (no persistence). */
    filePath?: string;
    bot?: string;
    /** Max completed_deed facts kept (oldest dropped). Default 20. */
    maxCompletedDeeds?: number;
    /** Max facts per other category. Default 50. */
    maxPerCategory?: number;
    /** Write to disk after every change. Default true (when filePath is set). */
    autoSave?: boolean;
}

export type MemoryOpResult =
    | { ok: true; op: MemoryOperation['op']; fact: SemanticFact | null; removed: number; created: boolean; deduped: boolean }
    | { ok: false; op: string | null; error: string };

export interface RetrieveOptions {
    k?: number;
    categories?: readonly SemanticCategory[];
    now?: number;
    /** Minimum score to be returned. Default 0 (only facts with some overlap, unless query is empty). */
    minScore?: number;
    /** Half-life of the recency boost in ms. Default 1 day. */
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

/** Lowercase, strip accents and punctuation, collapse spaces. */
export function normalizeText(s: string): string {
    return String(s ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

/** Light stemmer: drop a trailing plural -s/-es so "diamantes" matches "diamante". */
export function stem(t: string): string {
    if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
    return t;
}

export function tokenize(s: string): string[] {
    const n = normalizeText(s);
    if (!n) return [];
    return n.split(' ').filter(t => t.length > 1 && !STOPWORDS.has(t)).map(stem);
}

/** Atomic write: write a temp file in the same folder, then rename over the target. */
export function atomicWriteJson(filePath: string, data: unknown): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = filePath + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    try {
        renameSync(tmp, filePath);
    } catch {
        // Windows cannot always rename over an existing file: move the old one aside first.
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

export class SemanticMemory {
    private readonly now: Clock;
    private readonly filePath: string | null;
    private readonly bot: string | undefined;
    private readonly maxDeeds: number;
    private readonly maxPerCategory: number;
    private readonly autoSave: boolean;
    private facts: SemanticFact[] = [];
    private seq = 0;
    /** Set when the file on disk was unreadable/corrupt at load time. */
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

    /** Default per-bot path used by the plan: mcp/data/bots/<name>.memory.json (relative to mcp/). */
    static defaultPath(bot: string, dataDir = 'data'): string {
        const safe = String(bot).replace(/[^A-Za-z0-9_.-]/g, '_');
        return dataDir.replace(/[\\/]+$/, '') + '/bots/' + safe + '.memory.json';
    }

    get path(): string | null {
        return this.filePath;
    }

    /** Load from disk. Missing file => empty. Corrupt file => empty, moved aside as .corrupt, never throws. */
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
            if (r.success) good.push(r.data as SemanticFact);
        }
        this.facts = good;
        for (const f of good) {
            const m = /^sem-(\d+)$/.exec(f.id);
            if (m) this.seq = Math.max(this.seq, Number(m[1]));
        }
        this.enforceCaps();
    }

    private corrupt(file: string, why: string): void {
        this.loadError = why;
        this.facts = [];
        try { renameSync(file, file + '.corrupt'); } catch { /* leave it; next save overwrites atomically */ }
    }

    save(): void {
        if (!this.filePath) return;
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

    all(now: number = this.now()): SemanticFact[] {
        this.dropExpired(now);
        return this.facts.map(f => ({ ...f }));
    }

    byCategory(category: SemanticCategory, now: number = this.now()): SemanticFact[] {
        return this.all(now).filter(f => f.category === category);
    }

    get(id: string): SemanticFact | null {
        const f = this.facts.find(x => x.id === id);
        return f ? { ...f } : null;
    }

    size(): number {
        return this.facts.length;
    }

    private dropExpired(now: number): void {
        const before = this.facts.length;
        // core facts never expire on their own.
        this.facts = this.facts.filter(f => f.importance === 'core' || f.expiresAt == null || now <= f.expiresAt);
        if (this.facts.length !== before) this.changed();
    }

    private enforceCaps(): void {
        const byAge = (a: SemanticFact, b: SemanticFact) => a.updatedAt - b.updatedAt;
        for (const cat of SEMANTIC_CATEGORIES) {
            const cap = cat === 'completed_deed' ? this.maxDeeds : this.maxPerCategory;
            const inCat = this.facts.filter(f => f.category === cat);
            if (inCat.length <= cap) continue;
            // Drop the oldest minor facts first, then oldest core facts.
            const order = [...inCat].sort((a, b) => (a.importance === b.importance ? byAge(a, b) : a.importance === 'minor' ? -1 : 1));
            const drop = new Set(order.slice(0, inCat.length - cap).map(f => f.id));
            this.facts = this.facts.filter(f => !drop.has(f.id));
        }
    }

    private findDuplicate(category: SemanticCategory, key: string, text: string): SemanticFact | undefined {
        const nk = normalizeText(key);
        const nt = normalizeText(text);
        return this.facts.find(f => f.category === category
            && (normalizeText(f.key) === nk || (nt !== '' && normalizeText(f.text) === nt)));
    }

    /**
     * Apply a memory operation (object or raw JSON from the model). Invalid ops are rejected, never thrown.
     *  - write: same category + key (or same normalized text) => updates in place (dedupe).
     *  - update: target by id, or by key (+ optional category). Not found => error.
     *  - forget: by id, or by key (+ optional category), or a whole category.
     */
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
            const dup = this.findDuplicate(o.category, o.key, o.text);
            if (dup) {
                dup.text = o.text;
                if (o.importance) dup.importance = o.importance;
                if (o.tags) dup.tags = [...o.tags];
                dup.updatedAt = now;
                this.enforceCaps();
                this.changed();
                return { ok: true, op: 'write', fact: { ...dup }, removed: 0, created: false, deduped: true };
            }
            const fact: SemanticFact = {
                layer: 'semantic', id: this.newId(), category: o.category, key: o.key, text: o.text,
                importance: o.importance ?? (o.category === 'completed_deed' ? 'core' : 'minor'),
                createdAt: now, updatedAt: now,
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
            target.text = o.text;
            if (o.importance) target.importance = o.importance;
            if (o.tags) target.tags = [...o.tags];
            target.updatedAt = now;
            this.changed();
            return { ok: true, op: 'update', fact: { ...target }, removed: 0, created: false, deduped: false };
        }
        // forget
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

    write(category: SemanticCategory, key: string, text: string, extra: { importance?: FactImportance; tags?: string[] } = {}): MemoryOpResult {
        return this.apply({ op: 'write', category, key, text, ...extra });
    }

    /**
     * Top-K relevant facts for a query. Score = lexical overlap (query tokens found in key/text/tags,
     * key matches weigh more) x category weight x importance boost + small recency boost.
     * With an empty query, returns the most important/recent facts. Deterministic (stable ties by updatedAt desc, then id).
     */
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
            const recency = Math.pow(0.5, age / half); // 1 fresh -> 0 old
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
