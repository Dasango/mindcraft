/**
 * T34 + T25/T24 — helpers wired into the live brain (mcp/brain.js).
 *
 *  - T34: optional "memory_ops" in the reflex/planner JSON (validated with the Phase 1 Zod
 *    memoryOperationSchema, keys filled in when the model omits them), pinned core + top-K
 *    semantic lines for a compact prompt, legacy notableFacts migration and stable deed keys.
 *  - T25/T24: optional "plan_intent" (replace | append | pause | resume | cancel | continue)
 *    and zero-token side-goal detection (valuable blocks noticed while busy).
 * Pure functions only: no I/O, no model calls.
 */
import { memoryOperationSchema, safeParse } from '../schemas/brain.js';
import type { SemanticCategory } from '../types/index.js';
import { SEMANTIC_CATEGORIES } from '../types/index.js';

/* ---------------- T34 memory ops ---------------- */

export const MEMORY_OPS_MAX = 4;

export interface NormalizedMemoryOp {
    op: 'write' | 'update' | 'forget';
    category?: SemanticCategory;
    key?: string;
    id?: string;
    text?: string;
    importance?: 'core' | 'minor';
    tags?: string[];
}

const CATS = new Set<string>(SEMANTIC_CATEGORIES as readonly string[]);

function slug(s: string): string {
    return String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
}

/** A write without a key gets a stable key derived from its text, so re-writing the same thing replaces it. */
export function defaultMemoryKey(category: string, text: string): string {
    return category + ':' + (slug(text).slice(0, 40) || 'fact');
}

/**
 * Validate the model's "memory_ops" (array or single object). Invalid entries are dropped, never thrown.
 * Accepts a few loose spellings ("remember"/"save" -> write, "delete"/"remove" -> forget).
 */
export function normalizeMemoryOps(raw: unknown): { ops: NormalizedMemoryOp[]; rejected: string[] } {
    const ops: NormalizedMemoryOp[] = [];
    const rejected: string[] = [];
    if (raw == null) return { ops, rejected };
    const list = Array.isArray(raw) ? raw : [raw];
    for (const item of list.slice(0, MEMORY_OPS_MAX)) {
        if (!item || typeof item !== 'object') { rejected.push('not an object'); continue; }
        const o: Record<string, unknown> = { ...(item as Record<string, unknown>) };
        const opName = String(o['op'] ?? o['operation'] ?? 'write').toLowerCase();
        o['op'] = /^(remember|save|store|add|set)$/.test(opName) ? 'write'
            : /^(delete|remove|erase)$/.test(opName) ? 'forget'
            : /^(change|replace)$/.test(opName) ? 'update' : opName;
        if (typeof o['category'] === 'string') {
            const c = o['category'].toLowerCase().trim();
            o['category'] = CATS.has(c) ? c
                : /^(fact|deed|done|completed)$/.test(c) ? 'completed_deed'
                : /^(location|lugar|home|base)$/.test(c) ? 'place'
                : /^(preference|instruction|regla)$/.test(c) ? 'rule'
                : /^(player_pref|players)$/.test(c) ? 'player'
                : /^(task|objective|meta)$/.test(c) ? 'goal' : c;
        }
        if (o['op'] === 'write' && !o['category']) o['category'] = 'player';
        if (typeof o['text'] === 'string') o['text'] = o['text'].trim().slice(0, 200);
        if (o['op'] === 'write' && (typeof o['key'] !== 'string' || !o['key'].trim())) {
            o['key'] = defaultMemoryKey(String(o['category'] ?? 'player'), String(o['text'] ?? ''));
        }
        if (o['op'] === 'forget' && !o['key'] && !o['id'] && typeof o['text'] === 'string' && o['text']) {
            // "forget X": forget by the text-derived key when no key was given
            if (typeof o['category'] === 'string') o['key'] = defaultMemoryKey(o['category'], o['text']);
        }
        for (const k of ['key', 'id']) if (o[k] === null || o[k] === '') delete o[k];
        if (o['importance'] !== 'core' && o['importance'] !== 'minor') delete o['importance'];
        const parsed = safeParse(memoryOperationSchema, o);
        if (!parsed.ok) { rejected.push(parsed.error); continue; }
        ops.push(parsed.data as NormalizedMemoryOp);
    }
    return { ops, rejected };
}

/** Legacy notableFacts ({t, text}) -> semantic writes (completed_deed), deduped by normalized text. */
export function legacyFactsToOps(facts: ReadonlyArray<{ t?: number; text?: string }> | null | undefined): Array<NormalizedMemoryOp & { t?: number }> {
    const out: Array<NormalizedMemoryOp & { t?: number }> = [];
    const seen = new Set<string>();
    for (const f of facts ?? []) {
        const text = String(f?.text ?? '').trim();
        if (!text) continue;
        const key = 'deed:' + (slug(text) || 'fact');
        if (seen.has(key)) { // keep the latest duplicate only
            const i = out.findIndex(o => o.key === key);
            if (i >= 0) out.splice(i, 1);
        }
        seen.add(key);
        const op: NormalizedMemoryOp & { t?: number } = { op: 'write', category: 'completed_deed', key, text: text.slice(0, 200), importance: 'core' };
        if (typeof f?.t === 'number') op.t = f.t;
        out.push(op);
    }
    return out;
}

/** Stable replace-in-place key for an automatic completed deed. */
export function deedKey(text: string): string {
    const t = String(text ?? '');
    let m = /^gave (.+) to (\S+)$/i.exec(t);
    if (m) return 'deed:gave:' + slug(m[2] ?? '');
    m = /^killed (\S+)$/i.exec(t);
    if (m) return 'deed:killed:' + slug(m[1] ?? '');
    m = /^died: (.*)$/i.exec(t);
    if (m) return 'deed:died';
    m = /^built: (.*)$/i.exec(t);
    if (m) return 'deed:built:house';
    return 'deed:' + (slug(t) || 'fact');
}

