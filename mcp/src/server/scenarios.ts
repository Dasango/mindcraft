import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export type ScenarioName = 'general' | 'combat' | 'building';
export type ToolGroup = 'core' | 'combat' | 'building' | 'vision' | 'dynamic';

export const GENERAL_DYNAMIC_ALLOW = new Set([
    'say', 'goTo', 'collectBlocks', 'craftRecipe', 'givePlayer',
]);

export const BUILDING_DYNAMIC_ALLOW = new Set([
    'say', 'goTo', 'collectBlocks', 'craftRecipe', 'smeltItem', 'placeBlockAt', 'givePlayer',
]);

export const COMBAT_DYNAMIC_ALLOW = new Set([
    'say', 'goTo', 'follow', 'attack', 'consume', 'equip',
]);

export const COMBAT_HIDDEN_DYNAMIC = new Set([
    'placeBlockAt', 'fillBlocks', 'scanBlocks', 'craftRecipe', 'smeltItem',
    'putInChest', 'takeFromChest', 'viewChest', 'discard', 'sow', 'till',
]);

export interface ScenarioApplyResult {
    scenario: ScenarioName;
    changed: boolean;
    enabled_count: number;
    disabled_count: number;
    enabled_tools: string[];
}

export class ScenarioManager {
    private readonly server: McpServer;
    private readonly isVisionEnabled: () => boolean;
    private readonly registered = new Set<string>();
    private readonly handles = new Map<string, { group: ToolGroup; tool: any }>();
    private activeScenario: ScenarioName = 'general';

    constructor(server: McpServer, isVisionEnabled: () => boolean) {
        this.server = server;
        this.isVisionEnabled = isVisionEnabled;
    }

    getScenario(): ScenarioName {
        return this.activeScenario;
    }

    visionEnabled(): boolean {
        return this.isVisionEnabled();
    }

    wantEnabled(name: string, group: ToolGroup, scenario: ScenarioName): boolean {
        if (group === 'core') return true;
        if (group === 'combat') return scenario === 'combat' || scenario === 'general';
        if (group === 'building') return scenario === 'building' || scenario === 'general';
        if (group === 'vision') return this.isVisionEnabled() && scenario !== 'combat';
        if (group === 'dynamic') {
            if (scenario === 'combat') return COMBAT_DYNAMIC_ALLOW.has(name);
            if (scenario === 'building') return BUILDING_DYNAMIC_ALLOW.has(name);
            return GENERAL_DYNAMIC_ALLOW.has(name);
        }
        return true;
    }

    register(name: string, config: any, handler: any, group: ToolGroup = 'core'): boolean {
        if (this.registered.has(name)) return false;
        this.registered.add(name);
        const tool = this.server.registerTool(name, config, handler);
        this.handles.set(name, { group, tool });
        if (!this.wantEnabled(name, group, this.activeScenario)) {
            try { tool?.disable?.(); } catch { }
        }
        return true;
    }

    apply(scenario: ScenarioName, notify = true): ScenarioApplyResult {
        this.activeScenario = scenario;
        let changed = false;
        const enabledTools: string[] = [];
        const disabledTools: string[] = [];
        for (const [name, entry] of this.handles.entries()) {
            const want = this.wantEnabled(name, entry.group, scenario);
            const cur = entry.tool?.enabled !== false;
            if (want !== cur) {
                try {
                    if (want) entry.tool?.enable?.();
                    else entry.tool?.disable?.();
                    changed = true;
                } catch { }
            }
            if (want) enabledTools.push(name);
            else disabledTools.push(name);
        }
        if (notify && changed) {
            try {
                this.server.sendToolListChanged();
            } catch { }
        }
        return {
            scenario: this.activeScenario,
            changed,
            enabled_count: enabledTools.length,
            disabled_count: disabledTools.length,
            enabled_tools: enabledTools,
        };
    }

    notifyListChanged(): void {
        try {
            this.server.sendToolListChanged();
        } catch { }
    }
}
