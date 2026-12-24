import { existsSync, readFileSync, renameSync } from 'node:fs';
import { atomicWriteJson } from '../memory/semantic.js';
import { parseBlockAt } from './house.js';
import { mergeLayers, parseScanBlocks } from '../live/index.js';

export type Vec3Tuple = [number, number, number];

export interface FillPlanOp {
    op: 'fill';
    from: Vec3Tuple;
    to: Vec3Tuple;
    block: string;
    hollow?: boolean;
}

export interface ClearPlanOp {
    op: 'clear' | 'excavate';
    from: Vec3Tuple;
    to: Vec3Tuple;
}

export interface BoxDoorway {
    side: 'north' | 'south' | 'east' | 'west';
    offset?: number;
    width?: number;
    height?: number;
}

export interface BoxPlanOp {
    op: 'box';
    from: Vec3Tuple;
    to: Vec3Tuple;
    wall: string;
    floor?: string;
    roof?: string;
    doorway?: BoxDoorway;
}

export interface BlockPlacement {
    x: number;
    y: number;
    z: number;
    block: string;
}

export interface BlocksPlanOp {
    op: 'blocks';
    blocks: BlockPlacement[];
}

export type PlanOp = FillPlanOp | ClearPlanOp | BoxPlanOp | BlocksPlanOp;

export type PlanStatus = 'saved' | 'running' | 'completed' | 'partial' | 'failed' | 'canceled';

export interface PlanProgress {
    completed: number;
    total: number;
    current_op_block_index?: number;
    changed?: number;
    skipped?: number;
    failed?: number;
}

export interface SavedPlan {
    id: string;
    name: string;
    ops: PlanOp[];
    progress: PlanProgress;
    status: PlanStatus;
    createdAt: number;
    updatedAt: number;
    lastError?: string | null;
}

export interface PlanSummary {
    id: string;
    name: string;
    status: PlanStatus;
    progress: PlanProgress;
    op_count: number;
    createdAt: number;
    updatedAt: number;
    lastError?: string | null;
    ops?: PlanOp[];
}

interface PlansFile {
    version: number;
    bot?: string;
    plans: SavedPlan[];
}

export interface PlanStoreOptions {
    bot?: string;
    filePath?: string;
    dataDir?: string;
    now?: () => number;
}

const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);
const PLACEMENT_FAILURE_RE = /failed to place|cannot place|cannot reach|could not break|cannot break|don't have any|not in inventory|unbreakable|miningFailureCode|unable to reach|not reach|pathfinding stopped|no path found|path not found|obstructed by|out of reach/i;
const MISSING_MATERIAL_RE = /don't have any|not in inventory|no .* left/i;

export function isAirBlock(name: string | null | undefined): boolean {
    return typeof name === 'string' && AIR_BLOCKS.has(name.toLowerCase());
}

export function blockAlreadyMatches(current: string | null | undefined, target: string): boolean {
    if (!current) return false;
    const cur = current.toLowerCase();
    const tgt = target.toLowerCase();
    if (isAirBlock(tgt)) return isAirBlock(cur);
    return cur === tgt;
}

export function isPlacementFailureResult(result: unknown): boolean {
    if (typeof result !== 'string' || !result) return false;
    return PLACEMENT_FAILURE_RE.test(result);
}

export class PlanStore {
    private readonly now: () => number;
    private readonly filePath: string | null;
    private readonly bot: string | undefined;
    private plans: SavedPlan[] = [];
    private seq = 0;

    constructor(opts: PlanStoreOptions = {}) {
        this.now = opts.now ?? (() => Date.now());
        this.bot = opts.bot;
        this.filePath = opts.filePath ?? (opts.dataDir && opts.bot ? PlanStore.defaultPath(opts.bot, opts.dataDir) : null);
        if (this.filePath) this.load();
    }

    static defaultPath(bot: string, dataDir = 'data'): string {
        const safe = String(bot).replace(/[^A-Za-z0-9_.-]/g, '_');
        return dataDir.replace(/[\\/]+$/, '') + '/bots/' + safe + '.plans.json';
    }

    get path(): string | null {
        return this.filePath;
    }

