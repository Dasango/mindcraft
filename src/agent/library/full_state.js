import { 
    getPosition,
    getBiomeName,
    getNearbyPlayerNames,
    getInventoryCounts,
    getNearbyEntityTypes,
    getNearbyEntities,
    getNearbyBlockTypes,
    getBlockAtPosition,
    getFirstBlockAboveHead
} from "./world.js";
import { serverProxy } from '../mindserver_proxy.js';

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
    const NOTABLE_RE = /(_log|_ore|^stone$|^cobblestone$|^deepslate$|^crafting_table$|^furnace$|^chest$|^coal_block$)/;
    const notableBlocks = getNearbyBlockTypes(bot, 16).filter(b => NOTABLE_RE.test(b)).slice(0, 10);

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
            timeLabel
        },
        action: {
            current: activity.current,
            kind: activity.kind,
            thinking,
            isIdle: agent.isIdle()
        },
        surroundings: {
            below,
            legs,
            head,
            firstBlockAboveHead: getFirstBlockAboveHead(bot, null, 32)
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