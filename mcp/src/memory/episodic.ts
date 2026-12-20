/**
 * Layer 2 — Episodic memory: bounded ring buffer of timestamped episodes. Phase 2.
 * Player orders, action outcomes, hurt/death/respawn, completed deliveries/builds, chat.
 * In RAM only; serves the immediate context, not long-term decisions.
 */
import type { Clock } from './working.js';
import { formatAge } from './working.js';

export type EpisodeKind =
    | 'player_order'
    | 'chat'
    | 'action_outcome'
    | 'hurt'
    | 'death'
    | 'respawn'
    | 'pickup'
    | 'delivery'
    | 'build'
    | 'task_done'
    | 'task_failed'
    | 'event';

export interface Episode {
    layer: 'episodic';
    id: string;
    kind: EpisodeKind;
    text: string;
    t: number;
    tags: string[];
    actor?: string;
    orderId?: string;
    taskId?: string;
    /** For action outcomes: whether the action was verified successful. */
    ok?: boolean;
}

export interface EpisodeInput {
    kind: EpisodeKind;
    text: string;
    t?: number;
    tags?: string[];
    actor?: string;
    orderId?: string;
    taskId?: string;
    ok?: boolean;
}

export interface EpisodeFilter {
    kind?: EpisodeKind | readonly EpisodeKind[];
    tag?: string;
    actor?: string;
    orderId?: string;
    taskId?: string;
    ok?: boolean;
}

export interface EpisodicMemoryOptions {
    now?: Clock;
    /** Ring capacity. Default 60. */
    capacity?: number;
    /** Optional age limit: episodes older than this are dropped on read. Default: no age limit. */
    maxAgeMs?: number;
}

export function matchesFilter(e: Episode, f?: EpisodeFilter | ((e: Episode) => boolean)): boolean {
    if (!f) return true;
    if (typeof f === 'function') return f(e);
    if (f.kind !== undefined) {
        const kinds = Array.isArray(f.kind) ? f.kind : [f.kind];
        if (!kinds.includes(e.kind)) return false;
    }
    if (f.tag !== undefined && !e.tags.includes(f.tag)) return false;
    if (f.actor !== undefined && e.actor !== f.actor) return false;
    if (f.orderId !== undefined && e.orderId !== f.orderId) return false;
    if (f.taskId !== undefined && e.taskId !== f.taskId) return false;
    if (f.ok !== undefined && e.ok !== f.ok) return false;
    return true;
}

export class EpisodicMemory {
    readonly capacity: number;
    private readonly now: Clock;
    private readonly maxAgeMs: number | null;
    private buf: Episode[] = [];
    private seq = 0;
    private dropped = 0;

    constructor(opts: EpisodicMemoryOptions = {}) {
        this.now = opts.now ?? (() => Date.now());
        this.capacity = Math.max(1, Math.floor(opts.capacity ?? 60));
        this.maxAgeMs = opts.maxAgeMs ?? null;
    }

    /** Number of episodes evicted by wraparound since creation. */
    get evicted(): number {
        return this.dropped;
    }

    record(input: EpisodeInput): Episode {
        const e: Episode = {
            layer: 'episodic',
            id: 'ep-' + (++this.seq),
            kind: input.kind,
            text: String(input.text),
            t: input.t ?? this.now(),
            tags: [...(input.tags ?? [])],
        };
        if (input.actor !== undefined) e.actor = input.actor;
        if (input.orderId !== undefined) e.orderId = input.orderId;
        if (input.taskId !== undefined) e.taskId = input.taskId;
        if (input.ok !== undefined) e.ok = input.ok;
        this.buf.push(e);
        while (this.buf.length > this.capacity) { this.buf.shift(); this.dropped++; }
        return { ...e, tags: [...e.tags] };
    }

    private live(now: number): Episode[] {
        if (this.maxAgeMs == null) return this.buf;
        const kept = this.buf.filter(e => now - e.t <= this.maxAgeMs!);
        this.dropped += this.buf.length - kept.length;
        this.buf = kept;
        return this.buf;
    }

    /** Last `limit` episodes (oldest first), optionally filtered. */
    recent(limit = 10, filter?: EpisodeFilter | ((e: Episode) => boolean), now: number = this.now()): Episode[] {
        const list = this.live(now).filter(e => matchesFilter(e, filter));
        const out = limit <= 0 ? [] : list.slice(-limit);
        return out.map(e => ({ ...e, tags: [...e.tags] }));
    }

    /** Episodes at or after tsMs (oldest first). */
    since(tsMs: number, filter?: EpisodeFilter | ((e: Episode) => boolean)): Episode[] {
        return this.live(this.now()).filter(e => e.t >= tsMs && matchesFilter(e, filter)).map(e => ({ ...e, tags: [...e.tags] }));
    }

    /** True if an episode of this kind happened within the last windowMs. */
    hasRecentEvent(kind: EpisodeKind | readonly EpisodeKind[], windowMs: number, now: number = this.now()): boolean {
        return this.live(now).some(e => now - e.t <= windowMs && now - e.t >= 0 && matchesFilter(e, { kind }));
    }

    size(): number {
        return this.live(this.now()).length;
    }

    all(): Episode[] {
        return this.live(this.now()).map(e => ({ ...e, tags: [...e.tags] }));
    }

    clear(): void {
        this.buf = [];
    }

    /** Prompt lines with age labels, oldest first. */
    lines(limit = 6, now: number = this.now()): string[] {
        return this.recent(limit, undefined, now).map(e => {
            const who = e.actor ? e.actor + ': ' : '';
            const res = e.ok === undefined ? '' : e.ok ? ' [ok]' : ' [failed]';
            return e.kind + ': ' + who + e.text + res + ' (' + formatAge(now - e.t) + ')';
        });
    }
}
