type Point = { x: number; y: number; z: number };

export interface ApproachDeps {
    pf: any;
    goToGoal: (bot: any, goal: any, options?: any) => Promise<any>;
    safeStandAt: (bot: any, x: number, z: number, refY: number, options?: any) => number | null;
    log: (bot: any, message: string) => void;
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const flat = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.z - b.z);

export function dryStand(bot: any, p: Point, y: number, deps: Pick<ApproachDeps, 'safeStandAt'>, margin = 0): boolean {
    return deps.safeStandAt(bot, Math.floor(p.x), Math.floor(p.z), Math.floor(y + 0.01), { margin, up: 0, down: 0 }) !== null;
}

export function dryLine(bot: any, from: Point, to: Point, deps: Pick<ApproachDeps, 'safeStandAt'>): boolean {
    if (Math.abs(from.y - to.y) > 0.6) return false;
    const steps = Math.max(1, Math.ceil(flat(from, to) / 0.1));
    let previous = { x: Math.floor(from.x), z: Math.floor(from.z) };
    for (let i = 1; i <= steps; i++) {
        const p = { x: from.x + (to.x - from.x) * i / steps, y: from.y, z: from.z + (to.z - from.z) * i / steps };
        if (!dryStand(bot, p, from.y, deps)) return false;
        const cell = { x: Math.floor(p.x), z: Math.floor(p.z) };
        if (cell.x !== previous.x && cell.z !== previous.z) {
            if (!dryStand(bot, { x: cell.x + 0.5, y: from.y, z: previous.z + 0.5 }, from.y, deps) ||
                !dryStand(bot, { x: previous.x + 0.5, y: from.y, z: cell.z + 0.5 }, from.y, deps)) return false;
        }
        previous = cell;
    }
    return true;
}

