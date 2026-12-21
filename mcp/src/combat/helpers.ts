export const WEAPON_TIERS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'] as const;
const KIND_RANK: Record<string, number> = { sword: 0, axe: 1 };

export const WEAPON_RE = /^(netherite|diamond|iron|stone|golden|wooden)_(sword|axe)$/;
export const GEAR_RE = /^(?:(?:netherite|diamond|iron|stone|golden|wooden|chainmail|leather)_(?:sword|axe|helmet|chestplate|leggings|boots)|bow|crossbow|shield|trident|mace)$/;

export interface DroppedItem {
    name: string;
    pos?: [number, number, number] | null;
    distance?: number;
    [key: string]: unknown;
}

export interface DroppedItemWithDistance extends DroppedItem {
    distance: number;
}

export type CombatPrepAction =
    | { kind: 'equip'; item: string }
    | { kind: 'pickup'; item: string; pos: [number, number, number] | null; distance: number }
    | { kind: 'none' };

type InvInput = Record<string, number> | Array<string | { name?: string; count?: number }> | null | undefined;
type Pos3 = { x: number; y: number; z: number } | null | undefined;

function entries(inv: InvInput): Array<{ name: string | undefined; count: number }> {
    if (!inv) return [];
    if (Array.isArray(inv)) return inv.map(i => typeof i === 'string' ? { name: i, count: 1 } : { name: i?.name, count: i?.count ?? 1 });
    return Object.entries(inv).map(([name, count]) => ({ name, count: Number(count) || 0 }));
}

export function weaponScore(name: unknown): number {
    const m = WEAPON_RE.exec(String(name ?? ''));
    if (!m) return Infinity;
    return WEAPON_TIERS.indexOf(m[1] as (typeof WEAPON_TIERS)[number]) * 2 + (KIND_RANK[m[2]!] ?? 0);
}

export function bestWeaponInInventory(inv: InvInput): string | null {
    let best: string | null = null;
    let bestScore = Infinity;
    for (const e of entries(inv)) {
        if (!(e.count > 0) || !e.name) continue;
        const s = weaponScore(e.name);
        if (s < bestScore) { best = e.name; bestScore = s; }
    }
    return best;
}

function dropDistance(it: DroppedItem | null | undefined, botPos: Pos3): number {
    if (typeof it?.distance === 'number') return it.distance;
    if (!botPos || !Array.isArray(it?.pos)) return 0;
    const dx = it.pos[0] - botPos.x;
    const dy = it.pos[1] - botPos.y;
    const dz = it.pos[2] - botPos.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

export function nearbyDroppedGear(dropped: DroppedItem[] | null | undefined, botPos: Pos3, radius = 8): DroppedItemWithDistance[] {
    return (dropped ?? [])
        .filter((it): it is DroppedItem => !!it && GEAR_RE.test(String(it.name ?? '')))
        .map(it => ({ ...it, distance: dropDistance(it, botPos) }))
        .filter(it => it.distance <= radius)
        .sort((a, b) => a.distance - b.distance);
}

export function bestDroppedWeapon(dropped: DroppedItem[] | null | undefined, botPos: Pos3, radius = 8): DroppedItemWithDistance | null {
    const list = nearbyDroppedGear(dropped, botPos, radius)
        .filter(it => WEAPON_RE.test(it.name))
        .sort((a, b) => weaponScore(a.name) - weaponScore(b.name) || a.distance - b.distance);
    return list[0] ?? null;
}

export function combatPrep(inv: InvInput, dropped: DroppedItem[] | null | undefined, botPos: Pos3, radius = 8): CombatPrepAction {
    const best = bestWeaponInInventory(inv);
    if (best) return { kind: 'equip', item: best };
    const drop = bestDroppedWeapon(dropped, botPos, radius);
    if (drop) return { kind: 'pickup', item: drop.name, pos: drop.pos ?? null, distance: drop.distance };
    return { kind: 'none' };
}

export function droppedGearLine(inv: InvInput, dropped: DroppedItem[] | null | undefined, botPos: Pos3, radius = 8): string {
    const gear = nearbyDroppedGear(dropped, botPos, radius);
    if (!gear.length) return '';
    const best = bestWeaponInInventory(inv);
    const prep = combatPrep(inv, dropped, botPos, radius);
    let hint = '';
    if (prep.kind === 'pickup') hint = ' You have no melee weapon: pick up ' + prep.item + ' first (goTo its coords).';
    else if (best) hint = ' Your best weapon: ' + best + ' (equip it before fighting).';
    return 'Nearby dropped weapons/armor: ' + gear.slice(0, 4).map(g => g.name + (g.pos ? ' at [' + g.pos.join(',') + ']' : '') + ' (' + Math.round(g.distance) + ' blocks)').join(', ') + '.' + hint;
}

export const CRITICAL_HEALTH = 5;

export function shouldKeepFighting(health: unknown, critical = CRITICAL_HEALTH): boolean {
    const h = Number(health);
    if (!Number.isFinite(h)) return true;
    return h > critical;
}
