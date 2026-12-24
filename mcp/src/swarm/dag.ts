import type { Blackboard, BotRole, SpatialZone } from './blackboard.js';

export type DagNodeStatus = 'pending' | 'ready' | 'running' | 'done' | 'failed' | 'blocked';

export interface DagNodeInput {
    id: string;
    label: string;
    role?: BotRole;
    capabilities?: string[];
    depends_on?: string[];
    zone?: SpatialZone;
    payload?: Record<string, unknown>;
    maxRetries?: number;
}

export interface DagNode {
    id: string;
    label: string;
    role: BotRole;
    capabilities: string[];
    depends_on: string[];
    zone?: SpatialZone;
    payload?: Record<string, unknown>;
    status: DagNodeStatus;
    assignedTo: string | null;
    startedAt: number | null;
    finishedAt: number | null;
    retries: number;
    maxRetries: number;
    error: string | null;
}

export interface DagLoadResult {
    ok: boolean;
    node_count: number;
    ready_count: number;
    error?: string;
}

export interface DagClaimResult {
    ok: boolean;
    node?: DagNode;
    reason?: string;
}

export class SwarmDagScheduler {
    private readonly now: () => number;
    private readonly nodes = new Map<string, DagNode>();

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    loadNodes(inputs: DagNodeInput[], replace = true): DagLoadResult {
        if (replace) this.nodes.clear();
        const incoming = new Map<string, DagNodeInput>();
        for (const inp of inputs) {
            if (!inp.id) return { ok: false, node_count: this.nodes.size, ready_count: 0, error: 'Every DAG node requires an id.' };
            incoming.set(inp.id, inp);
        }

        const visiting = new Set<string>();
        const visited = new Set<string>();
        const hasCycle = (id: string): boolean => {
            if (visiting.has(id)) return true;
            if (visited.has(id)) return false;
            visiting.add(id);
            const deps = incoming.get(id)?.depends_on ?? this.nodes.get(id)?.depends_on ?? [];
            for (const dep of deps) {
                if (!incoming.has(dep) && !this.nodes.has(dep)) continue;
                if (hasCycle(dep)) return true;
            }
            visiting.delete(id);
            visited.add(id);
            return false;
        };

        for (const id of incoming.keys()) {
            if (hasCycle(id)) {
                return { ok: false, node_count: this.nodes.size, ready_count: 0, error: 'Cycle detected in DAG at node ' + id };
            }
        }

        for (const inp of inputs) {
            this.nodes.set(inp.id, {
                id: inp.id,
                label: inp.label,
                role: inp.role ?? 'general',
                capabilities: inp.capabilities ?? [],
                depends_on: [...new Set(inp.depends_on ?? [])],
                ...(inp.zone ? { zone: inp.zone } : {}),
                ...(inp.payload ? { payload: inp.payload } : {}),
                status: 'pending',
                assignedTo: null,
                startedAt: null,
                finishedAt: null,
                retries: 0,
                maxRetries: Math.max(0, Math.floor(inp.maxRetries ?? 1)),
                error: null,
            });
        }

        this.recomputeStates();
        return {
            ok: true,
            node_count: this.nodes.size,
            ready_count: this.listByStatus('ready').length,
        };
    }

    recomputeStates(): void {
        for (const node of this.nodes.values()) {
            if (node.status === 'done' || node.status === 'running' || node.status === 'failed') continue;
            let anyFailedOrBlocked = false;
            let allDone = true;
            for (const depId of node.depends_on) {
                const dep = this.nodes.get(depId);
                if (!dep) continue;
                if (dep.status === 'failed' || dep.status === 'blocked') {
                    anyFailedOrBlocked = true;
                    allDone = false;
                    break;
                }
                if (dep.status !== 'done') {
                    allDone = false;
                }
            }
            if (anyFailedOrBlocked) node.status = 'blocked';
            else if (allDone) node.status = 'ready';
            else node.status = 'pending';
        }
    }

    listNodes(): DagNode[] {
        return [...this.nodes.values()];
    }

    listByStatus(status: DagNodeStatus): DagNode[] {
        return [...this.nodes.values()].filter((n) => n.status === status);
    }