    load(): void {
        this.plans = [];
        const file = this.filePath;
        if (!file) return;
        try {
            if (!existsSync(file)) {
                const bak = file + '.bak';
                if (!existsSync(bak)) return;
                renameSync(bak, file);
            }
            const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PlansFile>;
            if (!Array.isArray(parsed?.plans)) return;
            this.plans = parsed.plans.filter((p): p is SavedPlan => Boolean(p && typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.ops)));
            for (const p of this.plans) {
                const m = /^plan-(\d+)$/.exec(p.id);
                if (m) this.seq = Math.max(this.seq, Number(m[1]));
            }
        } catch {
            this.plans = [];
        }
    }

    saveFile(): void {
        if (!this.filePath) return;
        const data: PlansFile = { version: 1, plans: this.plans };
        if (this.bot !== undefined) data.bot = this.bot;
        atomicWriteJson(this.filePath, data);
    }

    save(input: { id?: string; name: string; ops: PlanOp[] }): SavedPlan {
        const now = this.now();
        const existing = input.id ? this.plans.find(p => p.id === input.id) : undefined;
        if (existing) {
            existing.name = input.name;
            existing.ops = structuredClone(input.ops);
            existing.progress = { completed: 0, total: input.ops.length };
            existing.status = 'saved';
            existing.lastError = null;
            existing.updatedAt = now;
            this.saveFile();
            return structuredClone(existing);
        }
        const id = input.id ?? ('plan-' + (++this.seq));
        const m = /^plan-(\d+)$/.exec(id);
        if (m) this.seq = Math.max(this.seq, Number(m[1]));
        const plan: SavedPlan = {
            id,
            name: input.name,
            ops: structuredClone(input.ops),
            progress: { completed: 0, total: input.ops.length },
            status: 'saved',
            createdAt: now,
            updatedAt: now,
            lastError: null,
        };
        this.plans.push(plan);
        this.saveFile();
        return structuredClone(plan);
    }

    get(id: string): SavedPlan | null {
        const p = this.plans.find(x => x.id === id);
        return p ? structuredClone(p) : null;
    }

    list(opts: { includeOps?: boolean } = {}): PlanSummary[] {
        return this.plans.map(p => ({
            id: p.id,
            name: p.name,
            status: p.status,
            progress: { ...p.progress },
            op_count: p.ops.length,
            createdAt: p.createdAt,
            updatedAt: p.updatedAt,
            ...(p.lastError ? { lastError: p.lastError } : {}),
            ...(opts.includeOps ? { ops: structuredClone(p.ops) } : {}),
        }));
    }

    updateProgress(id: string, patch: { progress?: PlanProgress; status?: PlanStatus; lastError?: string | null }): SavedPlan | null {
        const p = this.plans.find(x => x.id === id);
        if (!p) return null;
        if (patch.progress) p.progress = { ...patch.progress };
        if (patch.status) p.status = patch.status;
        if (patch.lastError !== undefined) p.lastError = patch.lastError;
        p.updatedAt = this.now();
        this.saveFile();
        return structuredClone(p);
    }

    resetStaleRunningPlans(reason = 'interrupted'): number {
        let count = 0;
        const now = this.now();
        for (const p of this.plans) {
            if (p.status === 'running') {
                p.status = 'failed';
                p.lastError = reason;
                p.updatedAt = now;
                count++;
            }
        }
        if (count > 0) this.saveFile();
        return count;
    }
}

interface FillRegion {
    x1: number;
    y1: number;
    z1: number;
    x2: number;
    y2: number;
    z2: number;
    block: string;
}

function normBox(from: Vec3Tuple, to: Vec3Tuple): [number, number, number, number, number, number] {
    return [
        Math.floor(Math.min(from[0], to[0])),
        Math.floor(Math.min(from[1], to[1])),
        Math.floor(Math.min(from[2], to[2])),
        Math.floor(Math.max(from[0], to[0])),
        Math.floor(Math.max(from[1], to[1])),
        Math.floor(Math.max(from[2], to[2])),
    ];
}

