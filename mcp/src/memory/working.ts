/**
 * Layer 1 — Working memory (RAM only, strict TTL). Phase 2.
 *
 * Generalizes the T44 short-term memory of brain.js:
 *  - tiered TTLs: ephemeral actions 75 s, game events 2 min, other actions 3 min, chat 4 min;
 *  - the bot's own last 3 chat utterances are kept apart, so movement/action noise never buries them;
 *  - reflex dodges / idle strolls ("body noise") are listed apart from the conversation (MM-9);
 *  - a player line the bot already answered is tagged "[you answered this; it is NOT a new request now]" (MM-9);
 *  - the active task/goal summary lives here and is never persisted as pending.
 * The clock is injectable (now?: () => number) for deterministic tests.
 */
import type { WorkingEntry } from '../types/index.js';

export type Clock = () => number;

export interface WorkingTtl {
    chat_ms: number;
    event_ms: number;
    ephemeral_ms: number;
    action_ms: number;
}

/** Same values as MEMORY_TTL in brain.js (T44). */
export const DEFAULT_WORKING_TTL: Readonly<WorkingTtl> = Object.freeze({
    chat_ms: 4 * 60 * 1000,
    event_ms: 2 * 60 * 1000,
    ephemeral_ms: 75 * 1000,
    action_ms: 3 * 60 * 1000,
});

/** Momentary actions, same set as EPHEMERAL_ACTIONS in brain.js (T44). */
export const EPHEMERAL_ACTION_NAMES: readonly string[] = [
    'dance', 'goTo', 'wander', 'lookAt', 'look', 'stop', 'moveAway', 'follow', 'glance', 'goToSurface', 'setMode',
];
const EPHEMERAL_RE = new RegExp('^(' + EPHEMERAL_ACTION_NAMES.join('|') + ')$', 'i');

export function isEphemeralAction(name: string): boolean {
    return EPHEMERAL_RE.test(String(name ?? '').trim());
}

/** Which TTL tier an entry belongs to. */
export type TtlTier = 'chat' | 'event' | 'ephemeral' | 'action';

export type WorkingKind = WorkingEntry['kind'];

export interface WorkingRecord extends WorkingEntry {
    tier: TtlTier;
    /** Who said it (player or bot name), for conversation lines. */
    actor?: string;
    /** 'public' | 'whisper' | 'bot' for player/bot chat lines. */
    channel?: string;
    /** Action name for action entries. */
    action?: string;
    /** Body noise (reflex dodge / idle stroll): listed apart from the conversation. */
    noise?: boolean;
    /** Set on player chat lines that the bot answered afterwards (MM-9). */
    answered?: boolean;
}

/** Age label, T44 style: "0s ago".."89s ago", then "2m ago". */
export function formatAge(ms: number): string {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 90 ? s + 's ago' : Math.round(s / 60) + 'm ago';
}

/** Like formatAge, but under 5 s reads "just now". */
export function formatAgeFriendly(ms: number): string {
    if (Math.max(0, ms) < 5000) return 'just now';
    return formatAge(ms);
}

export interface WorkingMemoryOptions {
    now?: Clock;
    ttl?: Partial<WorkingTtl>;
    /** Hard cap on stored entries (oldest dropped first). Default 60. */
    maxEntries?: number;
    /** How many conversation lines the prompt shows (brain.js keeps the last 10). Default 10. */
    recentLines?: number;
    /** How many own utterances are tracked apart. Default 3. */
    ownUtterances?: number;
}

export interface AddOptions {
    actor?: string;
    channel?: string;
    /** Override the TTL tier. */
    tier?: TtlTier;
    noise?: boolean;
    /** Explicit creation time (defaults to the clock). */
    t?: number;
}

export interface ActiveTask {
    summary: string;
    order?: string;
    taskId?: string;
    interrupted?: boolean;
    remaining?: string[];
    since: number;
}

const PLAYER_CHAT = /^(.+?) \((public|whisper|bot)\): /;

export class WorkingMemory {
    readonly ttl: WorkingTtl;
    private readonly now: Clock;
    private readonly maxEntries: number;
    private readonly recentLimit: number;
    private readonly ownLimit: number;
    private entries: WorkingRecord[] = [];
    private own: WorkingRecord[] = [];
    private active: ActiveTask | null = null;
    private seq = 0;

