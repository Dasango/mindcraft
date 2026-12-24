import type { BlockPlacement } from './plans.js';

export interface ScaffoldEntry {
    x: number;
    y: number;
    z: number;
    block: string;
    layerY: number;
    placedAt: number;
}

export interface TeardownStep {
    x: number;
    y: number;
    z: number;
    block: string;
}

export interface TeardownResult {
    removed: number;
    failed: number;
    remaining: number;
}

function keyOf(x: number, y: number, z: number): string {
    return x + ',' + y + ',' + z;
}

export class EphemeralScaffoldLedger {
    private readonly entries = new Map<string, ScaffoldEntry>();
    private readonly now: () => number;

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    record(x: number, y: number, z: number, block: string, layerY: number): void {
        const ix = Math.floor(x);
        const iy = Math.floor(y);
        const iz = Math.floor(z);
        this.entries.set(keyOf(ix, iy, iz), {
            x: ix,
            y: iy,
            z: iz,
            block,
            layerY: Math.floor(layerY),
            placedAt: this.now(),
        });
    }

    removeRecord(x: number, y: number, z: number): boolean {
        return this.entries.delete(keyOf(Math.floor(x), Math.floor(y), Math.floor(z)));
    }

    list(layerY?: number): ScaffoldEntry[] {
        const all = [...this.entries.values()];
        if (layerY === undefined) return all;
        return all.filter((e) => e.layerY === Math.floor(layerY));
    }

    size(): number {
        return this.entries.size;
    }

    clear(): void {
        this.entries.clear();
    }

    planTeardown(layerY?: number): TeardownStep[] {
        const items = this.list(layerY);
        items.sort((a, b) => (b.y - a.y) || (b.placedAt - a.placedAt));
        return items.map((e) => ({ x: e.x, y: e.y, z: e.z, block: e.block }));
    }
}

export function planLayerScaffolds(
    layerY: number,
    baseY: number,
    bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
    occupiedKeys: Set<string>,
    material = 'dirt',
): BlockPlacement[] {
    if (layerY <= baseY + 3) return [];
    const scaffolds: BlockPlacement[] = [];
    const sx = bounds.minX - 1;
    const sz = bounds.minZ;
    for (let y = baseY; y <= layerY - 2; y++) {
        const k = keyOf(sx, y, sz);
        if (!occupiedKeys.has(k)) {
            scaffolds.push({ x: sx, y, z: sz, block: material });
        }
    }
    return scaffolds;
}

export interface ScaffoldBreakBridge {
    breakBlock(agent: string, x: number, y: number, z: number, timeout_ms?: number): Promise<any>;
}

export async function teardownScaffolds(
    bridge: ScaffoldBreakBridge,
    agent: string,
    ledger: EphemeralScaffoldLedger,
    layerY?: number,
): Promise<TeardownResult> {
    const steps = ledger.planTeardown(layerY);
    let removed = 0;
    let failed = 0;
    for (const s of steps) {
        try {
            const res = await bridge.breakBlock(agent, s.x, s.y, s.z, 15000);
            if (res?.error) {
                failed++;
            } else {
                ledger.removeRecord(s.x, s.y, s.z);
                removed++;
            }
        } catch {
            failed++;
        }
    }
    return { removed, failed, remaining: ledger.size() };
}
