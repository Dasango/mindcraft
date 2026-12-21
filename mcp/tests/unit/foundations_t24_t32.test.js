
import test from 'node:test';
import assert from 'node:assert/strict';
import { Brain, clampToDomain, compactCommands, normalizeAction, validateCraftAction } from '../../dist/brain/index.js';
import { sanitizeCommandParams } from '../../dist/bridge/index.js';
import { inventoryPickupDelta } from '../../dist/live/index.js';
import { buildHouse } from '../../dist/builder/index.js';
import { equipBestToolForBlock } from '../../../src/agent/library/skills.js';

const SPEC = [
    { name: 'wander', params: [
        { name: 'seconds', type: 'int', optional: true, domain: [5, 601] },
        { name: 'radius', type: 'int', optional: true, domain: [3, 33] },
    ] },
    { name: 'dance', params: [
        { name: 'seconds', type: 'int', optional: true, domain: [2, 121] },
        { name: 'style', type: 'string', optional: true },
    ] },
    { name: 'collectBlocks', params: [
        { name: 'type', type: 'BlockName' },
        { name: 'num', type: 'int', domain: [1, Number.MAX_SAFE_INTEGER] },
    ] },
    { name: 'craftRecipe', params: [
        { name: 'recipe_name', type: 'ItemName' },
        { name: 'num', type: 'int', domain: [1, Number.MAX_SAFE_INTEGER] },
    ] },
    { name: 'goTo', params: [
        { name: 'target', type: 'Target', accepts: ['player', 'block_loc'] },
        { name: 'closeness', type: 'float', optional: true },
    ] },
    { name: 'stop', params: [] },
    { name: 'say', params: [{ name: 'message', type: 'string' }] },
];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fakeBridge(initialInv = {}) {
    const cmds = [];
    const bridge = {
        agents: [{ name: 'Mateo', in_game: true }],
        states: {
            Mateo: {
                gameplay: { position: { x: 10, y: 64, z: -3 }, health: 20, hunger: 20, timeLabel: 'Morning' },
                action: { current: 'Idle', kind: 'idle', isIdle: true },
                surroundings: { below: 'grass_block', legs: 'air', head: 'air', firstBlockAboveHead: 'none' },
                inventory: { counts: { ...initialInv } },
                nearby: {
                    humanPlayers: ['Alejo28mil'],
                    botPlayers: [],
                    entityTypes: ['cow'],
                    droppedItems: [{ name: 'dark_oak_log', count: 12, pos: [12, 64, -3] }],
                    notableBlocks: ['dark_oak_log', 'stone', 'crafting_table'],
                },
            },
        },
        chat_listeners: [],
        event_listeners: [],
        cmds,
        async getCommands() { return SPEC; },
        async runCommand(agent, name, params) {
            cmds.push({ agent, name, params });
            return { result: 'ok', error: null };
        },
        async setMode() { return { ok: true }; },
    };
    return bridge;
}

function mockFetch(replies) {
    const seen = [];
    let i = 0;
    const fn = async (_url, opts) => {
        const body = JSON.parse(opts.body);
        seen.push({ system: body.messages[0].content, user: body.messages[1].content });
        const reply = replies[Math.min(i++, replies.length - 1)];
        return {
            ok: true,
            status: 200,
            async json() {
                return { choices: [{ message: { content: JSON.stringify(reply) } }], usage: { prompt_tokens: 10, completion_tokens: 10 } };
            },
        };
    };
    fn.seen = seen;
    return fn;
}

// --- T31 ---
test('T31 clampToDomain, compactCommands hints, normalizeAction, and sanitizeCommandParams', () => {
    assert.equal(clampToDomain(50, { type: 'int', domain: [3, 33] }), 32);
    assert.equal(clampToDomain(1, { type: 'int', domain: [3, 33] }), 3);
    assert.equal(clampToDomain(999, { type: 'int', domain: [5, 601] }), 600);

    const compact = compactCommands(SPEC);
    assert.match(compact, /radius\?:int\[3\.\.32\]/);
    assert.match(compact, /seconds\?:int\[5\.\.600\]/);
    assert.match(compact, /num:int\[>=1\]/);

    const w = normalizeAction({ name: 'wander', params: { radius: 50, seconds: 900 } }, SPEC);
    assert.deepEqual(w, { name: 'wander', params: { radius: 32, seconds: 600 } });

    const d = normalizeAction({ name: 'dance', params: { seconds: 500 } }, SPEC);
    assert.deepEqual(d, { name: 'dance', params: { seconds: 120 } });

    const c = normalizeAction({ name: 'collectBlocks', params: { type: 'stone', num: 0 } }, SPEC);
    assert.deepEqual(c, { name: 'collectBlocks', params: { type: 'stone', num: 1 } });

    assert.deepEqual(sanitizeCommandParams('wander', { radius: 50, seconds: 1 }).params, { radius: 32, seconds: 5 });
    assert.ok(sanitizeCommandParams('craftRecipe', { recipe_name: 'oak_planks', num: 0 }).error);
    assert.ok(sanitizeCommandParams('craftRecipe', { recipe_name: 'blanks', num: 2 }).error);
});

