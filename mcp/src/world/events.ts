const DIG = new Set(['collectblocks', 'breakblockat', 'placeblockat', 'digdown']);

const MINE_FAIL_CODES: Array<[RegExp, string]> = [
    [/don't have right tools to break ([\w]+)|do not have right tools to break ([\w]+)/i, 'missing_tool'],
    [/no visible surface ([\w]+) nearby/i, 'not_found'],
    [/no (?:more )?([\w]+) nearby to collect/i, 'not_found'],
    [/could not (?:reach|get to)/i, 'unreachable'],
    [/cannot break|can't break|unable to break/i, 'no_effect'],
    [/skipping block at [^ ]+ because it is (air|water|lava)/i, 'empty_target'],
    [/left \d+ [\w]+ alone|too far under water/i, 'unreachable'],
];

export interface MiningFailureInfo {
    code: string;
    raw: string;
}

export function miningFailureCode(actionName: unknown, resultText: unknown): MiningFailureInfo | null {
    const name = String(actionName ?? '').toLowerCase();
    const text = String(resultText ?? '');
    if (!text) return null;
    const digging = DIG.has(name);
    for (const [re, code] of MINE_FAIL_CODES) {
        const m = re.exec(text);
        if (!m) continue;
        if (!digging && code !== 'missing_tool') continue;
        return { code, raw: m[0].replace(/\s+/g, ' ').trim().slice(0, 180) };
    }
    return null;
}

export function miningSucceeded(actionName: unknown, resultText: unknown): boolean {
    const name = String(actionName ?? '').toLowerCase();
    const text = String(resultText ?? '');
    if (!DIG.has(name)) return false;
    if (miningFailureCode(name, text)) return false;
    if (name === 'placeblockat' || name === 'breakblockat') return /broke [\w]+ at/i.test(text);
    return /\b(collected|mined|broke|picked up [1-9])\b/i.test(text);
}

export interface BlockChangeEvent {
    agent: string;
    kind: 'placed' | 'broken';
    name: string;
    x: number;
    y: number;
    z: number;
}

export interface StoredBlockChange {
    kind: 'placed' | 'broken';
    name: string;
    x: number;
    y: number;
    z: number;
    t: number;
}

export interface StructuredBlockChange {
    action: 'placed' | 'broken';
    block: string;
    pos: [number, number, number];
    age_s: number;
}

export function parseBlockChangeLine(line: unknown): BlockChangeEvent | null {
    const m = /^(\S+) world-event (block_placed|block_broken) ([a-z0-9_]+) (-?\d+),(-?\d+),(-?\d+)$/.exec(String(line ?? '').trim());
    if (!m) return null;
    return {
        agent: m[1]!,
        kind: m[2] === 'block_placed' ? 'placed' : 'broken',
        name: m[3]!,
        x: Number(m[4]),
        y: Number(m[5]),
        z: Number(m[6]),
    };
}

export function recentBlockChangesData(changes: StoredBlockChange[] | null | undefined, now = Date.now(), max = 8): StructuredBlockChange[] {
    if (!Array.isArray(changes) || !changes.length) return [];
    return changes.slice(-max).reverse().map(c => ({
        action: c.kind,
        block: c.name,
        pos: [c.x, c.y, c.z],
        age_s: Math.max(0, Math.round((now - c.t) / 1000)),
    }));
}

export class RecentBlockChanges {
    ttl_ms: number;
    max: number;
    _by: Map<string, StoredBlockChange[]>;

    constructor({ ttl_ms = 30000, max = 16 }: { ttl_ms?: number; max?: number } = {}) {
        this.ttl_ms = ttl_ms;
        this.max = max;
        this._by = new Map();
    }

    add(ev: BlockChangeEvent | null | undefined, now = Date.now()): void {
        if (!ev?.agent || !ev.name) return;
        const k = String(ev.agent).toLowerCase();
        const list = (this._by.get(k) ?? []).filter(e => now - e.t <= this.ttl_ms);
        const dup = list.findIndex(e => e.x === ev.x && e.y === ev.y && e.z === ev.z);
        if (dup >= 0) list.splice(dup, 1);
        list.push({ kind: ev.kind, name: ev.name, x: ev.x, y: ev.y, z: ev.z, t: now });
        if (list.length > this.max) list.splice(0, list.length - this.max);
        this._by.set(k, list);
    }

    recent(agent: string | null | undefined, now = Date.now(), kind: 'placed' | 'broken' | null = null): StoredBlockChange[] {
        const list = (this._by.get(String(agent ?? '').toLowerCase()) ?? []).filter(e => now - e.t <= this.ttl_ms);
        return kind ? list.filter(e => e.kind === kind) : list;
    }

    recentStructured(agent: string | null | undefined, now = Date.now(), kind: 'placed' | 'broken' | null = null, max = 8): StructuredBlockChange[] {
        return recentBlockChangesData(this.recent(agent, now, kind), now, max);
    }

    promptLine(agent: string | null | undefined, now = Date.now()): string {
        const placed = this.recent(agent, now, 'placed');
        if (!placed.length) return '';
        const items = placed.slice(-4).reverse().map(p =>
            p.name + ' at (' + p.x + ', ' + p.y + ', ' + p.z + ') (' + Math.max(0, Math.round((now - p.t) / 1000)) + 's ago)'
        );
        return 'Recent nearby blocks placed: ' + items.join(', ') + '.';
    }
}
