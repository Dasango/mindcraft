export type GoapActionKind = 'collect' | 'craft' | 'smelt' | 'equip';

export interface GoapStep {
    kind: GoapActionKind;
    item: string;
    count: number;
    requires_table?: boolean;
    requires_furnace?: boolean;
    source_block?: string;
    fuel?: string;
    cost: number;
}

export interface GoapGoal {
    item: string;
    count: number;
    equip?: boolean;
}

export interface GoapPlan {
    ok: boolean;
    goal: GoapGoal;
    already_satisfied: boolean;
    steps: GoapStep[];
    missing_raw: Record<string, number>;
    total_cost: number;
    error?: string;
}

interface RecipeDef {
    output: string;
    outputCount: number;
    ingredients: Record<string, number>;
    needsTable?: boolean;
    smelt?: boolean;
    fuel?: string;
}

const LOG_TYPES = ['oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log'] as const;

const RAW_SOURCES: Record<string, { block: string; tool?: string; cost: number }> = {
    oak_log: { block: 'oak_log', cost: 4 },
    spruce_log: { block: 'spruce_log', cost: 4 },
    birch_log: { block: 'birch_log', cost: 4 },
    jungle_log: { block: 'jungle_log', cost: 4 },
    acacia_log: { block: 'acacia_log', cost: 4 },
    dark_oak_log: { block: 'dark_oak_log', cost: 4 },
    mangrove_log: { block: 'mangrove_log', cost: 4 },
    cherry_log: { block: 'cherry_log', cost: 4 },
    cobblestone: { block: 'stone', tool: 'wooden_pickaxe', cost: 5 },
    coal: { block: 'coal_ore', tool: 'wooden_pickaxe', cost: 6 },
    raw_iron: { block: 'iron_ore', tool: 'stone_pickaxe', cost: 8 },
    sand: { block: 'sand', cost: 3 },
    dirt: { block: 'dirt', cost: 2 },
    gravel: { block: 'gravel', cost: 3 },
    clay_ball: { block: 'clay', cost: 4 },
    white_wool: { block: 'white_wool', cost: 6 },
};

