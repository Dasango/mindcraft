import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './semantic.js';

export type CacheEntryKind = 'dsl_blueprint' | 'goap_plan' | 'procedural_sequence';

export interface CachedProcedure {
    key: string;
    kind: CacheEntryKind;
    signature: string;
    payload: unknown;
    successCount: number;
    createdAt: number;
    lastUsedAt: number;
}

interface CacheFile {
    version: number;
    bot?: string;
    entries: CachedProcedure[];
}

export interface AgenticCacheOptions {
    bot?: string;
    filePath?: string;
    maxEntries?: number;
    now?: () => number;
}

function canonicalize(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
    const keys = Object.keys(value as Record<string, unknown>).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize((value as Record<string, unknown>)[k])).join(',') + '}';
}

export function cacheSignature(kind: CacheEntryKind, keyObj: unknown): string {
    return kind + ':' + canonicalize(keyObj);
}

export class AgenticCache {
    readonly bot: string | undefined;
    readonly filePath: string | undefined;
    private readonly maxEntries: number;
    private readonly now: () => number;
    private readonly entries = new Map<string, CachedProcedure>();
    private hits = 0;
    private misses = 0;

    constructor(opts: AgenticCacheOptions = {}) {
        this.bot = opts.bot;
        this.filePath = opts.filePath;
        this.maxEntries = Math.max(16, opts.maxEntries ?? 256);
        this.now = opts.now ?? (() => Date.now());
        this.load();
    }

    static defaultPath(bot: string, dataDir: string): string {
        const safe = bot.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase() || 'default';
        return path.join(dataDir, 'memory', safe + '.cache.json');
    }

    load(): void {
        if (!this.filePath || !existsSync(this.filePath)) return;
        try {
            const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as CacheFile;
            if (Array.isArray(parsed?.entries)) {
                for (const e of parsed.entries) {
                    if (e?.signature) this.entries.set(e.signature, e);
                }
            }
        } catch { }
    }

    save(): void {
        if (!this.filePath) return;
        try {
            const payload: CacheFile = {
                version: 1,
                ...(this.bot ? { bot: this.bot } : {}),
                entries: [...this.entries.values()],
            };
            atomicWriteJson(this.filePath, payload);
        } catch { }
    }

    get<T = unknown>(kind: CacheEntryKind, keyObj: unknown): T | null {
        const sig = cacheSignature(kind, keyObj);
        const found = this.entries.get(sig);
        if (!found) {
            this.misses++;
            return null;
        }
        this.hits++;
        found.lastUsedAt = this.now();
        return found.payload as T;
    }

    put(kind: CacheEntryKind, keyObj: unknown, payload: unknown): CachedProcedure {
        const sig = cacheSignature(kind, keyObj);
        const now = this.now();
        const existing = this.entries.get(sig);
        const rec: CachedProcedure = existing
            ? { ...existing, payload, successCount: existing.successCount + 1, lastUsedAt: now }
            : { key: canonicalize(keyObj), kind, signature: sig, payload, successCount: 1, createdAt: now, lastUsedAt: now };
        this.entries.set(sig, rec);
        if (this.entries.size > this.maxEntries) {
            const oldest = [...this.entries.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
            if (oldest) this.entries.delete(oldest.signature);
        }
        this.save();
        return rec;
    }

    invalidate(kind: CacheEntryKind, keyObj: unknown): boolean {
        const sig = cacheSignature(kind, keyObj);
        const ok = this.entries.delete(sig);
        if (ok) this.save();
        return ok;
    }

    stats() {
        const total = this.hits + this.misses;
        return {
            entries: this.entries.size,
            hits: this.hits,
            misses: this.misses,
            hit_rate: total > 0 ? Number((this.hits / total).toFixed(3)) : 0,
        };
    }

    clear(): void {
        this.entries.clear();
        this.hits = 0;
        this.misses = 0;
        this.save();
    }
}