    constructor(opts: WorkingMemoryOptions = {}) {
        this.now = opts.now ?? (() => Date.now());
        this.ttl = { ...DEFAULT_WORKING_TTL, ...(opts.ttl ?? {}) };
        this.maxEntries = Math.max(1, opts.maxEntries ?? 60);
        this.recentLimit = Math.max(0, opts.recentLines ?? 10);
        this.ownLimit = Math.max(1, opts.ownUtterances ?? 3);
    }

    clock(): number {
        return this.now();
    }

    private id(prefix: string): string {
        return prefix + '-' + (++this.seq);
    }

    ttlFor(tier: TtlTier): number {
        switch (tier) {
            case 'ephemeral': return this.ttl.ephemeral_ms;
            case 'event': return this.ttl.event_ms;
            case 'action': return this.ttl.action_ms;
            case 'chat':
            default: return this.ttl.chat_ms;
        }
    }

    private push(rec: WorkingRecord): WorkingRecord {
        this.entries.push(rec);
        if (this.entries.length > this.maxEntries) this.entries.splice(0, this.entries.length - this.maxEntries);
        return rec;
    }

    private make(kind: WorkingKind, tier: TtlTier, text: string, t: number): WorkingRecord {
        return { layer: 'working', id: this.id(kind), kind, text, createdAt: t, expiresAt: t + this.ttlFor(tier), tier };
    }

    /** A chat line (player, other bot, or the bot's own words). Same line format as brain.js history. */
    addConversation(text: string, opts: AddOptions = {}): WorkingRecord {
        const t = opts.t ?? this.now();
        const rec = this.make('conversation', opts.tier ?? 'chat', String(text), t);
        if (opts.actor !== undefined) rec.actor = opts.actor;
        if (opts.channel !== undefined) rec.channel = opts.channel;
        return this.push(rec);
    }

    /** A game event (hurt, died, picked up...). Stored as "EVENT: ..." like brain.js. */
    addEvent(text: string, opts: AddOptions = {}): WorkingRecord {
        const t = opts.t ?? this.now();
        const s = String(text);
        return this.push(this.make('conversation', opts.tier ?? 'event', s.startsWith('EVENT: ') ? s : 'EVENT: ' + s, t));
    }

