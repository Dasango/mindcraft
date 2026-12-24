export type Vec3 = [number, number, number];

export type BotRole = 'builder' | 'gatherer' | 'crafter' | 'scout' | 'general';

export type VoxelStatus = 'pending' | 'claimed' | 'placed' | 'protected';

export interface SpatialZone {
    min: Vec3;
    max: Vec3;
}

export interface SpatialLock {
    id: string;
    bot: string;
    zone: SpatialZone;
    purpose: string;
    acquiredAt: number;
    expiresAt: number;
}

export interface SwarmBotRecord {
    bot: string;
    role: BotRole;
    capabilities: string[];
    status: 'idle' | 'busy' | 'blocked';
    pos: Vec3 | null;
    activeNodeId: string | null;
    actionBuffer: string | null;
    busyTicks: number;
    idleTicks: number;
    busyRate: number;
    updatedAt: number;
}

export interface GlobalGoal {
    id: string;
    description: string;
    setAt: number;
    meta?: Record<string, unknown>;
}

export function normalizeZone(zone: SpatialZone): SpatialZone {
    return {
        min: [
            Math.floor(Math.min(zone.min[0], zone.max[0])),
            Math.floor(Math.min(zone.min[1], zone.max[1])),
            Math.floor(Math.min(zone.min[2], zone.max[2])),
        ],
        max: [
            Math.floor(Math.max(zone.min[0], zone.max[0])),
            Math.floor(Math.max(zone.min[1], zone.max[1])),
            Math.floor(Math.max(zone.min[2], zone.max[2])),
        ],
    };
}

export function zonesOverlap(a: SpatialZone, b: SpatialZone): boolean {
    const na = normalizeZone(a);
    const nb = normalizeZone(b);
    return (
        na.min[0] <= nb.max[0] && na.max[0] >= nb.min[0] &&
        na.min[1] <= nb.max[1] && na.max[1] >= nb.min[1] &&
        na.min[2] <= nb.max[2] && na.max[2] >= nb.min[2]
    );
}

export class Blackboard {
    private readonly now: () => number;
    private goal: GlobalGoal | null = null;
    private readonly locks = new Map<string, SpatialLock>();
    private readonly bots = new Map<string, SwarmBotRecord>();
    private readonly voxels = new Map<string, { status: VoxelStatus; owner?: string; updatedAt: number }>();
    private readonly inventories = new Map<string, Record<string, number>>();
    private lockSeq = 0;

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    setGoal(id: string, description: string, meta?: Record<string, unknown>): GlobalGoal {
        this.goal = { id, description, setAt: this.now(), ...(meta ? { meta } : {}) };
        return this.goal;
    }

    getGoal(): GlobalGoal | null {
        return this.goal;
    }

    registerBot(
        bot: string,
        opts: { role?: BotRole; capabilities?: string[]; pos?: Vec3 | null } = {},
    ): SwarmBotRecord {
        const now = this.now();
        const existing = this.bots.get(bot);
        const rec: SwarmBotRecord = {
            bot,
            role: opts.role ?? existing?.role ?? 'general',
            capabilities: opts.capabilities ?? existing?.capabilities ?? [],
            status: existing?.status ?? 'idle',
            pos: opts.pos !== undefined ? opts.pos : (existing?.pos ?? null),
            activeNodeId: existing?.activeNodeId ?? null,
            actionBuffer: existing?.actionBuffer ?? null,
            busyTicks: existing?.busyTicks ?? 0,
            idleTicks: existing?.idleTicks ?? 0,
            busyRate: existing?.busyRate ?? 0,
            updatedAt: now,
        };
        this.bots.set(bot, rec);
        return rec;
    }

