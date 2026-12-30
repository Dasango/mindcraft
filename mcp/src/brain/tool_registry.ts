export type ToolCategory = 'move' | 'build' | 'inventory' | 'memory' | 'combat' | 'world';

export const TOOL_CATEGORIES = [
    'move', 'build', 'inventory', 'memory', 'combat', 'world',
] as const satisfies readonly ToolCategory[];

export interface CategorizedToolDef {
    name: string;
    category: ToolCategory;
    signature: string;
    summary: string;
}

export const REACTIVE_TOOL_REGISTRY: readonly CategorizedToolDef[] = [
    { name: 'goTo', category: 'move', signature: 'goTo({ target, closeness?, no_dig?, precise? })', summary: 'Navigate to player, block_loc, or entity. Use precise: true and closeness 0 or 1 when a player asks you to come to them.' },
    { name: 'enter_building', category: 'move', signature: 'enter_building({ x, y, z, no_dig? })', summary: 'Enter building to a walkable air spot without breaking blocks.' },
    { name: 'follow', category: 'move', signature: 'follow({ target, seconds, follow_dist? })', summary: 'Follow a player or entity.' },
    { name: 'wander', category: 'move', signature: 'wander({ radius?, seconds? })', summary: 'Casual stroll without breaking blocks.' },
    { name: 'stop', category: 'move', signature: 'stop({})', summary: 'Stop current action immediately.' },

    { name: 'save_plan', category: 'build', signature: 'save_plan({ name, ops, execute?, mode? })', summary: 'Save a multi-block build/excavate blueprint on disk.' },
    { name: 'execute_plan', category: 'build', signature: 'execute_plan({ id, mode?, resume? })', summary: 'Execute saved blueprint locally with 0 LLM tokens.' },
    { name: 'list_plans', category: 'build', signature: 'list_plans({ include_ops? })', summary: 'List saved blueprints and progress.' },
    { name: 'build_house', category: 'build', signature: 'build_house({ player?, wood?, furnace? })', summary: 'Build a 5x5 wooden house block by block.' },
    { name: 'placeBlockAt', category: 'build', signature: 'placeBlockAt({ type, x, y, z })', summary: 'Place or break a single block at exact coordinates.' },
    { name: 'break_block', category: 'build', signature: 'break_block({ x, y, z })', summary: 'Break exact block with best tool and verify.' },
    { name: 'fill_blocks_safe', category: 'build', signature: 'fill_blocks_safe({ type, x1, y1, z1, x2, y2, z2, move_out? })', summary: 'Safe /fill that refuses boxes containing bots.' },

    { name: 'collectBlocks', category: 'inventory', signature: 'collectBlocks({ type, num, at?, allow_built? })', summary: 'Mine and collect blocks of a type. Use at: {block_loc:[x,y,z]} to mine a chosen generator in one loop. Protects bridges and placed blocks.' },
    { name: 'craftRecipe', category: 'inventory', signature: 'craftRecipe({ recipe_name, num })', summary: 'Craft items from inventory.' },
    { name: 'smeltItem', category: 'inventory', signature: 'smeltItem({ item_name, num })', summary: 'Smelt items in a nearby furnace.' },
    { name: 'equip', category: 'inventory', signature: 'equip({ item_name })', summary: 'Equip an item or tool.' },
    { name: 'givePlayer', category: 'inventory', signature: 'givePlayer({ player_name, item_name, num })', summary: 'Give items to a player.' },
    { name: 'discard', category: 'inventory', signature: 'discard({ item_name, num })', summary: 'Drop items from inventory.' },

    { name: 'remember', category: 'memory', signature: 'remember({ category, key?, fact, tier?, coords?, resolved? })', summary: 'Save or resolve a tiered memory (permanent|month|day|hour|minute|ephemeral).' },
    { name: 'recall_memory', category: 'memory', signature: 'recall_memory({ query?, category?, tiers?, min_tier?, limit? })', summary: 'Query saved memories on demand.' },
    { name: 'forget_memory', category: 'memory', signature: 'forget_memory({ key?, id? })', summary: 'Delete a saved memory by key or id.' },

    { name: 'attack', category: 'combat', signature: 'attack({ type })', summary: 'Attack nearest hostile entity of type.' },
    { name: 'attackPlayer', category: 'combat', signature: 'attackPlayer({ player_name })', summary: 'Engage a player in PvP.' },
    { name: 'eat', category: 'combat', signature: 'eat({ food_name? })', summary: 'Eat food to restore hunger and health.' },

    { name: 'get_state', category: 'world', signature: 'get_state({})', summary: 'Read position, health, hunger, inventory, indoors.' },
    { name: 'get_vision', category: 'world', signature: 'get_vision({ radius? })', summary: 'Inspect nearby blocks and player positions.' },
    { name: 'blockAt', category: 'world', signature: 'blockAt({ x, y, z })', summary: 'Read exact block type at (x,y,z).' },
    { name: 'nearbyBlocks', category: 'world', signature: 'nearbyBlocks({})', summary: 'List notable nearby blocks.' },
    { name: 'entities', category: 'world', signature: 'entities({})', summary: 'List nearby entities and players.' },
];

export function toolsForCategories(categories: readonly ToolCategory[]): CategorizedToolDef[] {
    const set = new Set(categories);
    if (!set.size) return [];
    return REACTIVE_TOOL_REGISTRY.filter(t => set.has(t.category));
}

export function formatToolListCompact(tools: readonly CategorizedToolDef[]): string {
    return tools.map(t => '- ' + t.signature + ': ' + t.summary).join('\n');
}