    /**
     * A finished action, stored as "did <name> <params>" like brain.js, with the tiered TTL:
     * ephemeral actions fade after 75 s, others after 3 min. Pass { noise: true } for reflex
     * dodges / idle strolls so they are listed apart.
     */
    addAction(name: string, params?: unknown, opts: AddOptions = {}): WorkingRecord {
        const t = opts.t ?? this.now();
        const tier = opts.tier ?? (isEphemeralAction(name) ? 'ephemeral' : 'action');
        const text = 'did ' + name + (params === undefined ? '' : ' ' + JSON.stringify(params));
        const rec = this.make('ephemeral_action', tier, text, t);
        rec.action = name;
        const autoNoise = /^goTo$/.test(name) && /^\{"target":\{"block_loc"/.test(params === undefined ? '' : JSON.stringify(params))
            || /^(wander|moveAway)$/.test(name);
        if (opts.noise ?? autoNoise) rec.noise = true;
        return this.push(rec);
    }

    /** Raw history line in brain.js format; the tier is inferred exactly like brain.js _recentLines. */
    addLine(line: string, opts: AddOptions = {}): WorkingRecord {
        const s = String(line);
        if (s.startsWith('me (said): ')) return this.addOwnUtterance(s.slice(11), opts);
        if (/^did /.test(s)) {
            const rest = s.slice(4);
            const sp = rest.indexOf(' ');
            const name = sp < 0 ? rest : rest.slice(0, sp);
            let params: unknown = undefined;
            if (sp >= 0) { try { params = JSON.parse(rest.slice(sp + 1)); } catch { params = rest.slice(sp + 1); } }
            return this.addAction(name, params, opts);
        }
        if (/^EVENT: /.test(s)) return this.addEvent(s, opts);
        if (/^me: finished /.test(s)) return this.addConversation(s, { ...opts, tier: opts.tier ?? 'action' });
        const m = PLAYER_CHAT.exec(s);
        return this.addConversation(s, m ? { ...opts, actor: opts.actor ?? m[1], channel: opts.channel ?? m[2] } : opts);
    }

    /**
     * The bot said something in chat. Kept in the conversation AND in the separate
     * own-utterance list (last N), which action/movement lines never displace.
     */
    addOwnUtterance(text: string, opts: AddOptions = {}): WorkingRecord {
        const t = opts.t ?? this.now();
        const said = String(text);
        const conv = this.make('conversation', 'chat', 'me (said): ' + said, t);
        this.push(conv);
        const own = this.make('own_utterance', 'chat', said, t);
        this.own.push(own);
        if (this.own.length > this.ownLimit) this.own.splice(0, this.own.length - this.ownLimit);
        this.markAnswered(t);
        return own;
    }

    /** (MM-9) the latest player line before this reply, with no other player line in between, is marked answered. */
    private markAnswered(replyT: number): void {
        for (let i = this.entries.length - 1; i >= 0; i--) {
            const e = this.entries[i];
            if (!e || e === undefined) continue;
            if (e.createdAt > replyT || e.text.startsWith('me (said): ')) continue;
            if (PLAYER_CHAT.test(e.text)) { e.answered = true; return; }
        }
    }

    /** Forget an action right away, e.g. when an ephemeral action finished (plan: "dropped when they finish"). */
    clearAction(id: string): boolean {
        const before = this.entries.length;
        this.entries = this.entries.filter(e => e.id !== id);
        return this.entries.length !== before;
    }

    /** Drop every ephemeral action entry (e.g. when the bot stops / a task ends). */
    clearEphemeralActions(): number {
        const before = this.entries.length;
        this.entries = this.entries.filter(e => !(e.kind === 'ephemeral_action' && e.tier === 'ephemeral'));
        return before - this.entries.length;
    }

    setActiveTask(task: string | Omit<ActiveTask, 'since'> | null, t?: number): void {
        if (task == null) { this.active = null; return; }
        const since = t ?? this.now();
        this.active = typeof task === 'string' ? { summary: task, since } : { ...task, since };
    }

    getActiveTask(): ActiveTask | null {
        return this.active ? { ...this.active } : null;
    }

    private alive(e: WorkingRecord, now: number): boolean {
        return e.expiresAt == null || now <= e.expiresAt;
    }

    /** Remove expired entries (called automatically on every read/write). Returns how many were dropped. */
    prune(now: number = this.now()): number {
        const before = this.entries.length + this.own.length;
        this.entries = this.entries.filter(e => this.alive(e, now));
        this.own = this.own.filter(e => this.alive(e, now));
        return before - (this.entries.length + this.own.length);
    }

    /** Live entries (copies), oldest first. */
    list(now: number = this.now()): WorkingRecord[] {
        this.prune(now);
        return this.entries.map(e => ({ ...e }));
    }

    /** The bot's own last utterances still within the chat TTL (newest last). */
    ownUtterances(now: number = this.now()): WorkingRecord[] {
        this.prune(now);
        return this.own.map(e => ({ ...e }));
    }

    size(now: number = this.now()): number {
        this.prune(now);
        return this.entries.length;
    }

    /**
     * Prompt lines like brain.js _recentLines: fresh lines with their age, answered player
     * lines tagged, last `recentLines`, then body noise apart.
     */
    recentLines(now: number = this.now()): string[] {
        this.prune(now);
        const out: string[] = [];
        const noise: string[] = [];
        for (const h of this.entries) {
            if (h.kind === 'own_utterance') continue;
            const age = formatAge(now - h.createdAt);
            if (h.noise) { noise.push(h.text + ' (' + age + ')'); continue; }
            const tag = h.answered && PLAYER_CHAT.test(h.text) ? ' [you answered this; it is NOT a new request now]' : '';
            out.push(h.text + ' (' + age + ')' + tag);
        }
        const keep = this.recentLimit === 0 ? [] : out.slice(-this.recentLimit);
        if (noise.length) keep.push('(movement on your own: ' + noise.slice(-2).join('; ') + ')');
        return keep;
    }

    /** Same text as brain.js _ownWordsLine ('' when nothing fresh). */
    ownWordsLine(now: number = this.now()): string {
        const said = this.ownUtterances(now);
        if (!said.length) return '';
        return 'What YOU yourself said in chat recently (newest last): '
            + said.map(h => '"' + h.text + '" (' + formatAge(now - h.createdAt) + ')').join(', ')
            + '. If asked about what you said, use this.';
    }

    /** Same text as the brain.js active-goal line. */
    activeTaskLine(): string {
        const a = this.active;
        if (!a) return 'Active goal: none.';
        return 'Active goal: ' + a.summary
            + (a.order ? ' (order: "' + a.order.slice(0, 100) + '")' : '')
            + (a.remaining?.length ? ' | remaining: ' + a.remaining.join(', ') : '')
            + (a.interrupted ? ' (interrupted)' : '');
    }
}