export function expandOpToRegions(op: PlanOp): FillRegion[] {
    if (op.op === 'fill') {
        const [x1, y1, z1, x2, y2, z2] = normBox(op.from, op.to);
        if (!op.hollow || x2 - x1 < 2 || y2 - y1 < 2 || z2 - z1 < 2) {
            return [{ x1, y1, z1, x2, y2, z2, block: op.block }];
        }
        return [
            { x1, y1, z1, x2, y2, z2, block: op.block },
            { x1: x1 + 1, y1: y1 + 1, z1: z1 + 1, x2: x2 - 1, y2: y2 - 1, z2: z2 - 1, block: 'air' },
        ];
    }
    if (op.op === 'clear' || op.op === 'excavate') {
        const [x1, y1, z1, x2, y2, z2] = normBox(op.from, op.to);
        return [{ x1, y1, z1, x2, y2, z2, block: 'air' }];
    }
    if (op.op === 'box') {
        const [x1, y1, z1, x2, y2, z2] = normBox(op.from, op.to);
        const regions: FillRegion[] = [];
        regions.push({ x1, y1, z1, x2, y2, z2, block: op.wall });
        if (op.floor) regions.push({ x1, y1, z1, x2, y2: y1, z2, block: op.floor });
        if (op.roof) regions.push({ x1, y1: y2, z1, x2, y2, z2, block: op.roof });
        const innerY1 = op.floor ? y1 + 1 : y1;
        const innerY2 = op.roof ? y2 - 1 : y2;
        if (x2 - x1 >= 2 && z2 - z1 >= 2 && innerY2 >= innerY1) {
            regions.push({ x1: x1 + 1, y1: innerY1, z1: z1 + 1, x2: x2 - 1, y2: innerY2, z2: z2 - 1, block: 'air' });
        }
        if (op.doorway) {
            const w = Math.max(1, Math.floor(op.doorway.width ?? 1));
            const h = Math.max(1, Math.floor(op.doorway.height ?? 2));
            const doorY1 = op.floor ? y1 + 1 : y1;
            const doorY2 = Math.min(y2, doorY1 + h - 1);
            if (op.doorway.side === 'north' || op.doorway.side === 'south') {
                const dz = op.doorway.side === 'north' ? z1 : z2;
                const midX = Math.floor((x1 + x2) / 2) + Math.floor(op.doorway.offset ?? 0);
                const dx1 = Math.max(x1, Math.min(x2, midX));
                const dx2 = Math.max(x1, Math.min(x2, dx1 + w - 1));
                regions.push({ x1: dx1, y1: doorY1, z1: dz, x2: dx2, y2: doorY2, z2: dz, block: 'air' });
            } else {
                const dx = op.doorway.side === 'west' ? x1 : x2;
                const midZ = Math.floor((z1 + z2) / 2) + Math.floor(op.doorway.offset ?? 0);
                const dz1 = Math.max(z1, Math.min(z2, midZ));
                const dz2 = Math.max(z1, Math.min(z2, dz1 + w - 1));
                regions.push({ x1: dx, y1: doorY1, z1: dz1, x2: dx, y2: doorY2, z2: dz2, block: 'air' });
            }
        }
        return regions;
    }
    if (op.op === 'blocks') {
        return op.blocks.map(b => ({
            x1: Math.floor(b.x),
            y1: Math.floor(b.y),
            z1: Math.floor(b.z),
            x2: Math.floor(b.x),
            y2: Math.floor(b.y),
            z2: Math.floor(b.z),
            block: b.block,
        }));
    }
    return [];
}

export function expandOpToBlocks(op: PlanOp): BlockPlacement[] {
    if (op.op === 'blocks') {
        const out = op.blocks.map(b => ({ x: Math.floor(b.x), y: Math.floor(b.y), z: Math.floor(b.z), block: b.block }));
        out.sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
        return out;
    }
    const regions = expandOpToRegions(op);
    const map = new Map<string, BlockPlacement>();
    for (const r of regions) {
        for (let y = r.y1; y <= r.y2; y++) {
            for (let x = r.x1; x <= r.x2; x++) {
                for (let z = r.z1; z <= r.z2; z++) {
                    map.set(`${x},${y},${z}`, { x, y, z, block: r.block });
                }
            }
        }
    }
    const out = [...map.values()];
    out.sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
    return out;
}