function buildCoreRecipes(preferredWood: string): Map<string, RecipeDef> {
    const planks = preferredWood.replace(/_log$/, '_planks');
    const recipes: RecipeDef[] = [
        { output: planks, outputCount: 4, ingredients: { [preferredWood]: 1 } },
        { output: 'stick', outputCount: 4, ingredients: { [planks]: 2 } },
        { output: 'crafting_table', outputCount: 1, ingredients: { [planks]: 4 } },
        { output: 'chest', outputCount: 1, ingredients: { [planks]: 8 }, needsTable: true },
        { output: 'furnace', outputCount: 1, ingredients: { cobblestone: 8 }, needsTable: true },
        { output: 'torch', outputCount: 4, ingredients: { coal: 1, stick: 1 } },
        { output: 'charcoal', outputCount: 1, ingredients: { [preferredWood]: 1 }, smelt: true, fuel: planks },
        { output: 'glass', outputCount: 1, ingredients: { sand: 1 }, smelt: true, fuel: 'coal' },
        { output: 'glass_pane', outputCount: 16, ingredients: { glass: 6 }, needsTable: true },
        { output: 'stone', outputCount: 1, ingredients: { cobblestone: 1 }, smelt: true, fuel: 'coal' },
        { output: 'iron_ingot', outputCount: 1, ingredients: { raw_iron: 1 }, smelt: true, fuel: 'coal' },
        { output: 'wooden_pickaxe', outputCount: 1, ingredients: { [planks]: 3, stick: 2 }, needsTable: true },
        { output: 'wooden_axe', outputCount: 1, ingredients: { [planks]: 3, stick: 2 }, needsTable: true },
        { output: 'wooden_shovel', outputCount: 1, ingredients: { [planks]: 1, stick: 2 }, needsTable: true },
        { output: 'wooden_sword', outputCount: 1, ingredients: { [planks]: 2, stick: 1 }, needsTable: true },
        { output: 'stone_pickaxe', outputCount: 1, ingredients: { cobblestone: 3, stick: 2 }, needsTable: true },
        { output: 'stone_axe', outputCount: 1, ingredients: { cobblestone: 3, stick: 2 }, needsTable: true },
        { output: 'stone_shovel', outputCount: 1, ingredients: { cobblestone: 1, stick: 2 }, needsTable: true },
        { output: 'stone_sword', outputCount: 1, ingredients: { cobblestone: 2, stick: 1 }, needsTable: true },
        { output: 'iron_pickaxe', outputCount: 1, ingredients: { iron_ingot: 3, stick: 2 }, needsTable: true },
        { output: 'iron_axe', outputCount: 1, ingredients: { iron_ingot: 3, stick: 2 }, needsTable: true },
        { output: 'iron_shovel', outputCount: 1, ingredients: { iron_ingot: 1, stick: 2 }, needsTable: true },
        { output: 'iron_sword', outputCount: 1, ingredients: { iron_ingot: 2, stick: 1 }, needsTable: true },
        { output: 'oak_fence', outputCount: 3, ingredients: { [planks]: 4, stick: 2 }, needsTable: true },
        { output: 'oak_door', outputCount: 3, ingredients: { [planks]: 6 }, needsTable: true },
        { output: 'oak_stairs', outputCount: 4, ingredients: { [planks]: 6 }, needsTable: true },
        { output: 'oak_slab', outputCount: 6, ingredients: { [planks]: 3 }, needsTable: true },
        { output: 'cobblestone_stairs', outputCount: 4, ingredients: { cobblestone: 6 }, needsTable: true },
        { output: 'cobblestone_slab', outputCount: 6, ingredients: { cobblestone: 3 }, needsTable: true },
        { output: 'cobblestone_wall', outputCount: 6, ingredients: { cobblestone: 6 }, needsTable: true },
        { output: 'ladder', outputCount: 3, ingredients: { stick: 7 }, needsTable: true },
        { output: 'white_bed', outputCount: 1, ingredients: { white_wool: 3, [planks]: 3 }, needsTable: true },
        { output: 'shield', outputCount: 1, ingredients: { [planks]: 6, iron_ingot: 1 }, needsTable: true },
        { output: 'bucket', outputCount: 1, ingredients: { iron_ingot: 3 }, needsTable: true },
    ];
    for (const log of LOG_TYPES) {
        const p = log.replace(/_log$/, '_planks');
        if (p !== planks) {
            recipes.push({ output: p, outputCount: 4, ingredients: { [log]: 1 } });
        }
        const prefix = log.replace(/_log$/, '');
        if (prefix !== 'oak') {
            recipes.push(
                { output: prefix + '_fence', outputCount: 3, ingredients: { [p]: 4, stick: 2 }, needsTable: true },
                { output: prefix + '_door', outputCount: 3, ingredients: { [p]: 6 }, needsTable: true },
                { output: prefix + '_stairs', outputCount: 4, ingredients: { [p]: 6 }, needsTable: true },
                { output: prefix + '_slab', outputCount: 6, ingredients: { [p]: 3 }, needsTable: true },
            );
        }
    }
    const map = new Map<string, RecipeDef>();
    for (const r of recipes) map.set(r.output, r);
    return map;
}

function pickPreferredWood(inventory: Record<string, number>, targetItem: string): string {
    for (const log of LOG_TYPES) {
        const prefix = log.replace(/_log$/, '');
        if (targetItem.startsWith(prefix + '_')) return log;
    }
    for (const log of LOG_TYPES) {
        const p = log.replace(/_log$/, '_planks');
        if ((inventory[log] ?? 0) > 0 || (inventory[p] ?? 0) > 0) return log;
    }
    return 'oak_log';
}

