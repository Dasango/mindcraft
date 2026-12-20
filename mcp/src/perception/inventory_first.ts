/**
 * T46 — Inventory first: check what the bot already has before gathering. Phase 3B.
 * Pure helpers; accept Record<string, number> or { name, count }[] inventories.
 */

export type InventoryInput =
    | Readonly<Record<string, number>>
    | ReadonlyArray<{ name: string; count: number }>
    | null
    | undefined;

export interface InventoryCheck {
    satisfied: boolean;
    have: number;
    missing: number;
    target: string;
    matched: Array<{ name: string; count: number }>;
}

export interface SkipGatheringDecision {
    skip: boolean;
    reason: string;
    check: InventoryCheck;
}

export interface InventoryCheckOptions {
    /** Match item families (log/wood -> *_log, planks -> *_planks, stone-ish...). Default true. */
    families?: boolean;
}

/** lowercase, trim, strip "minecraft:" (also any other "ns:" prefix), spaces -> underscores. */
export function normalizeItemName(name: unknown): string {
    let s = String(name ?? '').trim().toLowerCase();
    const colon = s.indexOf(':');
    if (colon >= 0) s = s.slice(colon + 1);
    return s.replace(/[\s-]+/g, '_');
}

export function toInventoryEntries(inventory: InventoryInput): Array<{ name: string; count: number }> {
    if (!inventory) return [];
    const out: Array<{ name: string; count: number }> = [];
    if (Array.isArray(inventory)) {
        for (const it of inventory as ReadonlyArray<{ name: string; count: number }>) {
            if (!it || typeof it.name !== 'string') continue;
            const c = Number(it.count);
            if (!Number.isFinite(c) || c <= 0) continue;
            out.push({ name: it.name, count: c });
        }
        return out;
    }
    for (const [k, v] of Object.entries(inventory as Record<string, number>)) {
        const c = Number(v);
        if (!Number.isFinite(c) || c <= 0) continue;
        out.push({ name: k, count: c });
    }
    return out;
}

const WOOD_SPECIES = '(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|crimson|warped)';

/** Family matchers keyed by normalized generic target names. */
const FAMILIES: Record<string, RegExp> = {
    log: new RegExp('^(' + WOOD_SPECIES + '_(log|wood)|stripped_' + WOOD_SPECIES + '_(log|wood)|' + WOOD_SPECIES + '_stem|stripped_' + WOOD_SPECIES + '_stem|log|wood)$'),
    planks: /^([a-z_]+_)?planks$/,
    coal: /^coal$/,
    stone: /^(stone|cobblestone|cobbled_deepslate)$/,
    wool: /^([a-z_]+_)?wool$/,
    sapling: new RegExp('^' + WOOD_SPECIES + '_sapling$'),
    leaves: new RegExp('^' + WOOD_SPECIES + '_leaves$'),
};

function familyFor(target: string): RegExp | null {
    if (FAMILIES[target]) return FAMILIES[target] ?? null;
    // plural generic forms: logs, woods
    if (target === 'logs' || target === 'wood' || target === 'woods') return FAMILIES['log'] ?? null;
    if (target === 'plank') return FAMILIES['planks'] ?? null;
    return null;
}

/** Does an inventory item satisfy the target (exact, or family when enabled)? */
export function itemMatchesTarget(itemName: string, targetItem: string, families = true): boolean {
    const item = normalizeItemName(itemName);
    const target = normalizeItemName(targetItem);
    if (!target) return false;
    if (item === target) return true;
    if (!families) return false;
    const fam = familyFor(target);
    return fam ? fam.test(item) : false;
}

/** Count how much of targetItem the inventory already holds. */
export function checkInventoryFirst(
    inventory: InventoryInput,
    targetItem: string,
    requiredCount = 1,
    options: InventoryCheckOptions = {},
): InventoryCheck {
    const families = options.families ?? true;
    const target = normalizeItemName(targetItem);
    const required = Math.max(0, Math.floor(Number.isFinite(requiredCount) ? requiredCount : 1));
    const matched: Array<{ name: string; count: number }> = [];
    let have = 0;
    for (const e of toInventoryEntries(inventory)) {
        if (itemMatchesTarget(e.name, target, families)) {
            matched.push({ name: normalizeItemName(e.name), count: e.count });
            have += e.count;
        }
    }
    const missing = Math.max(0, required - have);
    return { satisfied: missing === 0, have, missing, target, matched };
}

/** Should the bot skip gathering because it already carries enough? */
export function shouldSkipGathering(
    inventory: InventoryInput,
    targetItem: string,
    requiredCount = 1,
    options: InventoryCheckOptions = {},
): SkipGatheringDecision {
    const check = checkInventoryFirst(inventory, targetItem, requiredCount, options);
    if (check.satisfied) {
        return { skip: true, reason: 'already have ' + check.have + ' ' + check.target + ' (need ' + Math.max(0, requiredCount) + '); do not gather', check };
    }
    return {
        skip: false,
        reason: 'have ' + check.have + ' ' + check.target + ', missing ' + check.missing + ' (need ' + Math.max(0, requiredCount) + ')',
        check,
    };
}