async function scanOpWorldBlocks(bridge: any, agent: string, blocks: BlockPlacement[]): Promise<Map<string, string>> {
    const known = new Map<string, string>();
    if (blocks.length <= 1) return known;
    let x1 = Infinity, y1 = Infinity, z1 = Infinity;
    let x2 = -Infinity, y2 = -Infinity, z2 = -Infinity;
    for (const b of blocks) {
        if (b.x < x1) x1 = b.x;
        if (b.y < y1) y1 = b.y;
        if (b.z < z1) z1 = b.z;
        if (b.x > x2) x2 = b.x;
        if (b.y > y2) y2 = b.y;
        if (b.z > z2) z2 = b.z;
    }
    const volume = (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1);
    if (volume > 4096) return known;
    try {
        const res = await bridge.runCommand(agent, 'scanBlocks', { x1, y1, z1, x2, y2, z2 }, { timeout_ms: 20000 });
        if (res?.error) return known;
        const parsed = parseScanBlocks(res?.result);
        let results = parsed.layers ? [parsed] : [];
        if (!results.length && parsed.error && /too large/i.test(parsed.error) && typeof bridge._scanRegion === 'function') {
            const sub = await bridge._scanRegion(agent, { x1, y1, z1, x2, y2, z2 });
            results = Array.isArray(sub?.results) ? sub.results : [];
        }
        if (!results.length) return known;
        const merged = mergeLayers(results);
        const minX = Math.min(...results.map((r: any) => r.origin.x1));
        const minZ = Math.min(...results.map((r: any) => r.origin.z1));
        for (const [yKey, rows] of Object.entries(merged)) {
            const y = Number(yKey);
            for (let zi = 0; zi < rows.length; zi++) {
                const row = rows[zi]!;
                for (let xi = 0; xi < row.length; xi++) {
                    const name = row[xi];
                    if (name && name !== 'unloaded' && name !== '?') {
                        known.set(`${minX + xi},${y},${minZ + zi}`, name);
                    }
                }
            }
        }
    } catch {
        return known;
    }
    return known;
}

export interface ExecutePlanOptions {
    mode?: 'auto' | 'creative' | 'survival';
    resume?: boolean;
    checkpointEvery?: number;
    isCancelled?: () => boolean;
}

export interface ExecutePlanResult {
    ok: boolean;
    status: PlanStatus;
    mode: 'creative' | 'survival';
    plan_id: string;
    name?: string;
    completed: number;
    total: number;
    blocks_touched: number;
    changed?: number;
    skipped?: number;
    failed?: number;
    failed_count?: number;
    remaining_blocks?: number;
    stopped_at_y?: number;
    missing_materials?: Record<string, number>;
    preflight_missing?: Record<string, number>;
    error?: string;
}

export function computeRequiredMaterials(ops: PlanOp[], fromOpIndex = 0, fromBlockIndex = 0): Record<string, number> {
    const req: Record<string, number> = {};
    for (let i = fromOpIndex; i < ops.length; i++) {
        const blocks = expandOpToBlocks(ops[i]!);
        const start = i === fromOpIndex ? fromBlockIndex : 0;
        for (let bi = start; bi < blocks.length; bi++) {
            const b = blocks[bi]!;
            if (!isAirBlock(b.block)) {
                req[b.block] = (req[b.block] ?? 0) + 1;
            }
        }
    }
    return req;
}

function diffMissingMaterials(needed: Record<string, number>, have: Record<string, number>): Record<string, number> {
    const missing: Record<string, number> = {};
    for (const [block, count] of Object.entries(needed)) {
        if (isAirBlock(block) || count <= 0) continue;
        const short = count - (have[block] ?? 0);
        if (short > 0) missing[block] = short;
    }
    return missing;
}

export function detectCreativeMode(bridge: any, agent: string, requested?: 'auto' | 'creative' | 'survival'): 'creative' | 'survival' {
    if (requested === 'creative') return 'creative';
    if (requested === 'survival') return 'survival';
    const st = bridge?.states?.[agent];
    const gm = String(st?.gameplay?.gamemode ?? '').toLowerCase();
    if (gm === 'creative') return 'creative';
    if (st?.modes?.cheat === true) return 'creative';
    return 'survival';
}