function hasPickaxeTier(inv: Record<string, number>, minTier: 'wooden_pickaxe' | 'stone_pickaxe'): boolean {
    const tiers = minTier === 'stone_pickaxe'
        ? ['netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe']
        : ['netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'wooden_pickaxe'];
    return tiers.some((t) => (inv[t] ?? 0) > 0);
}

export interface PlanGoapOptions {
    hasNearbyTable?: boolean;
    hasNearbyFurnace?: boolean;
    maxDepth?: number;
}

export function planGoap(
    goal: GoapGoal,
    inventory: Record<string, number>,
    opts: PlanGoapOptions = {},
): GoapPlan {
    const item = String(goal.item ?? '').trim().toLowerCase();
    const targetCount = Math.max(1, Math.floor(goal.count ?? 1));
    if (!item) {
        return { ok: false, goal: { item, count: targetCount }, already_satisfied: false, steps: [], missing_raw: {}, total_cost: 0, error: 'Goal item is required.' };
    }

    const virtualInv: Record<string, number> = {};
    for (const [k, v] of Object.entries(inventory ?? {})) {
        if (typeof v === 'number' && v > 0) virtualInv[k.toLowerCase()] = Math.floor(v);
    }

    if ((virtualInv[item] ?? 0) >= targetCount) {
        const steps: GoapStep[] = goal.equip ? [{ kind: 'equip', item, count: 1, cost: 1 }] : [];
        return {
            ok: true,
            goal: { item, count: targetCount, equip: goal.equip },
            already_satisfied: true,
            steps,
            missing_raw: {},
            total_cost: steps.length,
        };
    }

    const preferredWood = pickPreferredWood(virtualInv, item);
    const recipes = buildCoreRecipes(preferredWood);
    const steps: GoapStep[] = [];
    const missingRaw: Record<string, number> = {};
    const maxDepth = opts.maxDepth ?? 12;
    let hasTable = Boolean(opts.hasNearbyTable || (virtualInv['crafting_table'] ?? 0) > 0);
    let hasFurnace = Boolean(opts.hasNearbyFurnace || (virtualInv['furnace'] ?? 0) > 0);

    const resolve = (needItem: string, needCount: number, depth: number, stack: Set<string>): boolean => {
        if (depth > maxDepth || stack.has(needItem)) return false;
        const have = virtualInv[needItem] ?? 0;
        if (have >= needCount) return true;
        const deficit = needCount - have;
        stack.add(needItem);

        const recipe = recipes.get(needItem);
        if (recipe) {
            if (recipe.needsTable && !hasTable) {
                if (!resolve('crafting_table', 1, depth + 1, stack)) {
                    stack.delete(needItem);
                    return false;
                }
                hasTable = true;
            }
            if (recipe.smelt && !hasFurnace) {
                if (!resolve('furnace', 1, depth + 1, stack)) {
                    stack.delete(needItem);
                    return false;
                }
                hasFurnace = true;
            }
            const batches = Math.ceil(deficit / recipe.outputCount);
            for (const [ing, qty] of Object.entries(recipe.ingredients)) {
                const req = qty * batches;
                if (!resolve(ing, req, depth + 1, stack)) {
                    stack.delete(needItem);
                    return false;
                }
            }
            if (recipe.smelt && recipe.fuel) {
                const fuelQty = Math.max(1, Math.ceil(batches / 8));
                if (!resolve(recipe.fuel, fuelQty, depth + 1, stack)) {
                    stack.delete(needItem);
                    return false;
                }
            }
            for (const [ing, qty] of Object.entries(recipe.ingredients)) {
                virtualInv[ing] = Math.max(0, (virtualInv[ing] ?? 0) - qty * batches);
            }
            if (recipe.smelt && recipe.fuel) {
                const fuelQty = Math.max(1, Math.ceil(batches / 8));
                virtualInv[recipe.fuel] = Math.max(0, (virtualInv[recipe.fuel] ?? 0) - fuelQty);
            }
            virtualInv[needItem] = (virtualInv[needItem] ?? 0) + batches * recipe.outputCount;
            steps.push({
                kind: recipe.smelt ? 'smelt' : 'craft',
                item: needItem,
                count: batches,
                ...(recipe.needsTable ? { requires_table: true } : {}),
                ...(recipe.smelt ? { requires_furnace: true, fuel: recipe.fuel } : {}),
                cost: recipe.smelt ? batches * 4 : batches * 2,
            });
            stack.delete(needItem);
            return true;
        }

        const raw = RAW_SOURCES[needItem];
        if (raw) {
            if (raw.tool === 'wooden_pickaxe' && !hasPickaxeTier(virtualInv, 'wooden_pickaxe')) {
                if (!resolve('wooden_pickaxe', 1, depth + 1, stack)) {
                    stack.delete(needItem);
                    return false;
                }
            } else if (raw.tool === 'stone_pickaxe' && !hasPickaxeTier(virtualInv, 'stone_pickaxe')) {
                if (!resolve('stone_pickaxe', 1, depth + 1, stack)) {
                    stack.delete(needItem);
                    return false;
                }
            }
            virtualInv[needItem] = (virtualInv[needItem] ?? 0) + deficit;
            missingRaw[needItem] = (missingRaw[needItem] ?? 0) + deficit;
            steps.push({
                kind: 'collect',
                item: needItem,
                count: deficit,
                source_block: raw.block,
                cost: deficit * raw.cost,
            });
            stack.delete(needItem);
            return true;
        }

        missingRaw[needItem] = (missingRaw[needItem] ?? 0) + deficit;
        stack.delete(needItem);
        return false;
    };

    const ok = resolve(item, targetCount, 0, new Set());
    if (ok && goal.equip) {
        steps.push({ kind: 'equip', item, count: 1, cost: 1 });
    }

    const totalCost = steps.reduce((acc, s) => acc + s.cost, 0);
    return {
        ok,
        goal: { item, count: targetCount, equip: goal.equip },
        already_satisfied: false,
        steps,
        missing_raw: missingRaw,
        total_cost: totalCost,
        ...(ok ? {} : { error: 'Unresolvable prerequisite chain for ' + item }),
    };
}

export interface GoapExecutionBridge {
    getState(agent: string, wait_ms?: number): Promise<any>;
    runCommand(agent: string, name: string, params?: Record<string, unknown>, opts?: Record<string, unknown>): Promise<any>;
}

export interface GoapExecutionResult {
    ok: boolean;
    plan: GoapPlan;
    executed_steps: Array<{ step: GoapStep; ok: boolean; result?: unknown; error?: string }>;
    final_count: number;
    error?: string;
}

export async function executeGoapPlan(
    bridge: GoapExecutionBridge,
    agent: string,
    goal: GoapGoal,
    opts: PlanGoapOptions = {},
): Promise<GoapExecutionResult> {
    const initialState = await bridge.getState(agent, 2500);
    if (initialState?.error) {
        const empty: GoapPlan = { ok: false, goal, already_satisfied: false, steps: [], missing_raw: {}, total_cost: 0, error: initialState.error };
        return { ok: false, plan: empty, executed_steps: [], final_count: 0, error: initialState.error };
    }
    const counts: Record<string, number> = initialState?.inventory?.counts ?? {};
    const nearbyBlocks: string[] = Array.isArray(initialState?.surroundings?.blocks) ? initialState.surroundings.blocks : [];
    const plan = planGoap(goal, counts, {
        ...opts,
        hasNearbyTable: opts.hasNearbyTable ?? nearbyBlocks.includes('crafting_table'),
        hasNearbyFurnace: opts.hasNearbyFurnace ?? nearbyBlocks.includes('furnace'),
    });

    if (!plan.ok) {
        return { ok: false, plan, executed_steps: [], final_count: counts[goal.item] ?? 0, error: plan.error };
    }

    const failurePattern = /(?:^|)(error|exception|is not a function|cannot|can't|unable to|failed|could not|don't have|do not have|not enough|missing|no such|interrupted|timed out|0 collected)(?:|$)/i;
    const detectFailure = (res: any): string | null => {
        if (!res) return 'Empty command response';
        if (res.ok === false) return String(res.error ?? res.result ?? 'Command returned ok:false');
        if (res.error) return String(res.error);
        const text = typeof res.result === 'string' ? res.result : (typeof res === 'string' ? res : '');
        if (text && failurePattern.test(text)) return text.slice(0, 240);
        return null;
    };

    let currentCounts: Record<string, number> = { ...counts };
    const executed: Array<{ step: GoapStep; ok: boolean; result?: unknown; error?: string }> = [];
    for (const step of plan.steps) {
        const beforeCount = currentCounts[step.item] ?? 0;
        try {
            let res: any;
            if (step.kind === 'collect') {
                res = await bridge.runCommand(agent, 'collectBlocks', { type: step.source_block ?? step.item, num: step.count }, { timeout_ms: 180000 });
            } else if (step.kind === 'craft') {
                res = await bridge.runCommand(agent, 'craftRecipe', { recipe_name: step.item, num: step.count }, { timeout_ms: 45000 });
            } else if (step.kind === 'smelt') {
                res = await bridge.runCommand(agent, 'smeltItem', { item_name: step.item, num: step.count }, { timeout_ms: 120000 });
            } else if (step.kind === 'equip') {
                res = await bridge.runCommand(agent, 'equip', { item_name: step.item }, { timeout_ms: 15000 });
            }
            let failReason = detectFailure(res);
            let stAfter: any = null;
            if (step.kind === 'collect' || step.kind === 'craft' || step.kind === 'smelt') {
                stAfter = await bridge.getState(agent, 2500).catch(() => null);
                if (stAfter?.inventory?.counts) {
                    currentCounts = { ...stAfter.inventory.counts };
                    let afterCount = currentCounts[step.item] ?? 0;
                    const settleUntil = Date.now() + 1500;
                    while (!failReason && afterCount <= beforeCount && Date.now() < settleUntil) {
                        await new Promise((resolve) => setTimeout(resolve, 250));
                        stAfter = await bridge.getState(agent, 2500).catch(() => null);
                        if (stAfter?.inventory?.counts) {
                            currentCounts = { ...stAfter.inventory.counts };
                            afterCount = currentCounts[step.item] ?? 0;
                        }
                    }
                    if (!failReason && afterCount <= beforeCount) {
                        failReason = 'Inventory did not increase for ' + step.item + ' (stayed at ' + afterCount + ')';
                    }
                }
            }
            const stepOk = !failReason;
            executed.push({ step, ok: stepOk, result: res?.result ?? res, ...(failReason ? { error: failReason } : {}) });
            if (!stepOk) {
                const afterState = stAfter ?? await bridge.getState(agent, 2500).catch(() => null);
                const finalCount = afterState?.inventory?.counts?.[goal.item] ?? currentCounts[goal.item] ?? 0;
                return { ok: false, plan, executed_steps: executed, final_count: finalCount, error: failReason ?? ('Step failed: ' + step.kind + ' ' + step.item) };
            }
        } catch (e: any) {
            executed.push({ step, ok: false, error: e?.message ?? String(e) });
            return { ok: false, plan, executed_steps: executed, final_count: currentCounts[goal.item] ?? 0, error: e?.message ?? String(e) };
        }
    }

    let finalState = await bridge.getState(agent, 2500).catch(() => null);
    let finalCount = finalState?.inventory?.counts?.[goal.item] ?? currentCounts[goal.item] ?? 0;
    const finalUntil = Date.now() + 1500;
    while (!plan.already_satisfied && finalCount < goal.count && finalCount < (currentCounts[goal.item] ?? 0) && Date.now() < finalUntil) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        finalState = await bridge.getState(agent, 2500).catch(() => null);
        if (typeof finalState?.inventory?.counts?.[goal.item] === 'number') finalCount = finalState.inventory.counts[goal.item];
    }
    const goalOk = plan.already_satisfied || finalCount >= goal.count;
    return {
        ok: goalOk,
        plan,
        executed_steps: executed,
        final_count: finalCount,
        ...(goalOk ? {} : { error: 'Goal ' + goal.item + ' not met: have ' + finalCount + ', needed ' + goal.count }),
    };
}
