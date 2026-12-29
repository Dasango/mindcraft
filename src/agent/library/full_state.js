import { 
    getPosition,
    getBiomeName,
    getNearbyPlayerNames,
    getInventoryCounts,
    getNearbyEntityTypes,
    getNearbyEntities,
    getBlockAtPosition,
    getFirstBlockAboveHead
} from "./world.js";
import { serverProxy } from '../mindserver_proxy.js';

// (mcp, T26/T41) Notable resource/utility blocks within radius. The old way (getNearbyBlockTypes -> findBlocks over
// every non-air block in a 16-block radius) took ~300 ms per call on the bot's main thread, and getFullState is
// polled every second by the MindServer state stream, so physics froze ~1/3 s every second: the walking stutter.
// This reads chunk section palettes to skip sections without notable blocks and reads raw state ids otherwise.
// Measured ~1-6 ms, and the result is cached for a few seconds while the bot stays near where it was scanned.
const NOTABLE_RE = /(_log|_ore|^stone$|^cobblestone$|^deepslate$|^crafting_table$|^furnace$|^chest$|^coal_block$)/;
const NOTABLE_TTL_MS = 5000;
const NOTABLE_MOVE = 4;
const notableCache = new WeakMap(); // bot -> { at, pos, list }
const stateNames = new WeakMap();   // registry -> Map stateId -> block name | null

function blockNameOfState(bot, sid) {
    const reg = bot.registry;
    let m = stateNames.get(reg);
    if (!m) { m = new Map(); stateNames.set(reg, m); }
    let n = m.get(sid);
    if (n === undefined) {
        n = reg?.blocksByStateId?.[sid]?.name ?? null;
        m.set(sid, n);
    }
    return n;
}

function scanNotableBlocks(bot, radius) {
    const o = bot.entity.position;
    const ox = Math.floor(o.x), oy = Math.floor(o.y), oz = Math.floor(o.z);
    const minY = bot.game?.minY ?? -64;
    const r2 = radius * radius;
    const found = new Map(); // name -> nearest squared distance
    const cx0 = (ox - radius) >> 4, cx1 = (ox + radius) >> 4;
    const cz0 = (oz - radius) >> 4, cz1 = (oz + radius) >> 4;
    for (let cx = cx0; cx <= cx1; cx++) {
        for (let cz = cz0; cz <= cz1; cz++) {
            const col = bot.world?.getColumn?.(cx, cz);
            if (!col?.sections) continue;
            const sy0 = Math.max(0, (oy - radius - minY) >> 4);
            const sy1 = Math.min(col.sections.length - 1, (oy + radius - minY) >> 4);
            for (let sy = sy0; sy <= sy1; sy++) {
                const sec = col.sections[sy];
                if (!sec?.data?.get) continue;
                const pal = sec.palette ?? sec.data.palette;
                if (Array.isArray(pal)) {
                    let any = false;
                    for (const sid of pal) {
                        const n = blockNameOfState(bot, sid);
                        if (n && NOTABLE_RE.test(n)) { any = true; break; }
                    }
                    if (!any) continue; // no notable block in this section
                }
                const baseY = minY + sy * 16;
                const x0 = Math.max(cx * 16, ox - radius), x1 = Math.min(cx * 16 + 15, ox + radius);
                const z0 = Math.max(cz * 16, oz - radius), z1 = Math.min(cz * 16 + 15, oz + radius);
                const y0 = Math.max(baseY, oy - radius), y1 = Math.min(baseY + 15, oy + radius);
                for (let y = y0; y <= y1; y++) {
                    const dy = y - oy;
                    for (let z = z0; z <= z1; z++) {
                        const dz = z - oz;
                        for (let x = x0; x <= x1; x++) {
                            const dx = x - ox;
                            const d2 = dx * dx + dy * dy + dz * dz;
                            if (d2 > r2) continue;
                            const sid = sec.data.get(((y - baseY) << 8) | ((z & 15) << 4) | (x & 15));
                            const n = blockNameOfState(bot, sid);
                            if (!n || !NOTABLE_RE.test(n)) continue;
                            const prev = found.get(n);
                            if (prev === undefined || prev > d2) found.set(n, d2);
                        }
                    }
                }
            }
        }
    }
    return [...found.entries()].sort((a, b) => a[1] - b[1]).map(e => e[0]);
}

export function getNearbyNotableBlocks(bot, radius = 16, now = Date.now()) {
    const pos = bot.entity?.position;
    if (!pos) return [];
    const c = notableCache.get(bot);
    if (c && now - c.at < NOTABLE_TTL_MS && c.pos.distanceTo(pos) <= NOTABLE_MOVE) return c.list;
    let list;
    try {
        list = scanNotableBlocks(bot, radius);
        // a chunk format without readable sections would silently find nothing: fall back
        if (!bot.world?.getColumn) throw new Error('no columns');
    } catch (err) {
        const names = [];
        for (const p of bot.findBlocks({ matching: b => NOTABLE_RE.test(b.name), maxDistance: radius, count: 512 })) {
            const n = bot.blockAt(p)?.name;
            if (n && !names.includes(n)) names.push(n);
        }
        list = names;
    }
    notableCache.set(bot, { at: now, pos: pos.clone(), list });
    return list;
}

