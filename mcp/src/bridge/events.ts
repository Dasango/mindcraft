/** Typed in-process pub/sub for game events, decoupled from any brain. */
import type { GameEvent, GameEventType } from '../types/index.js';

export type BotEventKey = GameEventType | '*';
export type BotEventHandler = (event: GameEvent) => void;
export type BotEventErrorHandler = (error: unknown, event: GameEvent, key: BotEventKey) => void;

export class BotEventBus {
    private readonly listeners = new Map<BotEventKey, Set<BotEventHandler>>();
    private readonly onError: BotEventErrorHandler | null;

    constructor(options: { onError?: BotEventErrorHandler } = {}) {
        this.onError = options.onError ?? null;
    }

    /** Subscribe to one event type, or '*' for every event. Returns an unsubscribe function. */
    on(type: BotEventKey, handler: BotEventHandler): () => void {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set<BotEventHandler>();
            this.listeners.set(type, set);
        }
        set.add(handler);
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            set.delete(handler);
            if (set.size === 0) this.listeners.delete(type);
        };
    }

    /**
     * Deliver an event to listeners of its type, then to '*' listeners.
     * A listener that throws (or rejects) never stops the others or the caller.
     */
    emit(event: GameEvent): void {
        const snapshot: Array<[BotEventKey, BotEventHandler]> = [];
        for (const key of [event.type as BotEventKey, '*' as BotEventKey]) {
            for (const h of this.listeners.get(key) ?? []) snapshot.push([key, h]);
        }
        for (const [key, handler] of snapshot) {
            try {
                const r = handler(event) as unknown;
                if (r && typeof (r as PromiseLike<unknown>).then === 'function') {
                    (r as PromiseLike<unknown>).then(undefined, (e: unknown) => this.report(e, event, key));
                }
            } catch (e) {
                this.report(e, event, key);
            }
        }
    }

    /** Listeners for one key, or all listeners when no key is given. */
    listenerCount(type?: BotEventKey): number {
        if (type !== undefined) return this.listeners.get(type)?.size ?? 0;
        let n = 0;
        for (const set of this.listeners.values()) n += set.size;
        return n;
    }

    removeAll(): void {
        this.listeners.clear();
    }

    private report(error: unknown, event: GameEvent, key: BotEventKey): void {
        if (!this.onError) return;
        try { this.onError(error, event, key); } catch { /* error reporting must never break delivery */ }
    }
}