    claimNext(bot: string, blackboard: Blackboard, lockTtlMs = 45000): DagClaimResult {
        this.recomputeStates();
        const botRec = blackboard.getBot(bot) ?? blackboard.registerBot(bot);
        const ready = this.listByStatus('ready');
        if (ready.length === 0) {
            blackboard.updateBotTelemetry(bot, { status: 'idle', activeNodeId: null });
            return { ok: false, reason: 'no_ready_nodes' };
        }

        const capSet = new Set(botRec.capabilities);
        const candidates = ready.filter((n) => {
            const roleOk = n.role === 'general' || botRec.role === 'general' || n.role === botRec.role;
            const capOk = n.capabilities.every((c) => capSet.has(c));
            return roleOk && capOk;
        });

        const pool = candidates.length > 0 ? candidates : ready.filter((n) => n.role === 'general');
        for (const node of pool) {
            if (node.zone) {
                const claim = blackboard.claimZone(bot, node.zone, 'dag:' + node.id, lockTtlMs);
                if (!claim.ok) continue;
            }
            node.status = 'running';
            node.assignedTo = bot;
            node.startedAt = this.now();
            node.error = null;
            blackboard.updateBotTelemetry(bot, { status: 'busy', activeNodeId: node.id });
            return { ok: true, node };
        }

        blackboard.updateBotTelemetry(bot, { status: 'idle', activeNodeId: null });
        return { ok: false, reason: 'all_ready_zones_locked' };
    }

    completeNode(nodeId: string, blackboard?: Blackboard): { ok: boolean; unlocked: string[]; error?: string } {
        const node = this.nodes.get(nodeId);
        if (!node) return { ok: false, unlocked: [], error: 'Unknown node ' + nodeId };
        const beforeReady = new Set(this.listByStatus('ready').map((n) => n.id));
        node.status = 'done';
        node.finishedAt = this.now();
        if (blackboard && node.assignedTo) {
            blackboard.releaseZone({ bot: node.assignedTo });
            blackboard.updateBotTelemetry(node.assignedTo, { status: 'idle', activeNodeId: null });
        }
        this.recomputeStates();
        const unlocked = this.listByStatus('ready').map((n) => n.id).filter((id) => !beforeReady.has(id));
        return { ok: true, unlocked };
    }

    failNode(nodeId: string, error: string, blackboard?: Blackboard): { ok: boolean; requeued: boolean; error?: string } {
        const node = this.nodes.get(nodeId);
        if (!node) return { ok: false, requeued: false, error: 'Unknown node ' + nodeId };
        if (blackboard && node.assignedTo) {
            blackboard.releaseZone({ bot: node.assignedTo });
            blackboard.updateBotTelemetry(node.assignedTo, { status: 'idle', activeNodeId: null });
        }
        node.error = error;
        node.assignedTo = null;
        if (node.retries < node.maxRetries) {
            node.retries++;
            node.status = 'ready';
            node.startedAt = null;
            return { ok: true, requeued: true };
        }
        node.status = 'failed';
        node.finishedAt = this.now();
        this.recomputeStates();
        return { ok: true, requeued: false };
    }

    detectStalls(stallMs = 90000): { stalled: DagNode[]; blocked: DagNode[] } {
        const now = this.now();
        const stalled = this.listByStatus('running').filter((n) => n.startedAt !== null && (now - n.startedAt) >= stallMs);
        const blocked = this.listByStatus('blocked');
        return { stalled, blocked };
    }

    summary(stallMs = 90000) {
        this.recomputeStates();
        const counts: Record<DagNodeStatus, number> = {
            pending: 0,
            ready: 0,
            running: 0,
            done: 0,
            failed: 0,
            blocked: 0,
        };
        for (const n of this.nodes.values()) counts[n.status]++;
        const { stalled, blocked } = this.detectStalls(stallMs);
        return {
            total: this.nodes.size,
            counts,
            ready_ids: this.listByStatus('ready').map((n) => n.id),
            running_ids: this.listByStatus('running').map((n) => ({ id: n.id, bot: n.assignedTo })),
            stalled_ids: stalled.map((n) => n.id),
            blocked_ids: blocked.map((n) => n.id),
        };
    }
}