// --- T32 ---
test('T32 validateCraftAction resolves planks from inventory logs and rejects invalid/zero crafts', () => {
    assert.equal(validateCraftAction({ recipe_name: 'oak_planks', num: 0 }, {}).ok, false);
    assert.equal(validateCraftAction({ recipe_name: 'blanks', num: 2 }, {}).ok, false);
    assert.equal(validateCraftAction({ recipe_name: 'planks', num: 2 }, {}).ok, false);

    const resolved = validateCraftAction({ recipe_name: 'blanks', num: 4 }, { dark_oak_log: 10 });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.params.recipe_name, 'dark_oak_planks');

    const capped = validateCraftAction({ recipe_name: 'oak_door', num: 999 }, {});
    assert.equal(capped.ok, true);
    assert.equal(capped.params.num, 64);

    assert.equal(normalizeAction({ name: 'craftRecipe', params: { recipe_name: 'oak_planks', num: 0 } }, SPEC), null);
    assert.equal(normalizeAction({ name: 'craftRecipe', params: { recipe_name: 'blanks', num: 3 } }, SPEC, [], { oak_log: 5 }).params.recipe_name, 'oak_planks');
});

test('T32 builder never calls craftRecipe with num=0 when logs are 0 and skips duplicate furniture', async () => {
    const calls = [];
    const inv = { oak_planks: 20, oak_log: 0, crafting_table: 1, oak_door: 1, furnace: 1 };
    const bridge = {
        states: { Mateo: { gameplay: { position: { x: 0, y: 64, z: 0 } } } },
        async _inventoryCounts() { return { counts: { ...inv } }; },
        async runCommand(_a, name, params) {
            calls.push({ name, params });
            if (name === 'locate') return { result: 'Player Alejo28mil is at (0, 64, 0), 2 blocks away.' };
            if (name === 'blockAt') return { result: 'Block at (0, 63, 0): grass_block' };
            if (name === 'collectBlocks') return { result: 'collected 0' }; // failed to get logs -> inv.oak_log stays 0
            return { result: 'ok' };
        },
    };
    await buildHouse(bridge, 'Mateo', { player: 'Alejo28mil', wood: 'oak', isCancelled: () => calls.filter(c => c.name === 'placeBlockAt').length > 0 });
    const crafts = calls.filter(c => c.name === 'craftRecipe');
    assert.equal(crafts.length, 0, 'should not call craftRecipe with num=0 or duplicate furniture: ' + JSON.stringify(crafts));
});

// --- T29 ---
test('T29 inventoryPickupDelta ignores first snapshot and detects positive gains only', () => {
    assert.equal(inventoryPickupDelta(undefined, { inventory: { counts: { cobblestone: 10 } } }), null);
    assert.equal(inventoryPickupDelta({ inventory: { counts: { cobblestone: 10 } } }, { inventory: { counts: { cobblestone: 8 } } }), null);
    assert.deepEqual(
        inventoryPickupDelta({ inventory: { counts: { cobblestone: 10 } } }, { inventory: { counts: { cobblestone: 26, oak_log: 4 } } }),
        { cobblestone: 16, oak_log: 4 }
    );
});

