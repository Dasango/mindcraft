import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const URGENT_LIFECYCLE_EVENTS = new Set([
    'bot_disconnected',
    'bot_restarted',
    'bot_died',
    'action_finished',
    'stalled_idle',
]);

export interface LifecycleEventRecord {
    seq: number;
    type: string;
    agent: string;
    detail: any;
    at: string;
}

export interface DrainedLifecycleEvent {
    type: string;
    agent: string;
    detail: any;
    at: string;
}

export function normalizeLifecycleEventType(type: any): string | null {
    if (
        type === 'bot_disconnected' ||
        type === 'bot_restarted' ||
        type === 'hurt' ||
        type === 'flee' ||
        type === 'bot_died' ||
        type === 'respawn' ||
        type === 'action_finished' ||
        type === 'stalled_idle'
    ) {
        return type;
    }
    if (type === 'bot_damaged' || type === 'game_hurt') return 'hurt';
    if (type === 'game_died') return 'bot_died';
    if (type === 'game_respawn') return 'respawn';
    if (type === 'knockback_reaction') return 'flee';
    return null;
}

export class LifecycleEventBuffer {
    private readonly events = new Map<string, LifecycleEventRecord[]>();
    private readonly cursor = new Map<string, number>();
    private seq = 0;
    private readonly maxPerAgent: number;

    constructor(maxPerAgent = 30) {
        this.maxPerAgent = maxPerAgent;
    }

    record(type: any, agentKey: string, detail: any, at: string): string | null {
        const normalized = normalizeLifecycleEventType(type);
        if (!normalized) return null;
        const list = this.events.get(agentKey) ?? [];
        const c = this.cursor.get(agentKey) ?? 0;
        const last = list.length > 0 ? list[list.length - 1] : null;
        const atMs = Date.parse(at);
        const lastMs = last ? Date.parse(last.at) : NaN;
        if (
            last &&
            last.seq > c &&
            last.type === normalized &&
            Number.isFinite(atMs) &&
            Number.isFinite(lastMs) &&
            atMs - lastMs >= 0 &&
            atMs - lastMs < 2500
        ) {
            last.detail = detail ?? last.detail;
            last.at = at;
            return normalized;
        }
        list.push({ seq: ++this.seq, type: normalized, agent: agentKey, detail: detail ?? null, at });
        if (list.length > this.maxPerAgent) {
            list.splice(0, list.length - this.maxPerAgent);
        }
        this.events.set(agentKey, list);
        return normalized;
    }

    hasPendingUrgent(agent?: string | null): boolean {
        if (agent) {
            const list = this.events.get(agent) ?? [];
            const c = this.cursor.get(agent) ?? 0;
            return list.some(ev => ev.seq > c && URGENT_LIFECYCLE_EVENTS.has(ev.type));
        }
        for (const [key, list] of this.events.entries()) {
            const c = this.cursor.get(key) ?? 0;
            if (list.some(ev => ev.seq > c && URGENT_LIFECYCLE_EVENTS.has(ev.type))) return true;
        }
        return false;
    }

    drain(agent?: string | null): DrainedLifecycleEvent[] {
        if (agent) {
            const out: DrainedLifecycleEvent[] = [];
            const list = this.events.get(agent) ?? [];
            const c = this.cursor.get(agent) ?? 0;
            let maxSeq = c;
            for (const ev of list) {
                if (ev.seq > c) {
                    out.push({ type: ev.type, agent: ev.agent, detail: ev.detail, at: ev.at });
                    if (ev.seq > maxSeq) maxSeq = ev.seq;
                }
            }
            if (maxSeq > c) this.cursor.set(agent, maxSeq);
            return out;
        }
        const all: LifecycleEventRecord[] = [];
        for (const [key, list] of this.events.entries()) {
            const c = this.cursor.get(key) ?? 0;
            let maxSeq = c;
            for (const ev of list) {
                if (ev.seq > c) {
                    all.push(ev);
                    if (ev.seq > maxSeq) maxSeq = ev.seq;
                }
            }
            if (maxSeq > c) this.cursor.set(key, maxSeq);
        }
        all.sort((a, b) => a.seq - b.seq);
        return all.map(({ type, agent: ag, detail, at }) => ({ type, agent: ag, detail, at }));
    }