export async function approachPlayer(bot: any, username: string, closeness: number, deps: ApproachDeps): Promise<boolean> {
    const player = () => bot.players?.[username]?.entity;
    if (!player()) {
        deps.log(bot, 'Could not find ' + username + '.');
        return false;
    }
    if (bot.username === username) return true;
    const requested = Math.max(0, Math.min(1, Number.isFinite(closeness) ? closeness : 0));
    const limit = requested === 0 ? 0.3 : Math.max(0.3, requested - 0.1);
    const reached = () => {
        const p = player()?.position;
        const me = bot.entity.position;
        return !!p && flat(me, p) <= (requested === 0 ? 0.35 : requested) &&
            Math.abs(me.y - p.y) <= 0.6 && !bot.entity.isInWater && dryStand(bot, me, me.y, deps);
    };

    const candidates = (): Point[] => {
        const p = player()?.position;
        if (!p) return [];
        const me = bot.entity.position;
        const out: Array<{ point: Point; score: number }> = [];
        const add = (x: number, z: number) => {
            const point = { x, y: p.y, z };
            if (flat(point, p) > limit + 0.001 || !dryStand(bot, point, p.y, deps)) return;
            const edge = dryStand(bot, point, p.y, deps, 1) ? 0 : 0.2;
            out.push({ point, score: flat(point, p) * (requested === 0 ? 3 : 0.2) + flat(point, me) * 0.15 + edge });
        };
        add(p.x, p.z);
        for (const radius of [0.2, 0.4, 0.65, 0.85]) {
            if (radius > limit) continue;
            for (let i = 0; i < 12; i++) {
                const a = i * Math.PI / 6;
                add(p.x + Math.cos(a) * radius, p.z + Math.sin(a) * radius);
            }
        }
        return out.sort((a, b) => a.score - b.score).map(c => c.point);
    };

    try {
        for (let round = 0; round < 4 && !bot.interrupt_code; round++) {
            if (!player()) break;
            if (reached()) break;
            const spots = candidates();
            if (!spots.length) {
                deps.log(bot, 'No safe dry place to stand next to ' + username + '.');
                return false;
            }
            let direct = spots.find(spot => flat(bot.entity.position, spot) <= 4 && dryLine(bot, bot.entity.position, spot, deps));
            if (!direct) {
                const goals = new Map<string, any>();
                for (const spot of spots) {
                    const key = [Math.floor(spot.x), Math.floor(spot.y + 0.01), Math.floor(spot.z)].join(',');
                    if (!goals.has(key)) goals.set(key, new deps.pf.goals.GoalBlock(Math.floor(spot.x), Math.floor(spot.y + 0.01), Math.floor(spot.z)));
                }
                const list = [...goals.values()].slice(0, 12);
                const goal = list.length === 1 ? list[0] : new deps.pf.goals.GoalCompositeAny(list);
                const start = player().position.clone();
                const pathfinder = bot.pathfinder;
                const setMovements = pathfinder.setMovements;
                const getPathFromTo = pathfinder.getPathFromTo;
                const restrict = (movements: any) => {
                    if (movements && !restricted.has(movements)) {
                        restricted.add(movements);
                        movements.canDig = false;
                        movements.allowParkour = false;
                        movements.allow1by1towers = false;
                        movements.scafoldingBlocks = [];
                        movements.canPlaceOn = false;
                        movements.maxDropDown = 2;
                        if (Array.isArray(movements.exclusionAreasStep)) {
                            movements.exclusionAreasStep.push((block: any) => block?.liquid && !bot.entity.isInWater ? 100 : 0);
                        }
                    }
                    return movements;
                };
                const restricted = new WeakSet<object>();
                pathfinder.setMovements = function (movements: any, ...rest: any[]) {
                    return setMovements.call(this, restrict(movements), ...rest);
                };
                if (typeof getPathFromTo === 'function') {
                    pathfinder.getPathFromTo = function (movements: any, ...rest: any[]) {
                        return getPathFromTo.call(this, restrict(movements), ...rest);
                    };
                }
                const watch = setInterval(() => {
                    const p = player()?.position;
                    if (!p || p.distanceTo(start) > 1.5) pathfinder.setGoal(null);
                }, 200);
                try {
                    await deps.goToGoal(bot, goal, { no_dig: true });
                } catch (e) {
                    if (bot.interrupt_code) throw e;
                } finally {
                    clearInterval(watch);
                    pathfinder.setMovements = setMovements;
                    if (typeof getPathFromTo === 'function') pathfinder.getPathFromTo = getPathFromTo;
                    pathfinder.setGoal(null);
                }
                if (bot.interrupt_code) break;
                if (reached()) break;
                direct = candidates().find(spot => flat(bot.entity.position, spot) <= 4 && dryLine(bot, bot.entity.position, spot, deps));
            }
            if (!direct) continue;

            const began = Date.now();
            let last = bot.entity.position.clone();
            let moved = Date.now();
            try {
                while (!bot.interrupt_code && Date.now() - began < 5000 && !reached()) {
                    const p = player()?.position;
                    if (!p) break;
                    const me = bot.entity.position;
                    const target = candidates().find(spot => flat(me, spot) <= 4 && dryLine(bot, me, spot, deps));
                    if (!target) break;
                    const distance = flat(me, target);
                    if (distance < 0.12) break;
                    bot.setControlState('sprint', false);
                    const edge = !dryStand(bot, me, me.y, deps, 1) || !dryStand(bot, target, target.y, deps, 1);
                    bot.setControlState('sneak', edge || distance < 0.65);
                    await bot.look(Math.atan2(-(target.x - me.x), -(target.z - me.z)), 0, true);
                    if (bot.interrupt_code) break;
                    bot.setControlState('forward', true);
                    await wait(50);
                    if (bot.entity.position.distanceTo(last) > 0.03) {
                        last = bot.entity.position.clone();
                        moved = Date.now();
                    } else if (Date.now() - moved > 700) break;
                }
            } finally {
                bot.setControlState('forward', false);
                bot.setControlState('sprint', false);
                await wait(100);
                bot.setControlState('sneak', false);
            }
        }
    } finally {
        bot.pathfinder.setGoal(null);
        bot.setControlState('forward', false);
        bot.setControlState('sneak', false);
    }
    if (bot.interrupt_code) return false;
    if (reached()) {
        const p = player().position;
        try { await bot.lookAt(p.offset(0, player().height ?? 1.6, 0), true); } catch {}
        bot._mcpApproachedPlayer = { username, at: Date.now(), position: bot.entity.position.clone() };
        deps.log(bot, 'You are right next to ' + username + '.');
        return true;
    }
    deps.log(bot, 'Could not get right next to ' + username + ' safely.');
    return false;
}