const PLACE_WORDS = /\b(casa|home|house|base|refugio|almacen|almacén|storage|mina|mine|granja|farm|aldea|village)\b/i;

/** Category hints for retrieval: "dónde está la casa" boosts places, etc. */
export function categoryHints(query: string): SemanticCategory[] | undefined {
    const q = String(query ?? '');
    if (/\b(d[oó]nde|where|ubicaci[oó]n|location|coordenadas)\b/i.test(q) || PLACE_WORDS.test(q)) return undefined; // all, lexical match decides
    return undefined;
}

export function mentionsPlace(text: string): boolean {
    return PLACE_WORDS.test(String(text ?? ''));
}

export interface PinnedFact { category: string; key: string; text: string; importance?: string; updatedAt?: number }

/**
 * Compact T34 memory block for the prompt:
 *  - pinned core: player facts + rules marked core, and the active goal (max 3 lines total);
 *  - top K (=3) retrieved facts relevant to the query, excluding pinned/completed deeds.
 */
export function compactMemoryLines(
    facts: readonly PinnedFact[],
    retrieved: readonly PinnedFact[],
    opts: { maxPinned?: number; k?: number } = {},
): { pinned: string[]; relevant: string[] } {
    const maxPinned = opts.maxPinned ?? 3;
    const k = opts.k ?? 3;
    const clip = (s: string, n = 120) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
    const pinnedFacts = facts
        .filter(f => (f.category === 'player' || f.category === 'rule') && f.importance === 'core')
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, maxPinned);
    const pinnedIds = new Set(pinnedFacts.map(f => f.category + '|' + f.key));
    const pinned = pinnedFacts.map(f => '[' + f.category + '] ' + clip(f.text));
    const relevant = retrieved
        .filter(f => f.category !== 'completed_deed' && !pinnedIds.has(f.category + '|' + f.key))
        .slice(0, k)
        .map(f => '[' + f.category + '] ' + clip(f.text));
    return { pinned, relevant };
}

/* ---------------- T25/T24 plan intents ---------------- */

export const PLAN_INTENTS = ['replace', 'append', 'pause', 'resume', 'cancel', 'continue'] as const;
export type PlanIntent = typeof PLAN_INTENTS[number];

/** Normalize the model's plan_intent (null when missing/unknown -> legacy behaviour). */
export function normalizePlanIntent(raw: unknown): PlanIntent | null {
    if (typeof raw !== 'string') return null;
    const s = raw.toLowerCase().trim().replace(/[\s-]+/g, '_');
    if ((PLAN_INTENTS as readonly string[]).includes(s)) return s as PlanIntent;
    if (/^(add|queue|after|then)$/.test(s)) return 'append';
    if (/^(stop|abort)$/.test(s)) return 'cancel';
    if (/^(wait|hold)$/.test(s)) return 'pause';
    if (/^(keep|keep_going|proceed)$/.test(s)) return 'continue';
    if (/^(new|restart|switch)$/.test(s)) return 'replace';
    return null;
}

/* ---------------- side goals (zero-token) ---------------- */

export const VALUABLE_BLOCK_RE = /(^|[^a-z])(diamond_ore|deepslate_diamond_ore|ancient_debris|emerald_ore|deepslate_emerald_ore)(?![a-z])/i;

/** Valuable block names found in the perception's notable blocks / nearby text. */
export function noticedValuables(notable: readonly unknown[] | null | undefined): string[] {
    const out: string[] = [];
    for (const n of notable ?? []) {
        const s = typeof n === 'string' ? n : String((n as { name?: unknown })?.name ?? '');
        const m = VALUABLE_BLOCK_RE.exec(s);
        const name = m?.[2]?.toLowerCase();
        if (name && !out.includes(name)) out.push(name);
    }
    return out;
}

/* ---------------- T46 smart inventory-first ---------------- */

const POINTING_RE = /\b(este|esta|ese|esa|aquel|aquella|esto|eso)\b|\bque (puse|puso|acabo de poner|te (puse|muestro|ensen[o]))\b|\b(this|that) block\b|\bi (just )?placed\b|\benfrente\b|\baqui delante\b/i;
const GATHER_RE = /\b(tra[ei]\w*|tr[aá]eme|dame|consigue\w*|consegu[ií]|recolect\w*|recog\w*|junt\w*|busca\w*|necesit\w*|hazme|crafte\w*|bring|get|collect|fetch|gather|need)\b/i;

function plain(s: string): string {
    return String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** True when the player points at a specific block ("pica este bloque", "el bloque que puse"). */
export function isPointingAtBlock(text: string): boolean {
    return POINTING_RE.test(plain(text));
}

/**
 * T46 smart inventory-first: skip gathering only when the order asks to get/collect/bring items and the
 * inventory already has enough. Never skip when the player points at a specific block to break.
 */
export function inventoryFirstApplies(orderText: string): { applies: boolean; reason: string } {
    const t = plain(orderText);
    if (!t.trim()) return { applies: true, reason: 'no order text' };
    if (POINTING_RE.test(t)) return { applies: false, reason: 'player points at a specific block' };
    if (!GATHER_RE.test(t) && /\b(pica|picar|pique|rompe|romper|mina|minar|talar|tala|break|mine|dig|cava)\b/.test(t)) {
        return { applies: false, reason: 'player asked to break/mine, not to obtain items' };
    }
    return { applies: true, reason: 'gather/bring order' };
}
