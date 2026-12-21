
import test from 'node:test';
import assert from 'node:assert/strict';
import { Brain, clampToDomain, normalizeAction } from '../../dist/brain/index.js';
import { sanitizeCommandParams } from '../../dist/bridge/index.js';
import { parseGameEventLine } from '../../dist/live/index.js';
import { attackEntity } from '../../../src/agent/library/skills.js';

const SPEC = [
    { name: 'goTo', params: [
        { name: 'target', type: 'Target', accepts: ['player', 'block_loc'] },
        { name: 'closeness', type: 'float', optional: true, domain: [0, null, '[)'] }, // JSON-serialized Infinity -> null
    ] },
    { name: 'collectBlocks', params: [
        { name: 'type', type: 'BlockName' },
        { name: 'num', type: 'int', domain: [1, null, '[)'] },
    ] },
    { name: 'craftRecipe', params: [
        { name: 'recipe_name', type: 'ItemName' },
        { name: 'num', type: 'int', domain: [1, null, '[)'] },
    ] },
    { name: 'placeHere', params: [{ name: 'type', type: 'BlockName' }] },
    { name: 'stop', params: [] },
    { name: 'say', params: [{ name: 'message', type: 'string' }] },
];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fakeBridge(inv = {}, extraNearby = {}) {
    const cmds = [];
    return {
        agents: [{ name: 'Mateo', in_game: true }],
        states: {
            Mateo: {
                gameplay: { position: { x: 0, y: 64, z: 0 }, health: 20, hunger: 20, timeLabel: 'Morning' },
                action: { current: 'Idle', kind: 'idle', isIdle: true },
                surroundings: { below: 'grass_block', legs: 'air', head: 'air', firstBlockAboveHead: 'none' },
                inventory: { counts: { ...inv } },
                nearby: {
                    humanPlayers: ['Alejo28mil'],
                    creativePlayers: [],
                    botPlayers: [],
                    entityTypes: [],
                    droppedItems: [],
                    notableBlocks: [],
                    ...extraNearby,
                },
            },
        },
        chat_listeners: [],
        event_listeners: [],
        cmds,
        async getCommands() { return SPEC; },
        async runCommand(agent, name, params) {
            cmds.push({ agent, name, params });
            if (name === 'placeHere' && params?.type === 'fail_block') return { result: null, error: 'Cannot place block' };
            return { result: 'ok', error: null };
        },
        async setMode() { return { ok: true }; },
    };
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

test('T35: clampToDomain handles JSON null (Infinity) without clamping to negative, and clamps negative closeness to 0', () => {
    assert.equal(clampToDomain(2.5, { type: 'float', domain: [0, null, '[)'] }), 2.5);
    assert.equal(clampToDomain(-0.001, { type: 'float', domain: [0, null, '[)'] }), 0);
    const norm = normalizeAction({ name: 'goTo', params: { target: { player: 'Alejo28mil' }, closeness: -0.001 } }, SPEC, ['Alejo28mil']);
    assert.equal(norm.params.closeness, 0);
    const san = sanitizeCommandParams('goTo', { target: { player: 'Alejo28mil' }, closeness: -0.001 });
    assert.equal(san.params.closeness, 0);
});

test('T36: stop action clears active plan/building and sends stop command', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([{ say: 'Vale, paro.', action: { name: 'stop', params: {} }, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 'test', fetch, idleWander: false });
    const b = brain._bot('Mateo');
    b.plan = { goal: 'Gather wood', order: 'get wood', steps: 2, at: 1, remaining: ['collectBlocks'] };
    b.building = true;
    await brain.handle('Mateo', { kind: 'player_chat', from: 'Alejo28mil', text: 'ya para', channel: 'public', addressed: true });
    assert.equal(b.plan, null);
    assert.equal(b.building, false);
    assert.ok(bridge.cmds.some(c => c.name === 'stop'));
});

test('T37: self-pickup suppressed during active buildHouse and post-craft cooldown, fires when idle', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([{ say: 'Gracias!', action: null, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 'test', enabled: true, fetch, idleWander: false, pickupDebounceMs: 30, selfPickupCooldownMs: 120 });

    // During active build
    const b = brain._bot('Mateo');
    b.building = true;
    brain.onGameEvent({ type: 'bot_pickup', agent: 'Mateo', detail: { items: { oak_log: 2 } } });
    await sleep(60);
    assert.equal(fetch.seen.length, 0, 'pickup during building must be suppressed');

    // Immediately after craftRecipe (within cooldown)
    b.building = false;
    await brain._fire('Mateo', { name: 'craftRecipe', params: { recipe_name: 'furnace', num: 1 } });
    brain.onGameEvent({ type: 'bot_pickup', agent: 'Mateo', detail: { items: { furnace: 1 } } });
    await sleep(60);
    assert.equal(fetch.seen.length, 0, 'pickup during post-craft cooldown must be suppressed');

    // After cooldown expires (idle), player-thrown item fires reflex
    await sleep(100);
    brain.onGameEvent({ type: 'bot_pickup', agent: 'Mateo', detail: { items: { cobblestone: 16 } } });
    await sleep(70);
    // (T42) idle with no recent player chat and no goal: recorded, but no reflex
    assert.equal(fetch.seen.length, 0, 'stray pickup while idle is recorded silently (T42)');
    assert.ok(brain._bot('Mateo').history.some(h => /16 cobblestone/.test(h)), 'pickup is remembered');
    brain._bot('Mateo').last_chat_t = Date.now(); brain._bot('Mateo').last_text = 'guardame el cobblestone'; // player talked about items just now -> the pickup matters
    delete brain._event_last['pickup|Mateo']; // skip the 2.5 s pickup reaction throttle
    brain.onGameEvent({ type: 'bot_pickup', agent: 'Mateo', detail: { items: { cobblestone: 16 } } });
    await sleep(70);
    assert.equal(fetch.seen.length, 1, 'pickup after recent player chat fires reflex');
    assert.match(fetch.seen[0].user, /16 cobblestone/);
});

test('T38: _context exposes >8 inventory items and planner does not speak step.say on failed action', async () => {
    const bigInv = {};
    for (let i = 1; i <= 12; i++) bigInv['item_' + i] = 20 - i;
    bigInv.cobblestone = 3;
    const bridge = fakeBridge(bigInv);
    const fetch = mockFetch([
        { say: 'Voy a ponerlo.', action: null, plan: true },
        { goal: 'Place block', steps: [{ action: { name: 'placeHere', params: { type: 'fail_block' } }, say: 'Ya lo puse!', max_seconds: 5 }], continue: false },
        { goal: 'Done', steps: [], continue: false },
    ]);
    const brain = new Brain(bridge, { apiKey: 'test', fetch, idleWander: false });
    const ctx = brain._context('Mateo');
    assert.match(ctx, /cobblestone x3/, 'inventory beyond 8 items must be visible in context');

    await brain.handle('Mateo', { kind: 'player_chat', from: 'Alejo28mil', text: 'pon el bloque', channel: 'public', addressed: true });
    await sleep(60);
    const saidLines = bridge.cmds.filter(c => c.name === 'say').map(c => c.params.message);
    assert.ok(!saidLines.includes('Ya lo puse!'), 'planner must not say completion line when action errored');
});

test('T40: Creative mode parsed, shown in context/hurt event, and attackEntity aborts immediately', async () => {
    const parsed = parseGameEventLine('Mateo game-event hurt Alejo28mil : health 18 at 0.0,64.0,0.0 from 1.0,64.0,0.0 creative');
    assert.equal(parsed.creative, true);

    const bridge = fakeBridge({}, { creativePlayers: ['Alejo28mil'] });
    const fetch = mockFetch([{ say: 'Oye, estás en creativo!', action: null, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 'test', fetch, idleWander: false });
    const ctx = brain._context('Mateo');
    assert.match(ctx, /Alejo28mil \(creative\)/);

    const fakeBot = {
        output: '',
        players: { Alejo28mil: { gamemode: 1 } },
        inventory: { items: () => [] },
    };
    const res = await attackEntity(fakeBot, { type: 'player', username: 'Alejo28mil', position: { x: 1, y: 64, z: 0 } }, true);
    assert.equal(res, false);
    assert.match(fakeBot.output, /Creative mode/i);
});
