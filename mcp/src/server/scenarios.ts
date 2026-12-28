import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export type SkillName = 'combat' | 'building' | 'gathering' | 'inventory' | 'exploration';
export type LoadSkillTarget = SkillName | 'all' | 'core';
export type ScenarioName = 'general' | 'combat' | 'building';
export type ToolGroup = 'core' | SkillName | 'vision' | 'dynamic' | SkillName[];

export const ALL_SKILLS: readonly SkillName[] = ['combat', 'building', 'gathering', 'inventory', 'exploration'];

export const SKILL_MENU_LINES: readonly string[] = [
    '- combat: fight mobs/players, equip best weapon, guard, flee, eat, combat modes',
    '- building: 3D DSL architecture, blueprints, verify structures, shelter check, place/break/fill/scan blocks',
    '- gathering: mine/collect blocks, craft, smelt, farming, digging, villager trading',
    '- inventory: chests (view/put/take), give/discard items, equip, consume',
    '- exploration: screenshots, memory (remember/recall/forget), dance/wander/stay/sleep/lookAt, bot ops',
    '- all: load every gameplay skill at once',
    '- core: unload all skills back to the lightweight core',
];

export const LOAD_SKILL_DESCRIPTION =
    'Load or unload on-demand tool packs to keep context light. Available skills:\n' +
    SKILL_MENU_LINES.join('\n');

export const GENERAL_DYNAMIC_HIDDEN = new Set([
    'newAction', 'restart', 'clearChat', 'stfu', 'setMode', 'goal', 'endGoal', 'messageBot', 'setTimer', 'glance',
]);

export const CORE_DYNAMIC_ALLOW = new Set([
    'goTo', 'follow', 'stop',
]);

export const SKILL_DYNAMIC_ALLOW: Record<SkillName, Set<string>> = {
    combat: new Set(['attack', 'equip', 'consume', 'moveAway']),
    building: new Set(['placeHere', 'placeBlockAt', 'fillBlocks', 'scanBlocks', 'blockAt', 'describeBlocks']),
    gathering: new Set([
        'collectBlocks', 'craftRecipe', 'smeltItem', 'clearFurnace', 'getCraftingPlan',
        'digDown', 'goToSurface', 'sow', 'till', 'useOn', 'showVillagerTrades', 'tradeWithVillager',
    ]),
    inventory: new Set(['putInChest', 'takeFromChest', 'viewChest', 'givePlayer', 'equip', 'consume', 'discard']),
    exploration: new Set(['lookAt', 'dance', 'wander', 'stay', 'moveAway', 'goToBed', 'goToSurface', 'say']),
};

export const GENERAL_DYNAMIC_ALLOW = new Set<string>([
    ...CORE_DYNAMIC_ALLOW,
    ...SKILL_DYNAMIC_ALLOW.combat,
    ...SKILL_DYNAMIC_ALLOW.building,
    ...SKILL_DYNAMIC_ALLOW.gathering,
    ...SKILL_DYNAMIC_ALLOW.inventory,
    ...SKILL_DYNAMIC_ALLOW.exploration,
]);

export const BUILDING_DYNAMIC_ALLOW = SKILL_DYNAMIC_ALLOW.building;
export const COMBAT_DYNAMIC_ALLOW = SKILL_DYNAMIC_ALLOW.combat;
export const COMBAT_HIDDEN_DYNAMIC = new Set([
    'placeBlockAt', 'fillBlocks', 'scanBlocks', 'craftRecipe', 'smeltItem',
    'putInChest', 'takeFromChest', 'viewChest', 'discard', 'sow', 'till',
]);

export interface ScenarioApplyResult {
    scenario: ScenarioName;
    active_skills: SkillName[];
    all_loaded: boolean;
    changed: boolean;
    newly_enabled: string[];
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
    private readonly activeSkills = new Set<SkillName>();
    private allLoaded = false;

    constructor(server: McpServer, isVisionEnabled: () => boolean) {
        this.server = server;
        this.isVisionEnabled = isVisionEnabled;
    }

    getScenario(): ScenarioName {
        return this.activeScenario;
    }

    getActiveSkills(): SkillName[] {
        return [...this.activeSkills];
    }

    isAllLoaded(): boolean {
        return this.allLoaded;
    }

    visionEnabled(): boolean {
        return this.isVisionEnabled();
    }