    updateBotTelemetry(
        bot: string,
        patch: { status?: 'idle' | 'busy' | 'blocked'; pos?: Vec3 | null; activeNodeId?: string | null; actionBuffer?: string | null; inventory?: Record<string, number> },
    ): SwarmBotRecord {
        const rec = this.bots.get(bot) ?? this.registerBot(bot);
        if (patch.status !== undefined) rec.status = patch.status;
        if (patch.pos !== undefined) rec.pos = patch.pos;
        if (patch.activeNodeId !== undefined) rec.activeNodeId = patch.activeNodeId;
        if (patch.actionBuffer !== undefined) rec.actionBuffer = patch.actionBuffer;
        if (rec.status === 'busy') rec.busyTicks++;
        else rec.idleTicks++;
        const total = rec.busyTicks + rec.idleTicks;
        rec.busyRate = total > 0 ? Number((rec.busyTicks / total).toFixed(3)) : 0;
        rec.updatedAt = this.now();
        if (patch.inventory) {
            this.inventories.set(bot, { ...patch.inventory });
        }
        return rec;
    }

    getBot(bot: string): SwarmBotRecord | null {
        return this.bots.get(bot) ?? null;
    }

    listBots(): SwarmBotRecord[] {
        return [...this.bots.values()];
    }

    pruneExpiredLocks(): number {
        const now = this.now();
        let removed = 0;
        for (const [id, lock] of this.locks.entries()) {
            if (lock.expiresAt <= now) {
                this.locks.delete(id);
                removed++;
            }
        }
        return removed;
    }

    hasZoneConflict(zone: SpatialZone, ignoreBot?: string): SpatialLock | null {
        this.pruneExpiredLocks();
        const nz = normalizeZone(zone);
        for (const lock of this.locks.values()) {
            if (ignoreBot && lock.bot === ignoreBot) continue;
            if (zonesOverlap(lock.zone, nz)) return lock;
        }
        return null;
    }

    claimZone(
        bot: string,
        zone: SpatialZone,
        purpose = 'work',
        ttlMs = 45000,
    ): { ok: boolean; lock?: SpatialLock; conflict?: SpatialLock } {
        const conflict = this.hasZoneConflict(zone, bot);
        if (conflict) return { ok: false, conflict };
        const now = this.now();
        const id = 'lock_' + (++this.lockSeq);
        const lock: SpatialLock = {
            id,
            bot,
            zone: normalizeZone(zone),
            purpose,
            acquiredAt: now,
            expiresAt: now + Math.max(1000, Math.floor(ttlMs)),
        };
        this.locks.set(id, lock);
        return { ok: true, lock };
    }

    releaseZone(opts: { id?: string; bot?: string }): number {
        let count = 0;
        if (opts.id) {
            if (this.locks.delete(opts.id)) count++;
            return count;
        }
        if (opts.bot) {
            for (const [id, lock] of this.locks.entries()) {
                if (lock.bot === opts.bot) {
                    this.locks.delete(id);
                    count++;
                }
            }
        }
        return count;
    }

    listActiveLocks(): SpatialLock[] {
        this.pruneExpiredLocks();
        return [...this.locks.values()];
    }

    setVoxelStatus(x: number, y: number, z: number, status: VoxelStatus, owner?: string): void {
        const k = Math.floor(x) + ',' + Math.floor(y) + ',' + Math.floor(z);
        this.voxels.set(k, { status, ...(owner ? { owner } : {}), updatedAt: this.now() });
    }

    getVoxelStatus(x: number, y: number, z: number): VoxelStatus | null {
        const k = Math.floor(x) + ',' + Math.floor(y) + ',' + Math.floor(z);
        return this.voxels.get(k)?.status ?? null;
    }

    teamInventory(): Record<string, number> {
        const totals: Record<string, number> = {};
        for (const inv of this.inventories.values()) {
            for (const [item, qty] of Object.entries(inv)) {
                if (typeof qty === 'number' && qty > 0) {
                    totals[item] = (totals[item] ?? 0) + qty;
                }
            }
        }
        return totals;
    }

    summary() {
        this.pruneExpiredLocks();
        const bots = this.listBots();
        const avgBusy = bots.length > 0
            ? Number((bots.reduce((s, b) => s + b.busyRate, 0) / bots.length).toFixed(3))
            : 0;
        return {
            goal: this.goal,
            bot_count: bots.length,
            avg_busy_rate: avgBusy,
            bots,
            active_locks: this.listActiveLocks(),
            tracked_voxels: this.voxels.size,
            team_inventory: this.teamInventory(),
        };
    }
}