export function getFullState(agent) {
    const bot = agent.bot;

    const pos = getPosition(bot);
    const position = {
        x: Number(pos.x.toFixed(2)),
        y: Number(pos.y.toFixed(2)),
        z: Number(pos.z.toFixed(2))
    };

    let weather = 'Clear';
    if (bot.thunderState > 0) weather = 'Thunderstorm';
    else if (bot.rainState > 0) weather = 'Rain';

    let timeLabel = 'Night';
    if (bot.time.timeOfDay < 6000) timeLabel = 'Morning';
    else if (bot.time.timeOfDay < 12000) timeLabel = 'Afternoon';

    const below = getBlockAtPosition(bot, 0, -1, 0).name;
    const legs = getBlockAtPosition(bot, 0, 0, 0).name;
    const head = getBlockAtPosition(bot, 0, 1, 0).name;

    let players = getNearbyPlayerNames(bot);
    let bots = serverProxy.getInGameAgents().filter(b => b !== agent.name);
    players = players.filter(p => !bots.includes(p));

    const helmet = bot.inventory.slots[5];
    const chestplate = bot.inventory.slots[6];
    const leggings = bot.inventory.slots[7];
    const boots = bot.inventory.slots[8];

    // Richer activity than a bare "Idle": a bot counts as idle (no action executing) even while
    // chatting, deciding its next move, or stopped. Surface those so the dashboard is meaningful.
    // thinking: a request to the model is out and its answer has not come. That can be while an action runs too
    const thinking = agent.prompting > 0;
    let activity;
    if (!agent.isIdle()) {
        activity = { current: agent.actions.currentActionLabel || 'Acting', kind: 'acting' };
    } else if (thinking) {
        activity = { current: 'Thinking', kind: 'thinking' };
    } else if (agent.self_prompter.isStopped()) {
        activity = { current: 'Stopped', kind: 'stopped' };   // self-prompter OFF: won't act on its own
    } else if (agent.self_prompter.isActive()) {
        activity = { current: 'Thinking', kind: 'thinking' }; // self-prompting between actions
    } else {
        activity = { current: 'Idle', kind: 'idle' };
    }


    // (mcp, T26) compact view of nearby dropped items and notable resource/utility blocks
    const droppedMap = new Map();
    for (const e of getNearbyEntities(bot, 16)) {
        if (e.name !== 'item' || !e.position) continue;
        const dropped = e.getDroppedItem?.();
        let itemName = dropped?.name ?? null;
        if (!itemName) {
            const meta = e.metadata?.find(m => m && typeof m === 'object' && typeof m.itemId === 'number');
            if (meta) itemName = bot.registry.items[meta.itemId]?.name ?? null;
        }
        if (!itemName) continue;
        const cnt = dropped?.count ?? 1;
        const prev = droppedMap.get(itemName);
        const posArr = [Math.round(e.position.x), Math.round(e.position.y), Math.round(e.position.z)];
        if (prev) prev.count += cnt;
        else droppedMap.set(itemName, { name: itemName, count: cnt, pos: posArr });
    }
    const droppedItems = [...droppedMap.values()].sort((a, b) => b.count - a.count).slice(0, 8);
    const notableBlocks = getNearbyNotableBlocks(bot, 16).slice(0, 10);

    const state = {
        name: agent.name,
        gameplay: {
            position,
            dimension: bot.game.dimension,
            gamemode: bot.game.gameMode,
            health: Math.round(bot.health),
            hunger: Math.round(bot.food),
            biome: getBiomeName(bot),
            weather,
            timeOfDay: bot.time.timeOfDay,
            timeLabel,
            lastDeath: (bot.lastDeath && !bot.lastDeath.recovered && Date.now() < bot.lastDeath.despawnAt) ? {
                pos: bot.lastDeath.pos,
                dimension: bot.lastDeath.dimension,
                secondsLeft: Math.max(0, Math.round((bot.lastDeath.despawnAt - Date.now()) / 1000)),
                items: bot.lastDeath.items
            } : null
        },
        action: {
            current: activity.current,
            kind: activity.kind,
            thinking,
            isIdle: agent.isIdle(),
            openWindow: bot.currentWindow ? String(bot.currentWindow.type ?? '') : null
        },
        surroundings: {
            below,
            legs,
            head,
            firstBlockAboveHead: getFirstBlockAboveHead(bot, null, 32),
            indoors: (() => {
                const roof = getFirstBlockAboveHead(bot, null, 12);
                if (!roof || roof === 'None' || /_leaves$/.test(roof)) return false;
                const f = bot.entity.position.floored();
                const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
                let walls = 0;
                for (const [dx, dz] of dirs) {
                    for (let d = 1; d <= 6; d++) {
                        const b = bot.blockAt(f.offset(dx * d, 1, dz * d));
                        if (b && b.boundingBox === 'block' && !/_leaves$/.test(b.name)) { walls++; break; }
                    }
                }
                return walls >= 2;
            })()
        },
        inventory: {
            counts: getInventoryCounts(bot),
            stacksUsed: bot.inventory.items().length,
            totalSlots: bot.inventory.slots.length,
            equipment: {
                helmet: helmet ? helmet.name : null,
                chestplate: chestplate ? chestplate.name : null,
                leggings: leggings ? leggings.name : null,
                boots: boots ? boots.name : null,
                mainHand: bot.heldItem ? bot.heldItem.name : null,
                offHand: bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')]?.name ?? null
            }
        },
        nearby: {
            humanPlayers: players,
            playerPositions: players.map(p => {
                const ent = bot.players?.[p]?.entity;
                if (!ent?.position) return null;
                const ep = ent.position;
                return {
                    name: p,
                    pos: [Math.round(ep.x), Math.round(ep.y), Math.round(ep.z)],
                    distance: Number(ep.distanceTo(bot.entity.position).toFixed(1)),
                };
            }).filter(Boolean),
            creativePlayers: players.filter(p => bot.players?.[p]?.gamemode === 1),
            botPlayers: bots,
            entityTypes: getNearbyEntityTypes(bot).filter(t => t !== 'player' && t !== 'item'),
            droppedItems,
            notableBlocks,
        },
        modes: {
            summary: bot.modes.getMiniDocs(),
            list: bot.modes.getList(),
        }
    };

    return state;
}