    wantEnabled(name: string, group: ToolGroup, _scenario?: ScenarioName): boolean {
        if (group === 'core') return true;
        if (group === 'vision') {
            return this.isVisionEnabled() && (this.allLoaded || this.activeSkills.has('exploration'));
        }
        if (group === 'dynamic') {
            if (CORE_DYNAMIC_ALLOW.has(name)) return true;
            if (this.allLoaded) return !GENERAL_DYNAMIC_HIDDEN.has(name);
            for (const skill of this.activeSkills) {
                if (SKILL_DYNAMIC_ALLOW[skill]?.has(name)) return true;
            }
            return false;
        }
        if (this.allLoaded) return true;
        if (Array.isArray(group)) {
            return group.some((s) => this.activeSkills.has(s));
        }
        return this.activeSkills.has(group);
    }

    private syncHandle(entry: { group: ToolGroup; tool: any }, name: string): boolean {
        const want = this.wantEnabled(name, entry.group);
        const before = entry.tool?.enabled !== false;
        if (want !== before) {
            try {
                if (want) entry.tool?.enable?.();
                else entry.tool?.disable?.();
            } catch { }
        }
        return entry.tool?.enabled !== false;
    }

    register(name: string, config: any, handler: any, group: ToolGroup = 'core'): boolean {
        if (this.registered.has(name)) return false;
        this.registered.add(name);
        const tool = this.server.registerTool(name, config, handler);
        const entry = { group, tool };
        this.handles.set(name, entry);
        this.syncHandle(entry, name);
        return true;
    }

    private syncAll(notify: boolean): ScenarioApplyResult {
        let changed = false;
        const newlyEnabled: string[] = [];
        const enabledTools: string[] = [];
        const disabledTools: string[] = [];
        for (const [name, entry] of this.handles.entries()) {
            const before = entry.tool?.enabled !== false;
            const live = this.syncHandle(entry, name);
            if (live !== before) {
                changed = true;
                if (live) newlyEnabled.push(name);
            }
            if (live) enabledTools.push(name);
            else disabledTools.push(name);
        }
        if (notify && changed) {
            try {
                this.server.sendToolListChanged();
            } catch { }
        }
        return {
            scenario: this.activeScenario,
            active_skills: this.getActiveSkills(),
            all_loaded: this.allLoaded,
            changed,
            newly_enabled: newlyEnabled,
            enabled_count: enabledTools.length,
            disabled_count: disabledTools.length,
            enabled_tools: enabledTools,
        };
    }

    loadSkill(
        input: { skill?: LoadSkillTarget; skills?: SkillName[]; mode?: 'add' | 'replace' | 'unload' },
        notify = true,
    ): ScenarioApplyResult {
        const mode = input.mode ?? 'replace';
        const single = input.skill;
        const list = input.skills ?? [];

        if (single === 'core') {
            this.activeSkills.clear();
            this.allLoaded = false;
            this.activeScenario = 'general';
            return this.syncAll(notify);
        }
        if (single === 'all') {
            this.activeSkills.clear();
            for (const s of ALL_SKILLS) this.activeSkills.add(s);
            this.allLoaded = true;
            this.activeScenario = 'general';
            return this.syncAll(notify);
        }

        const targets: SkillName[] = [];
        if (single) targets.push(single);
        for (const s of list) {
            if (!targets.includes(s)) targets.push(s);
        }

        if (mode === 'unload') {
            this.allLoaded = false;
            if (targets.length === 0) this.activeSkills.clear();
            else for (const s of targets) this.activeSkills.delete(s);
        } else if (mode === 'add') {
            for (const s of targets) this.activeSkills.add(s);
        } else {
            this.allLoaded = false;
            this.activeSkills.clear();
            for (const s of targets) this.activeSkills.add(s);
        }

        if (this.activeSkills.size === 1 && this.activeSkills.has('combat')) this.activeScenario = 'combat';
        else if (this.activeSkills.size === 1 && this.activeSkills.has('building')) this.activeScenario = 'building';
        else this.activeScenario = 'general';

        return this.syncAll(notify);
    }

    apply(scenario: ScenarioName, notify = true): ScenarioApplyResult {
        if (scenario === 'combat') return this.loadSkill({ skill: 'combat', mode: 'replace' }, notify);
        if (scenario === 'building') return this.loadSkill({ skill: 'building', mode: 'replace' }, notify);
        this.activeScenario = 'general';
        return this.syncAll(notify);
    }

    notifyListChanged(): void {
        try {
            this.server.sendToolListChanged();
        } catch { }
    }
}
