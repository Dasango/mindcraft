export type ToolFamily = 'axe' | 'pickaxe' | 'shovel';

export const TOOL_TIERS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'] as const;

export const EDIBLE_FOODS = [
    'golden_carrot',
    'cooked_beef',
    'cooked_porkchop',
    'cooked_mutton',
    'cooked_salmon',
    'cooked_chicken',
    'cooked_cod',
    'cooked_rabbit',
    'baked_potato',
    'bread',
    'pumpkin_pie',
    'mushroom_stew',
    'rabbit_stew',
    'beetroot_soup',
    'apple',
    'carrot',
    'melon_slice',
    'sweet_berries',
    'glow_berries',
    'cookie',
    'dried_kelp',
    'honey_bottle',
    'beef',
    'porkchop',
    'mutton',
    'chicken',
    'rabbit',
    'cod',
    'salmon',
    'potato',
    'beetroot',
] as const;

const AXE_EXACT = new Set([
    'crafting_table', 'chest', 'trapped_chest', 'barrel', 'bookshelf', 'lectern',
    'composter', 'loom', 'cartography_table', 'fletching_table', 'smithing_table',
    'jukebox', 'note_block', 'pumpkin', 'carved_pumpkin', 'jack_o_lantern', 'melon',
    'bamboo', 'bamboo_block', 'stripped_bamboo_block', 'ladder', 'scaffolding',
]);

const AXE_SUFFIXES = [
    '_log', '_wood', '_planks', '_stem', '_hyphae', '_fence', '_fence_gate',
    '_door', '_trapdoor', '_sign', '_hanging_sign', '_boat',
];

const PICKAXE_EXACT = new Set([
    'stone', 'cobblestone', 'mossy_cobblestone', 'smooth_stone',
    'deepslate', 'cobbled_deepslate', 'polished_deepslate',
    'andesite', 'polished_andesite', 'diorite', 'polished_diorite',
    'granite', 'polished_granite', 'tuff', 'calcite', 'dripstone_block',
    'basalt', 'smooth_basalt', 'polished_basalt', 'blackstone', 'polished_blackstone',
    'netherrack', 'nether_bricks', 'end_stone', 'sandstone', 'red_sandstone',
    'terracotta', 'bricks', 'obsidian', 'crying_obsidian', 'ice', 'packed_ice', 'blue_ice',
    'furnace', 'blast_furnace', 'smoker', 'stonecutter', 'anvil', 'grindstone',
    'iron_block', 'gold_block', 'diamond_block', 'coal_block', 'copper_block',
    'redstone_block', 'lapis_block', 'emerald_block', 'quartz_block', 'raw_iron_block',
]);

const SHOVEL_EXACT = new Set([
    'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
    'dirt_path', 'farmland', 'mud', 'muddy_mangrove_roots',
    'sand', 'red_sand', 'gravel', 'clay', 'snow', 'snow_block',
    'soul_sand', 'soul_soil',
]);

export function toolFamilyForBlock(blockType: string): ToolFamily | null {
    const b = String(blockType ?? '').trim().toLowerCase();
    if (!b) return null;
    if (SHOVEL_EXACT.has(b) || b.endsWith('_concrete_powder')) return 'shovel';
    if (PICKAXE_EXACT.has(b) || b.endsWith('_ore') || b.includes('_stone') || b.includes('_brick') || b.includes('_deepslate') || b.endsWith('_terracotta') || b.endsWith('_concrete')) return 'pickaxe';
    if (AXE_EXACT.has(b) || AXE_SUFFIXES.some(s => b.endsWith(s))) return 'axe';
    return null;
}

export function bestOwnedTool(counts: Record<string, number>, family: ToolFamily): string | null {
    for (const tier of TOOL_TIERS) {
        const name = tier + '_' + family;
        if ((counts[name] ?? 0) > 0) return name;
    }
    return null;
}

export function bestCarriedFood(counts: Record<string, number>): string | null {
    for (const item of EDIBLE_FOODS) {
        if ((counts[item] ?? 0) > 0) return item;
    }
    return null;
}

function planksForLog(logName: string): string {
    return logName.replace(/_(log|wood|stem|hyphae)$/, '_planks');
}

export interface ToolCraftPlan {
    target: string;
    steps: Array<{ recipe_name: string; num: number }>;
}

