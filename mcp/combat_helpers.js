// (T07a / T14 / T07c) Combat helpers for the live brain: best-weapon choice, nearby dropped gear, fight courage.
// Pure functions, no I/O and no model calls.

export const WEAPON_TIERS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];
const KIND_RANK = { sword: 0, axe: 1 };

export const WEAPON_RE = /^(netherite|diamond|iron|stone|golden|wooden)_(sword|axe)$/;
export const GEAR_RE = /^(?:(?:netherite|diamond|iron|stone|golden|wooden|chainmail|leather)_(?:sword|axe|helmet|chestplate|leggings|boots)|bow|crossbow|shield|trident|mace)$/;

function entries(inv) {
    if (!inv) return [];
    if (Array.isArray(inv)) return inv.map(i => typeof i === 'string' ? { name: i, count: 1 } : { name: i?.name, count: i?.count ?? 1 });
    return Object.entries(inv).map(([name, count]) => ({ name, count: Number(count) || 0 }));
}

/** Lower is better: tier first (netherite > ... > wooden), then sword before axe. */
export function weaponScore(name) {
    const m = WEAPON_RE.exec(String(name ?? ''));
    if (!m) return Infinity;
    return WEAPON_TIERS.indexOf(m[1]) * 2 + KIND_RANK[m[2]];
}

/** Best melee weapon in the inventory (counts object or item list), or null if bare-handed. */
export function bestWeaponInInventory(inv) {
    let best = null, bestScore = Infinity;
    for (const e of entries(inv)) {
        if (!(e.count > 0)) continue;
        const s = weaponScore(e.name);
        if (s < bestScore) { best = e.name; bestScore = s; }
    }
    return best;
}

function dropDistance(it, botPos) {
    if (typeof it?.distance === 'number') return it.distance;
    if (!botPos || !Array.isArray(it?.pos)) return 0;
    const dx = it.pos[0] - botPos.x, dy = it.pos[1] - botPos.y, dz = it.pos[2] - botPos.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Dropped weapons / armor within radius blocks, nearest first. */
export function nearbyDroppedGear(dropped, botPos, radius = 8) {
    return (dropped ?? [])
        .filter(it => it && GEAR_RE.test(String(it.name ?? '')))
        .map(it => ({ ...it, distance: dropDistance(it, botPos) }))
        .filter(it => it.distance <= radius)
        .sort((a, b) => a.distance - b.distance);
}

/** Best dropped melee weapon within radius, or null. */
export function bestDroppedWeapon(dropped, botPos, radius = 8) {
    const list = nearbyDroppedGear(dropped, botPos, radius).filter(it => WEAPON_RE.test(it.name))
        .sort((a, b) => weaponScore(a.name) - weaponScore(b.name) || a.distance - b.distance);
    return list[0] ?? null;
}

/**
 * What to do before fighting.
 *  - inventory has a melee weapon -> equip the best one;
 *  - bare-handed and a weapon lies within ~8 blocks -> pick it up first (goTo its position);
 *  - otherwise fight as is.
 */
export function combatPrep(inv, dropped, botPos, radius = 8) {
    const best = bestWeaponInInventory(inv);
    if (best) return { kind: 'equip', item: best };
    const drop = bestDroppedWeapon(dropped, botPos, radius);
    if (drop) return { kind: 'pickup', item: drop.name, pos: drop.pos ?? null, distance: drop.distance };
    return { kind: 'none' };
}

/** Compact perception line, only when combat / threat is active. */
export function droppedGearLine(inv, dropped, botPos, radius = 8) {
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

/**
 * T07c: during an ordered fight, keep fighting unless health is critical (<= 5, 2.5 hearts).
 * Returns true if the bot should keep fighting.
 */
export function shouldKeepFighting(health, critical = CRITICAL_HEALTH) {
    const h = Number(health);
    if (!Number.isFinite(h)) return true;
    return h > critical;
}
