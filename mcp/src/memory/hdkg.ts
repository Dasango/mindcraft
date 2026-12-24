import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './semantic.js';

export type HdkgEdgeKind = 'requires' | 'produces' | 'tool_for' | 'station_for';

export interface HdkgEdge {
    from: string;
    to: string;
    kind: HdkgEdgeKind;
    weight: number;
    updatedAt: number;
}

interface HdkgFile {
    version: number;
    bot?: string;
    edges: HdkgEdge[];
}

const CORE_EDGES: Array<[string, string, HdkgEdgeKind, number]> = [
    ['oak_planks', 'oak_log', 'requires', 1],
    ['stick', 'oak_planks', 'requires', 2],
    ['crafting_table', 'oak_planks', 'requires', 4],
    ['wooden_pickaxe', 'oak_planks', 'requires', 3],
    ['wooden_pickaxe', 'stick', 'requires', 2],
    ['wooden_pickaxe', 'crafting_table', 'station_for', 1],
    ['cobblestone', 'wooden_pickaxe', 'tool_for', 1],
    ['stone_pickaxe', 'cobblestone', 'requires', 3],
    ['stone_pickaxe', 'stick', 'requires', 2],
    ['stone_pickaxe', 'crafting_table', 'station_for', 1],
    ['furnace', 'cobblestone', 'requires', 8],
    ['furnace', 'crafting_table', 'station_for', 1],
    ['iron_ore', 'stone_pickaxe', 'tool_for', 1],
    ['iron_ingot', 'raw_iron', 'requires', 1],
    ['iron_ingot', 'furnace', 'station_for', 1],
    ['iron_pickaxe', 'iron_ingot', 'requires', 3],
    ['iron_pickaxe', 'stick', 'requires', 2],
    ['iron_pickaxe', 'crafting_table', 'station_for', 1],
    ['torch', 'coal', 'requires', 1],
    ['torch', 'stick', 'requires', 1],
    ['chest', 'oak_planks', 'requires', 8],
    ['chest', 'crafting_table', 'station_for', 1],
];

export interface HdkgOptions {
    bot?: string;
    filePath?: string;
    now?: () => number;
}

export class HdkgGraph {
    readonly bot: string | undefined;
    readonly filePath: string | undefined;
    private readonly now: () => number;
    private readonly edges = new Map<string, HdkgEdge>();

    constructor(opts: HdkgOptions = {}) {
        this.bot = opts.bot;
        this.filePath = opts.filePath;
        this.now = opts.now ?? (() => Date.now());
        this.seedCore();
        this.load();
    }

    static defaultPath(bot: string, dataDir: string): string {
        const safe = bot.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase() || 'default';
        return path.join(dataDir, 'memory', safe + '.hdkg.json');
    }

    private edgeKey(from: string, to: string, kind: HdkgEdgeKind): string {
        return from + '|' + kind + '|' + to;
    }

    private seedCore(): void {
        const t = this.now();
        for (const [from, to, kind, weight] of CORE_EDGES) {
            this.edges.set(this.edgeKey(from, to, kind), { from, to, kind, weight, updatedAt: t });
        }
    }

    load(): void {
        if (!this.filePath || !existsSync(this.filePath)) return;
        try {
            const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as HdkgFile;
            if (Array.isArray(parsed?.edges)) {
                for (const e of parsed.edges) {
                    if (e?.from && e?.to && e?.kind) {
                        this.edges.set(this.edgeKey(e.from, e.to, e.kind), e);
                    }
                }
            }
        } catch { }
    }

    save(): void {
        if (!this.filePath) return;
        try {
            const payload: HdkgFile = {
                version: 1,
                ...(this.bot ? { bot: this.bot } : {}),
                edges: [...this.edges.values()],
            };
            atomicWriteJson(this.filePath, payload);
        } catch { }
    }

    addEdge(from: string, to: string, kind: HdkgEdgeKind, weight = 1): HdkgEdge {
        const f = String(from).trim().toLowerCase();
        const t = String(to).trim().toLowerCase();
        const edge: HdkgEdge = { from: f, to: t, kind, weight: Math.max(1, weight), updatedAt: this.now() };
        this.edges.set(this.edgeKey(f, t, kind), edge);
        this.save();
        return edge;
    }

    neighbors(node: string, kind?: HdkgEdgeKind): HdkgEdge[] {
        const n = String(node).trim().toLowerCase();
        return [...this.edges.values()].filter((e) => e.from === n && (!kind || e.kind === kind));
    }

    getPrerequisites(target: string, maxDepth = 12): string[] {
        const root = String(target).trim().toLowerCase();
        const visited = new Set<string>();
        const order: string[] = [];

        const dfs = (cur: string, depth: number) => {
            if (depth > maxDepth || visited.has(cur)) return;
            visited.add(cur);
            const outgoing = this.neighbors(cur);
            for (const edge of outgoing) {
                if (edge.kind === 'requires' || edge.kind === 'tool_for' || edge.kind === 'station_for') {
                    dfs(edge.to, depth + 1);
                }
            }
            if (cur !== root) order.push(cur);
        };

        dfs(root, 0);
        return order;
    }

    summary() {
        const nodes = new Set<string>();
        for (const e of this.edges.values()) {
            nodes.add(e.from);
            nodes.add(e.to);
        }
        return { node_count: nodes.size, edge_count: this.edges.size };
    }
}