export function planToolAutoCraft(counts: Record<string, number>, family: ToolFamily): ToolCraftPlan | null {
    const headCost = family === 'shovel' ? 1 : 3;
    const cobble = (counts.cobblestone ?? 0) + (counts.cobbled_deepslate ?? 0) + (counts.blackstone ?? 0);
    const sticks = counts.stick ?? 0;
    const hasTable = (counts.crafting_table ?? 0) > 0;

    let planksTotal = 0;
    for (const [k, v] of Object.entries(counts)) {
        if (k.endsWith('_planks') && v > 0) planksTotal += v;
    }

    const logEntries = Object.entries(counts).filter(([k, v]) => (k.endsWith('_log') || k.endsWith('_stem')) && v > 0);
    const logsTotal = logEntries.reduce((s, [, v]) => s + v, 0);

    const canStone = cobble >= headCost;
    const tier = canStone ? 'stone' : 'wooden';
    const target = tier + '_' + family;

    const sticksNeeded = Math.max(0, 2 - sticks);
    const stickCrafts = Math.ceil(sticksNeeded / 4);
    const planksForSticks = stickCrafts * 2;
    const planksForHead = tier === 'wooden' ? headCost : 0;
    const planksForTable = hasTable ? 0 : 4;
    const totalPlanksNeeded = planksForSticks + planksForHead + planksForTable;

    if (planksTotal + logsTotal * 4 < totalPlanksNeeded) {
        return null;
    }

    const steps: Array<{ recipe_name: string; num: number }> = [];
    let needPlanks = Math.max(0, totalPlanksNeeded - planksTotal);
    if (needPlanks > 0) {
        for (const [logName, logCount] of logEntries) {
            if (needPlanks <= 0) break;
            const crafts = Math.min(logCount, Math.ceil(needPlanks / 4));
            if (crafts > 0) {
                steps.push({ recipe_name: planksForLog(logName), num: crafts });
                needPlanks -= crafts * 4;
            }
        }
    }
    if (stickCrafts > 0) {
        steps.push({ recipe_name: 'stick', num: stickCrafts });
    }
    steps.push({ recipe_name: target, num: 1 });
    return { target, steps };
}

export interface ToolPrepResult {
    ready: boolean;
    family: ToolFamily | null;
    tool?: string;
    auto_crafted?: string;
    missing_tool?: ToolFamily;
    recommended_tool?: string;
    block_requires_tool?: boolean;
}

export async function ensureToolForCollect(
    bridge: any,
    agent: string,
    blockType: string,
    num: number,
): Promise<ToolPrepResult> {
    const family = toolFamilyForBlock(blockType);
    if (!family) return { ready: true, family: null };
    if (num < 4 && family !== 'pickaxe') return { ready: true, family };

    const inv = await bridge._inventoryCounts?.(agent);
    if (!inv || inv.error || !inv.counts) return { ready: true, family };

    const existing = bestOwnedTool(inv.counts, family);
    if (existing) return { ready: true, family, tool: existing };

    const craftPlan = planToolAutoCraft(inv.counts, family);
    if (craftPlan) {
        let allOk = true;
        for (const step of craftPlan.steps) {
            const r = await bridge.runCommand(agent, 'craftRecipe', step, { timeout_ms: 45000, _skip_prep: true });
            if (r?.error) {
                allOk = false;
                break;
            }
        }
        if (allOk) {
            await bridge.runCommand(agent, 'equip', { item_name: craftPlan.target }, { timeout_ms: 10000, _skip_prep: true }).catch(() => {});
            return { ready: true, family, tool: craftPlan.target, auto_crafted: craftPlan.target };
        }
    }

    return {
        ready: false,
        family,
        missing_tool: family,
        recommended_tool: 'stone_' + family,
        block_requires_tool: family === 'pickaxe',
    };
}

export async function maybeAutoEat(
    bridge: any,
    agent: string,
    state: any,
    cooldownMap: Map<string, number>,
    now: () => number = () => Date.now(),
): Promise<{ ate: boolean; item?: string }> {
    const hunger = state?.gameplay?.hunger ?? state?.gameplay?.food;
    if (typeof hunger !== 'number' || hunger > 12) return { ate: false };
    const last = cooldownMap.get(agent) ?? 0;
    if (now() - last < 15000) return { ate: false };

    let counts: Record<string, number> | null = state?.inventory?.counts ?? null;
    if (!counts) {
        const inv = await bridge._inventoryCounts?.(agent);
        if (!inv || inv.error || !inv.counts) return { ate: false };
        counts = inv.counts;
    }
    if (!counts) return { ate: false };
    const food = bestCarriedFood(counts);
    if (!food) return { ate: false };

    cooldownMap.set(agent, now());
    const r = await bridge.runCommand(agent, 'consume', { item_name: food }, { timeout_ms: 15000, _reflex: true, _skip_prep: true });
    return { ate: !r?.error, item: food };
}

export function computeSituationalNeeds(state: any, plans: Array<{ id: string; status: string; lastError?: string | null }> = []): string[] {
    const needs: string[] = [];
    const hunger = state?.gameplay?.hunger ?? state?.gameplay?.food;
    const health = state?.gameplay?.health;
    const counts: Record<string, number> | null = state?.inventory?.counts ?? null;
    if (typeof hunger === 'number' && hunger <= 10) {
        if (!counts || !bestCarriedFood(counts)) {
            needs.push('low_hunger_no_food');
        } else {
            needs.push('low_hunger');
        }
    }
    if (typeof health === 'number' && health > 0 && health <= 8) {
        needs.push('low_health');
    }
    for (const p of plans) {
        if (p.status === 'partial') {
            needs.push('partial_plan:' + p.id);
        }
    }
    return needs;
}