export async function executePlan(
    bridge: any,
    agent: string,
    store: PlanStore,
    planId: string,
    opts: ExecutePlanOptions = {}
): Promise<ExecutePlanResult> {
    const plan = store.get(planId);
    if (!plan) {
        return { ok: false, status: 'failed', mode: 'survival', plan_id: planId, completed: 0, total: 0, blocks_touched: 0, error: 'No plan "' + planId + '".' };
    }
    let mode = detectCreativeMode(bridge, agent, opts.mode);
    const total = plan.ops.length;
    const checkpointEvery = Math.max(1, Math.floor(opts.checkpointEvery ?? 10));
    let completed = opts.resume ? Math.min(plan.progress.completed, total) : 0;
    let currentOpBlockIndex = opts.resume ? Math.max(0, plan.progress.current_op_block_index ?? 0) : 0;
    let changedTotal = opts.resume ? (plan.progress.changed ?? 0) : 0;
    let skippedTotal = opts.resume ? (plan.progress.skipped ?? 0) : 0;
    let failedTotal = opts.resume ? (plan.progress.failed ?? 0) : 0;
    let blocks_touched = 0;
    const failedBlocks: Record<string, number> = {};
    let preflightMissing: Record<string, number> = {};
    let stoppedAtY: number | undefined;
    let remainingBlocks = 0;

    if (mode === 'survival') {
        try { await bridge?._maybeAutoEat?.(agent); } catch { }
        try {
            if (typeof bridge?._inventoryCounts === 'function') {
                const inv = await bridge._inventoryCounts(agent);
                if (inv && !inv.error && inv.counts) {
                    const req = computeRequiredMaterials(plan.ops, completed, currentOpBlockIndex);
                    preflightMissing = diffMissingMaterials(req, inv.counts);
                }
            }
        } catch { }
    }

    const buildProgress = (blockIndex?: number): PlanProgress => {
        if (mode === 'creative' && skippedTotal === 0 && failedTotal === 0 && blockIndex === undefined) {
            return { completed, total };
        }
        const prog: PlanProgress = { completed, total, changed: changedTotal, skipped: skippedTotal, failed: failedTotal };
        if (blockIndex !== undefined && blockIndex > 0) prog.current_op_block_index = blockIndex;
        return prog;
    };

    const countRemaining = (opIdx: number, blockIdx: number): number => {
        let rem = 0;
        for (let oi = opIdx; oi < total; oi++) {
            const len = expandOpToBlocks(plan.ops[oi]!).length;
            rem += oi === opIdx ? Math.max(0, len - blockIdx) : len;
        }
        return rem;
    };

    const computeFinalMissing = async (): Promise<Record<string, number>> => {
        if (Object.keys(failedBlocks).length === 0) return {};
        try {
            if (typeof bridge?._inventoryCounts === 'function') {
                const inv = await bridge._inventoryCounts(agent);
                if (inv && !inv.error && inv.counts) {
                    return diffMissingMaterials(failedBlocks, inv.counts);
                }
            }
        } catch { }
        return { ...failedBlocks };
    };

    store.updateProgress(planId, { status: 'running', progress: buildProgress(currentOpBlockIndex > 0 ? currentOpBlockIndex : undefined), lastError: null });
    bridge?._touchActivity?.(agent);

    const runSurvivalOp = async (
        op: PlanOp,
        startIndex: number
    ): Promise<{ ok: boolean; cancelled?: boolean; layerStopped?: boolean; stoppedAtY?: number; blockIndex: number; changed: number; skipped: number; failed: number; error?: string }> => {
        const blocks = expandOpToBlocks(op);
        const remaining = blocks.slice(startIndex);
        const scanned = await scanOpWorldBlocks(bridge, agent, remaining);
        let blockAtSupported = true;
        let opChanged = 0;
        let opSkipped = 0;
        let opFailed = 0;
        let sinceCheckpoint = 0;

        let currentLayerY: number | null = blocks[startIndex]?.y ?? null;
        let layerStartIndex = startIndex;
        let layerTotal = 0;
        let layerFailed = 0;
        let layerMissingMaterial = false;

        const shouldGateLayer = (): boolean => {
            if (layerFailed <= 0) return false;
            return layerMissingMaterial || layerFailed >= 2 || (layerTotal > 0 && layerFailed / layerTotal >= 0.15);
        };

        for (let bi = startIndex; bi < blocks.length; bi++) {
            const b = blocks[bi]!;
            if (currentLayerY !== null && b.y !== currentLayerY) {
                if (shouldGateLayer()) {
                    return {
                        ok: false,
                        layerStopped: true,
                        stoppedAtY: currentLayerY,
                        blockIndex: layerStartIndex,
                        changed: opChanged,
                        skipped: opSkipped,
                        failed: opFailed,
                        error: 'Stopped before layer y=' + b.y + ' because layer y=' + currentLayerY + ' has ' + layerFailed + ' unfinished block(s).',
                    };
                }
                currentLayerY = b.y;
                layerStartIndex = bi;
                layerTotal = 0;
                layerFailed = 0;
                layerMissingMaterial = false;
            }
            if (opts.isCancelled?.()) {
                return { ok: false, cancelled: true, blockIndex: bi, changed: opChanged, skipped: opSkipped, failed: opFailed };
            }
            layerTotal++;
            bridge?._touchActivity?.(agent);
            const key = b.x + ',' + b.y + ',' + b.z;
            let current: string | null | undefined = scanned.get(key);
            if (current === undefined && blockAtSupported) {
                const probe = await bridge.runCommand(agent, 'blockAt', { x: b.x, y: b.y, z: b.z }, { timeout_ms: 10000 });
                if (probe?.error) {
                    blockAtSupported = false;
                } else {
                    current = parseBlockAt(probe?.result);
                }
            }
            if (blockAlreadyMatches(current, b.block)) {
                opSkipped++;
                skippedTotal++;
                sinceCheckpoint++;
                if (sinceCheckpoint >= checkpointEvery) {
                    sinceCheckpoint = 0;
                    store.updateProgress(planId, { status: 'running', progress: buildProgress(bi + 1) });
                }
                continue;
            }
            const r = await bridge.runCommand(agent, 'placeBlockAt', { type: b.block, x: b.x, y: b.y, z: b.z });
            if (r?.error) {
                opFailed++;
                failedTotal++;
                layerFailed++;
                if (!isAirBlock(b.block)) failedBlocks[b.block] = (failedBlocks[b.block] ?? 0) + 1;
                if (MISSING_MATERIAL_RE.test(String(r.error))) layerMissingMaterial = true;
                return { ok: false, blockIndex: bi, changed: opChanged, skipped: opSkipped, failed: opFailed, error: String(r.error) };
            }
            if (isPlacementFailureResult(r?.result)) {
                opFailed++;
                failedTotal++;
                layerFailed++;
                if (!isAirBlock(b.block)) failedBlocks[b.block] = (failedBlocks[b.block] ?? 0) + 1;
                if (MISSING_MATERIAL_RE.test(String(r?.result ?? ''))) layerMissingMaterial = true;
            } else {
                opChanged++;
                changedTotal++;
                scanned.set(key, b.block);
            }
            sinceCheckpoint++;
            if (sinceCheckpoint >= checkpointEvery) {
                sinceCheckpoint = 0;
                store.updateProgress(planId, { status: 'running', progress: buildProgress(bi + 1) });
            }
        }
        return { ok: true, blockIndex: blocks.length, changed: opChanged, skipped: opSkipped, failed: opFailed };
    };

    const runCreativeOp = async (op: PlanOp): Promise<{ ok: boolean; cancelled?: boolean; fallback?: boolean; touched: number; error?: string }> => {
        const regions = expandOpToRegions(op);
        let touched = 0;
        for (const r of regions) {
            if (opts.isCancelled?.()) return { ok: false, cancelled: true, touched };
            bridge?._touchActivity?.(agent);
            const res = await bridge.fillBlocksSafe(agent, {
                type: r.block,
                x1: r.x1, y1: r.y1, z1: r.z1,
                x2: r.x2, y2: r.y2, z2: r.z2,
            }, { move_out: true });
            if (res?.error) {
                const msg = String(res.error);
                if (opts.mode !== 'creative' && /cheat|permission|not allowed|dontCheat/i.test(msg)) {
                    return { ok: false, fallback: true, touched };
                }
                return { ok: false, touched, error: msg };
            }
            const vol = (Math.abs(r.x2 - r.x1) + 1) * (Math.abs(r.y2 - r.y1) + 1) * (Math.abs(r.z2 - r.z1) + 1);
            touched += vol;
        }
        return { ok: true, touched };
    };

    for (let i = completed; i < total; i++) {
        if (opts.isCancelled?.()) {
            store.updateProgress(planId, { status: 'canceled', progress: buildProgress(currentOpBlockIndex) });
            return {
                ok: false, status: 'canceled', mode, plan_id: planId, name: plan.name, completed, total, blocks_touched,
                ...(mode === 'survival' ? { changed: changedTotal, skipped: skippedTotal, failed: failedTotal } : {}),
            };
        }
        const op = plan.ops[i]!;
        let stepOk = false;
        let stepCancelled = false;
        let stepLayerStopped = false;
        let stepFailed = 0;
        let stepError: string | undefined;
        let resumeIndex = currentOpBlockIndex;

        if (mode === 'creative') {
            const cRes = await runCreativeOp(op);
            if (cRes.fallback) {
                mode = 'survival';
                const sRes = await runSurvivalOp(op, resumeIndex);
                stepOk = sRes.ok;
                stepCancelled = Boolean(sRes.cancelled);
                stepLayerStopped = Boolean(sRes.layerStopped);
                stepFailed = sRes.failed;
                if (sRes.stoppedAtY !== undefined) stoppedAtY = sRes.stoppedAtY;
                stepError = sRes.error;
                resumeIndex = sRes.blockIndex;
                blocks_touched += sRes.changed;
            } else {
                stepOk = cRes.ok;
                stepCancelled = Boolean(cRes.cancelled);
                stepError = cRes.error;
                blocks_touched += cRes.touched;
            }
        } else {
            const sRes = await runSurvivalOp(op, resumeIndex);
            stepOk = sRes.ok;
            stepCancelled = Boolean(sRes.cancelled);
            stepLayerStopped = Boolean(sRes.layerStopped);
            stepFailed = sRes.failed;
            if (sRes.stoppedAtY !== undefined) stoppedAtY = sRes.stoppedAtY;
            stepError = sRes.error;
            resumeIndex = sRes.blockIndex;
            blocks_touched += sRes.changed;
        }

        if (stepCancelled) {
            store.updateProgress(planId, { status: 'canceled', progress: buildProgress(resumeIndex) });
            return {
                ok: false, status: 'canceled', mode, plan_id: planId, name: plan.name, completed, total, blocks_touched,
                ...(mode === 'survival' ? { changed: changedTotal, skipped: skippedTotal, failed: failedTotal } : {}),
            };
        }
        if (!stepOk || (mode === 'survival' && stepFailed > 0 && i < total - 1)) {
            const finalStatus: PlanStatus = changedTotal > 0 ? 'partial' : 'failed';
            const missing_materials = await computeFinalMissing();
            remainingBlocks = stepLayerStopped ? countRemaining(i, resumeIndex) : countRemaining(stepOk ? i + 1 : i, stepOk ? 0 : resumeIndex);
            const errMsg = stepError ?? ('Plan stopped with ' + failedTotal + ' failed block(s).');
            store.updateProgress(planId, { status: finalStatus, progress: buildProgress(stepOk ? 0 : resumeIndex), lastError: errMsg });
            return {
                ok: false,
                status: finalStatus,
                mode,
                plan_id: planId,
                name: plan.name,
                completed,
                total,
                blocks_touched,
                ...(mode === 'survival' ? {
                    changed: changedTotal,
                    skipped: skippedTotal,
                    failed: failedTotal,
                    failed_count: failedTotal,
                    remaining_blocks: remainingBlocks,
                } : {}),
                ...(stoppedAtY !== undefined ? { stopped_at_y: stoppedAtY } : {}),
                ...(Object.keys(missing_materials).length ? { missing_materials } : {}),
                ...(Object.keys(preflightMissing).length ? { preflight_missing: preflightMissing } : {}),
                error: errMsg,
            };
        }
        completed = i + 1;
        currentOpBlockIndex = 0;
        store.updateProgress(planId, { status: 'running', progress: buildProgress() });
    }

    if (mode === 'survival' && failedTotal > 0) {
        const finalStatus: PlanStatus = changedTotal > 0 ? 'partial' : 'failed';
        const missing_materials = await computeFinalMissing();
        const errMsg = 'Plan finished with ' + failedTotal + ' failed block(s).';
        store.updateProgress(planId, { status: finalStatus, progress: buildProgress(), lastError: errMsg });
        return {
            ok: false,
            status: finalStatus,
            mode,
            plan_id: planId,
            name: plan.name,
            completed,
            total,
            blocks_touched,
            changed: changedTotal,
            skipped: skippedTotal,
            failed: failedTotal,
            failed_count: failedTotal,
            remaining_blocks: failedTotal,
            ...(stoppedAtY !== undefined ? { stopped_at_y: stoppedAtY } : {}),
            ...(Object.keys(missing_materials).length ? { missing_materials } : {}),
            ...(Object.keys(preflightMissing).length ? { preflight_missing: preflightMissing } : {}),
            error: errMsg,
        };
    }

    store.updateProgress(planId, { status: 'completed', progress: buildProgress(), lastError: null });
    return {
        ok: true, status: 'completed', mode, plan_id: planId, name: plan.name, completed, total, blocks_touched,
        ...(mode === 'survival' ? { changed: changedTotal, skipped: skippedTotal, failed: failedTotal } : {}),
        ...(Object.keys(preflightMissing).length ? { preflight_missing: preflightMissing } : {}),
    };
}
