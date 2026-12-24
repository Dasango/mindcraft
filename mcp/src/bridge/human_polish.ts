export interface Vec3Point {
    x: number;
    y: number;
    z: number;
}

export interface GazeCandidate {
    kind: 'speaker' | 'work_target' | 'teammate' | 'player';
    name?: string;
    position: Vec3Point;
    distance: number;
    priority: number;
}

export interface GazeStateInput {
    position?: Vec3Point | null;
    workTarget?: Vec3Point | null;
    nearbyPlayers?: Array<{ name?: string; position?: Vec3Point; distance?: number }>;
    teammates?: Array<{ name?: string; position?: Vec3Point; distance?: number }>;
}

export interface IdleMicroShift {
    yawOffset: number;
    pitchOffset: number;
    pauseMs: number;
}

function dist3(a: Vec3Point, b: Vec3Point): number {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

export function humanCadenceDelayMs(seed = 0, minMs = 80, maxMs = 220): number {
    const lo = Math.max(0, Math.floor(minMs));
    const hi = Math.max(lo, Math.floor(maxMs));
    const span = hi - lo + 1;
    const hash = Math.abs(Math.imul(Math.floor(seed) ^ 0x9e3779b9, 0x85ebca6b)) % span;
    return lo + hash;
}

export class HumanPolishController {
    private readonly now: () => number;
    private readonly speakers = new Map<string, { name: string; position: Vec3Point; at: number }>();
    private readonly lastGaze = new Map<string, number>();

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    noteSpeaker(agent: string, speakerName: string, position: Vec3Point): void {
        this.speakers.set(agent, {
            name: speakerName,
            position: { x: position.x, y: position.y, z: position.z },
            at: this.now(),
        });
    }

    selectGazeTarget(
        agent: string,
        input: GazeStateInput,
        opts: { maxDistance?: number; speakerTtlMs?: number; minGazeGapMs?: number } = {},
    ): GazeCandidate | null {
        const now = this.now();
        const minGap = opts.minGazeGapMs ?? 2500;
        const prev = this.lastGaze.get(agent) ?? 0;
        if (now - prev < minGap) return null;

        const maxDist = opts.maxDistance ?? 14;
        const speakerTtl = opts.speakerTtlMs ?? 12000;
        const pos = input.position;
        if (!pos) return null;

        const candidates: GazeCandidate[] = [];
        const sp = this.speakers.get(agent);
        if (sp && now - sp.at <= speakerTtl) {
            const d = dist3(pos, sp.position);
            if (d <= maxDist) {
                candidates.push({ kind: 'speaker', name: sp.name, position: sp.position, distance: d, priority: 100 - d });
            }
        }

        if (input.workTarget) {
            const d = dist3(pos, input.workTarget);
            if (d <= maxDist) {
                candidates.push({ kind: 'work_target', position: input.workTarget, distance: d, priority: 75 - d });
            }
        }

        for (const p of input.nearbyPlayers ?? []) {
            if (!p.position) continue;
            const d = typeof p.distance === 'number' ? p.distance : dist3(pos, p.position);
            if (d <= maxDist) {
                candidates.push({ kind: 'player', name: p.name, position: p.position, distance: d, priority: 60 - d });
            }
        }

        for (const tm of input.teammates ?? []) {
            if (!tm.position) continue;
            const d = typeof tm.distance === 'number' ? tm.distance : dist3(pos, tm.position);
            if (d <= maxDist) {
                candidates.push({ kind: 'teammate', name: tm.name, position: tm.position, distance: d, priority: 40 - d });
            }
        }

        if (candidates.length === 0) return null;
        candidates.sort((a, b) => b.priority - a.priority);
        this.lastGaze.set(agent, now);
        return candidates[0] ?? null;
    }

    computeIdleMicroShift(seed: number): IdleMicroShift {
        const s = Math.floor(seed);
        const yawNorm = ((Math.abs(Math.imul(s + 17, 2654435761)) % 1000) / 1000) * 2 - 1;
        const pitchNorm = ((Math.abs(Math.imul(s + 53, 2246822519)) % 1000) / 1000) * 2 - 1;
        return {
            yawOffset: Number((yawNorm * 0.35).toFixed(3)),
            pitchOffset: Number((pitchNorm * 0.14).toFixed(3)),
            pauseMs: humanCadenceDelayMs(s, 90, 210),
        };
    }

    clear(agent?: string): void {
        if (agent) {
            this.speakers.delete(agent);
            this.lastGaze.delete(agent);
        } else {
            this.speakers.clear();
            this.lastGaze.clear();
        }
    }
}

export interface ChatCadenceOptions {
    minIntervalMs?: number;
    duplicateWindowMs?: number;
    now?: () => number;
}

export interface ChatCadenceCheck {
    allow: boolean;
    reason?: 'duplicate' | 'rate_limited';
    waitMs?: number;
}

function normalizeStructuralText(text: string): string {
    return String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export class ChatCadenceGuard {
    private readonly minIntervalMs: number;
    private readonly duplicateWindowMs: number;
    private readonly now: () => number;
    private readonly lastByAgent = new Map<string, { norm: string; at: number }>();

    constructor(opts: ChatCadenceOptions = {}) {
        this.minIntervalMs = Math.max(0, opts.minIntervalMs ?? 1500);
        this.duplicateWindowMs = Math.max(0, opts.duplicateWindowMs ?? 12000);
        this.now = opts.now ?? (() => Date.now());
    }

    check(agent: string, message: string): ChatCadenceCheck {
        const now = this.now();
        const key = String(agent ?? 'default').toLowerCase();
        const norm = normalizeStructuralText(message);
        const prev = this.lastByAgent.get(key);
        if (prev) {
            const elapsed = now - prev.at;
            if (norm && norm === prev.norm && elapsed < this.duplicateWindowMs) {
                return { allow: false, reason: 'duplicate', waitMs: this.duplicateWindowMs - elapsed };
            }
            if (elapsed < this.minIntervalMs) {
                return { allow: false, reason: 'rate_limited', waitMs: this.minIntervalMs - elapsed };
            }
        }
        this.lastByAgent.set(key, { norm, at: now });
        return { allow: true };
    }

    reset(agent?: string): void {
        if (agent) this.lastByAgent.delete(String(agent).toLowerCase());
        else this.lastByAgent.clear();
    }
}