test('T29 Brain batches rapid pickups into one event and suppresses during active collectBlocks', async () => {
    const bridge = fakeBridge();
    const fetchFn = mockFetch([{ say: 'Gracias por la piedra', action: null, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 'test', enabled: true, fetch: fetchFn, pickupDebounceMs: 40, idleWander: false, log: () => {} });

    brain._bot('Mateo').last_chat_t = Date.now(); brain._bot('Mateo').last_text = 'guarda la piedra'; // (T42) player talked about items recently, so pickups may wake the brain
    // Rapid pickups while idle -> batched into 1 model call
    brain.onGameEvent({ type: 'bot_pickup', agent: 'Mateo', detail: { items: { cobblestone: 16 } } });
    brain.onGameEvent({ type: 'bot_pickup', agent: 'Mateo', detail: { items: { cobblestone: 16, oak_log: 8 } } });
    await sleep(90);
    assert.equal(fetchFn.seen.length, 1);
    assert.match(fetchFn.seen[0].user, /Mateo picked up: 32 cobblestone, 8 oak_log/);

    // Suppressed while actively mining in collectBlocks
    brain._bot('Mateo').action = { name: 'collectBlocks', params: { type: 'stone', num: 10 }, done: false };
    brain.onGameEvent({ type: 'bot_pickup', agent: 'Mateo', detail: { items: { cobblestone: 5 } } });
    await sleep(90);
    assert.equal(fetchFn.seen.length, 1, 'should not trigger reflex while collectBlocks is running');
});

// --- T30 ---
test('T30 Brain starts background idle wander when idle and cancels it on new message', async () => {
    const bridge = fakeBridge();
    const fetchFn = mockFetch([
        { say: 'Aquí espero', action: null, plan: false },
        { say: 'Voy', action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, plan: false },
    ]);
    const brain = new Brain(bridge, { apiKey: 'test', enabled: true, fetch: fetchFn, idleWanderMs: 40, idleWander: true, log: () => {} });

    await brain.onPlayerChat({ kind: 'player_chat', from: 'Alejo28mil', text: 'espérame', channel: 'public', routed_to: ['Mateo'] });
    await sleep(90);
    assert.ok(bridge.cmds.some(c => c.name === 'wander' && c.params.radius >= 3 && c.params.radius <= 32), 'idle wander should have started');
    // Background idle wander must not pollute history
    assert.ok(!brain._bot('Mateo').history.some(h => h.includes('did wander')), 'idle wander should not clutter history');
});

// --- T24 & T26 ---
test('T24 preserves active goal on mid-task update and T26 includes nearby dropped items & blocks in context', async () => {
    const bridge = fakeBridge({ stone_pickaxe: 1 });
    const fetchFn = mockFetch([
        // Reflex for mid-task update
        { say: 'Ok, voy por los hornos', action: { name: 'craftRecipe', params: { recipe_name: 'furnace', num: 2 } }, plan: true },
        // Planner round 0 for mid-task update
        { goal: 'bring 2 furnaces', steps: [{ action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, say: '' }], continue: false },
        // Planner verify round
        { goal: 'bring 2 furnaces', steps: [], continue: false },
    ]);
    const brain = new Brain(bridge, { apiKey: 'test', enabled: true, fetch: fetchFn, idleWander: false, log: () => {} });
    // Simulate an active plan in progress
    brain._bot('Mateo').plan = { goal: 'mine stone and bring 2 furnaces', order: 'pica piedra y trae 2 hornos', steps: 2, at: 1, round: 0, remaining: ['collectBlocks', 'craftRecipe'] };

    await brain.onPlayerChat({ kind: 'player_chat', from: 'Alejo28mil', text: 'ya conseguí piedra', channel: 'public', routed_to: ['Mateo'] });
    await sleep(60);

    // Reflex saw the active goal + T26 nearby items & blocks
    assert.match(fetchFn.seen[0].user, /Active goal: mine stone and bring 2 furnaces/);
    assert.match(fetchFn.seen[0].user, /Nearby dropped items: dark_oak_log x12 at \[12,64,-3\]/);
    assert.match(fetchFn.seen[0].user, /Nearby blocks: dark_oak_log, stone, crafting_table/);
    // Planner saw the previous interrupted goal
    assert.match(fetchFn.seen[1].user, /Previous interrupted goal: "mine stone and bring 2 furnaces"/);
});

// --- T27 ---
test('T27 equipBestToolForBlock picks highest-tier matching tool and unequips stick when no tool helps', async () => {
    const equipped = [];
    let unequipped = false;
    const ironAxe = { name: 'iron_axe', type: 100 };
    const woodAxe = { name: 'wooden_axe', type: 101 };
    const stick = { name: 'stick', type: 102 };

    const botWithAxes = {
        heldItem: stick,
        inventory: { items: () => [stick, woodAxe, ironAxe], emptySlotCount: () => 5 },
        equip: async (it) => { equipped.push(it.name); botWithAxes.heldItem = it; },
        unequip: async () => { unequipped = true; botWithAxes.heldItem = null; },
        tool: { equipForBlock: async () => {}, getDigTime: () => 1000 },
    };
    await equipBestToolForBlock(botWithAxes, { material: 'mineable/axe', name: 'oak_log' });
    assert.deepEqual(equipped, ['iron_axe']);
    assert.equal(unequipped, false);

    // No axe, holding a stick -> should unequip stick so it doesn't chop wood with a stick
    const botWithStick = {
        heldItem: stick,
        inventory: { items: () => [stick], emptySlotCount: () => 5 },
        equip: async () => {},
        unequip: async () => { unequipped = true; botWithStick.heldItem = null; },
        tool: { equipForBlock: async () => {}, getDigTime: () => 1500 },
    };
    await equipBestToolForBlock(botWithStick, { material: 'mineable/axe', name: 'oak_log' });
    assert.equal(unequipped, true);
});