    peekSince(sinceSeq = 0, agent?: string | null): { events: LifecycleEventRecord[]; latest_seq: number } {
        const floor = Number.isFinite(sinceSeq) && sinceSeq > 0 ? sinceSeq : 0;
        const out: LifecycleEventRecord[] = [];
        if (agent) {
            const list = this.events.get(agent) ?? [];
            for (const ev of list) {
                if (ev.seq > floor) out.push({ ...ev });
            }
        } else {
            for (const list of this.events.values()) {
                for (const ev of list) {
                    if (ev.seq > floor) out.push({ ...ev });
                }
            }
            out.sort((a, b) => a.seq - b.seq);
        }
        return { events: out, latest_seq: this.seq };
    }
}

export function buildUrgentChatPayload(input: {
    events: DrainedLifecycleEvent[];
    agentState: any;
    nearestPlace: any;
    unread: number;
}): any {
    const { events, agentState, nearestPlace, unread } = input;
    const compactEvents = events.map((ev) => {
        const d = ev.detail ?? {};
        const item: any = { type: ev.type, at: ev.at };
        if (d.by !== undefined) item.by = d.by;
        if (d.from !== undefined) item.threat_pos = d.from;
        if (d.health !== undefined) item.health = d.health;
        else if (d.to_health !== undefined) item.health = d.to_health;
        if (d.reason !== undefined) item.reason = d.reason;
        if (d.cause !== undefined) item.cause = d.cause;
        if (d.previous_action !== undefined) item.previous_action = d.previous_action;
        if (d.action !== undefined) item.action = d.action;
        if (d.active_goal !== undefined) item.active_goal = d.active_goal;
        if (d.stalled_ms !== undefined) item.stalled_ms = d.stalled_ms;
        if (d.recovery_attempted !== undefined) item.recovery_attempted = d.recovery_attempted;
        if (d.possible_sources !== undefined) item.possible_sources = d.possible_sources;
        return item;
    });
    const isCombat = events.some((ev) => ev.type === 'hurt' || ev.type === 'bot_died');
    const isWatchdog = events.some((ev) => ev.type === 'action_finished' || ev.type === 'stalled_idle');
    const pos = agentState?.gameplay?.position ?? null;
    const health = agentState?.gameplay?.health ?? null;
    const urgent: any = {
        woken_by_event: true,
        timed_out: false,
        scenario: isCombat ? 'combat' : isWatchdog ? 'watchdog' : 'lifecycle',
        events: compactEvents,
    };
    if (pos) urgent.pos = pos;
    if (health !== null && health !== undefined) urgent.health = health;
    if (nearestPlace) urgent.nearest_place = nearestPlace;
    if (unread > 0) urgent.unread = unread;
    return urgent;
}

export function buildIdleHint(plans: any[], state: any): any {
    const hint: any = {};
    const pending = plans.find((p: any) => p.status !== 'completed' && (p.progress?.completed ?? 0) < (p.progress?.total ?? 0));
    if (pending) {
        hint.unfinished_plan = {
            id: pending.id,
            name: pending.name,
            completed: pending.progress?.completed ?? 0,
            total: pending.progress?.total ?? 0,
        };
    }
    const hp = state?.gameplay?.health;
    const food = state?.gameplay?.food;
    if ((typeof hp === 'number' && hp < 12) || (typeof food === 'number' && food < 14)) {
        hint.needs_recovery = { health: hp ?? null, food: food ?? null };
    }
    const tod = state?.world?.timeOfDay;
    if ((tod === 'night' || (typeof tod === 'number' && tod >= 13000 && tod <= 23000)) && !state?.surroundings?.indoors) {
        hint.night_outdoors = true;
    }
    if (!Object.keys(hint).length) {
        hint.free_to_propose_activity = true;
    }
    return hint;
}

export function readSemanticFacts(dataDir: string, agent?: string | null): any[] {
    if (!agent) return [];
    const file = path.join(dataDir, 'bots', agent + '.memory.json');
    if (!existsSync(file)) return [];
    try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        return Array.isArray(raw?.facts) ? raw.facts : Array.isArray(raw) ? raw : [];
    } catch {
        return [];
    }
}
