
import test from 'node:test';
import assert from 'node:assert/strict';
import { Brain } from '../../dist/brain/index.js';

const SPEC = [
    { name: 'goTo', params: [
        { name: 'target', type: 'Target', accepts: ['player', 'block_loc'] },
        { name: 'closeness', type: 'float', optional: true, domain: [0, null, '[)'] },
    ] },
    { name: 'collectBlocks', params: [
        { name: 'type', type: 'BlockName' },
        { name: 'num', type: 'int', domain: [1, null, '[)'] },
    ] },
    { name: 'givePlayer', params: [
        { name: 'player_name', type: 'string' },
        { name: 'items', type: 'ItemCounts' },
    ] },
    { name: 'glance', params: [{ name: 'player_name', type: 'string' }] },
    { name: 'dance', params: [] },
    { name: 'stop', params: [] },
    { name: 'say', params: [{ name: 'message', type: 'string' }] },
];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fakeBridge(inv = {}) {
    const cmds = [];
    return {
        agents: [{ name: 'Mateo', in_game: true }],
        states: { Mateo: {
            gameplay: { position: { x: 0, y: 64, z: 0 }, health: 20, hunger: 20 },
            action: { current: 'Idle', isIdle: true },
            inventory: { counts: { ...inv } },
            nearby: { humanPlayers: ['Alejo28mil'], creativePlayers: [], botPlayers: [], entityTypes: [], droppedItems: [], notableBlocks: [] },
        } },
        chat_listeners: [], event_listeners: [], cmds,
        async getCommands() { return SPEC; },
        async runCommand(agent, name, params) { cmds.push({ agent, name, params }); return { result: 'ok', error: null }; },
        async setMode() { return { ok: true }; },
    };
}
// replies: array consumed in order; a function gets the request and returns the reply
function mockFetch(replies) {
    const seen = [];
    let i = 0;
    const fn = async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const req = { system: body.messages[0].content, user: body.messages[1].content };
        seen.push(req);
        let reply = replies[Math.min(i++, replies.length - 1)];
        if (typeof reply === 'function') reply = reply(req);
        return { ok: true, status: 200, async json() { return { choices: [{ message: { content: JSON.stringify(reply) } }], usage: {} }; } };
    };
    fn.seen = seen;
    return fn;
}
const said = (bridge) => bridge.cmds.filter(c => c.name === 'say').map(c => c.params.message);
const chat = (text) => ({ kind: 'player_chat', from: 'Alejo28mil', text, channel: 'public', addressed: true });
const pickup = (items) => ({ type: 'bot_pickup', agent: 'Mateo', detail: { items } });
const isArrival = (req) => /just reached the player/.test(req.system);

test('T42: stray pickup with no recent chat and no goal is recorded silently, no reflex', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([{ say: 'aqui tienes', action: null, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, pickupDebounceMs: 20 });
    brain.onGameEvent(pickup({ dirt: 1 }));
    await sleep(80);
    assert.equal(fetch.seen.length, 0, 'no model call for a stray pickup');
    assert.equal(said(bridge).length, 0, 'nothing said');
    assert.ok(brain._bot('Mateo').history.some(h => /picked up: 1 dirt/.test(h)), 'pickup remembered');
    assert.match(brain._context('Mateo'), /picked up: 1 dirt/, 'pickup visible in context');
});

test('T42: pickup long after the last player chat is silent too', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([{ say: '', action: null, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, pickupDebounceMs: 20, pickupChatWindowMs: 60 });
    await brain.handle('Mateo', chat('hola mateo'));
    await sleep(120);
    const before = fetch.seen.length;
    brain.onGameEvent(pickup({ oak_log: 1 }));
    await sleep(80);
    assert.equal(fetch.seen.length, before);
});

test('T42: pickup shortly after the player talked wakes the brain, with context that it is not a request to return it', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([{ say: '', action: null, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, pickupDebounceMs: 20 });
    await brain.handle('Mateo', chat('te doy esto, guardalo'));
    brain.onGameEvent(pickup({ oak_log: 2 }));
    await sleep(80);
    const ev = fetch.seen.filter(r => /picked up: 2 oak_log/.test(r.user));
    assert.equal(ev.length, 1, 'pickup woke the brain');
    assert.match(ev[0].user, /not necessarily a gift or a request to give it back/);
});

test('T42: pickup while an active plan runs wakes the brain', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([{ say: '', action: null, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, pickupDebounceMs: 20 });
    brain._bot('Mateo').plan = { goal: 'bring dirt to Alejo28mil', order: 'traeme tierra', remaining: ['collectBlocks'] };
    brain.onGameEvent(pickup({ dirt: 3 }));
    await sleep(80);
    assert.equal(fetch.seen.filter(r => /picked up: 3 dirt/.test(r.user)).length, 1);
});

test('T42/T37: self-pickup during own collecting/crafting stays suppressed even with recent chat', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([{ say: '', action: null, plan: false }]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, pickupDebounceMs: 20, selfPickupCooldownMs: 150 });
    await brain.handle('Mateo', chat('hazme un horno'));
    const b = brain._bot('Mateo');
    b.building = true;
    brain.onGameEvent(pickup({ oak_log: 2 }));
    await sleep(60);
    b.building = false;
    await brain._fire('Mateo', { name: 'craftRecipe', params: { recipe_name: 'furnace', num: 1 } });
    brain.onGameEvent(pickup({ furnace: 1 }));
    await sleep(60);
    assert.equal(fetch.seen.filter(r => /picked up/.test(r.user)).length, 0);
});

test('T43: reflex "come" (goTo player, plan false) announces arrival with a model line after reaching the player', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([
        { say: 'Voy para alla!', action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, plan: false },
        (req) => isArrival(req) ? { say: 'Ya llegue, aqui estoy!', give: null } : { say: '', action: null },
    ]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false });
    await brain.handle('Mateo', chat('ven porfa'));
    await sleep(80);
    assert.ok(bridge.cmds.some(c => c.name === 'goTo'), 'went to the player');
    assert.deepEqual(said(bridge), ['Voy para alla!', 'Ya llegue, aqui estoy!']);
    assert.ok(bridge.cmds.some(c => c.name === 'glance' && c.params.player_name === 'Alejo28mil'), 'looked at the player');
});

test('T43: no arrival line when the goTo failed', async () => {
    const bridge = fakeBridge();
    const orig = bridge.runCommand;
    bridge.runCommand = async (a, n, p) => { const r = await orig(a, n, p); return n === 'goTo' ? { result: null, error: 'no path' } : r; };
    const fetch = mockFetch([
        { say: 'Voy!', action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, plan: false },
        (req) => isArrival(req) ? { say: 'llegue', give: null } : { say: '' },
    ]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false });
    await brain.handle('Mateo', chat('ven'));
    await sleep(80);
    assert.equal(fetch.seen.filter(isArrival).length, 0);
});

test('T43: bringing items - arrival hands them over (givePlayer) and speaks only after the handover', async () => {
    const bridge = fakeBridge({ dirt: 6 });
    const fetch = mockFetch([
        { say: 'Te llevo la tierra!', action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, plan: false },
        (req) => isArrival(req) ? { say: 'Aqui tienes tu tierra', give: { dirt: 6 } } : { say: '' },
    ]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false });
    await brain.handle('Mateo', chat('traeme la tierra'));
    await sleep(120);
    const names = bridge.cmds.map(c => c.name).filter(n => n !== 'glance');
    const give = bridge.cmds.find(c => c.name === 'givePlayer');
    assert.ok(give, 'givePlayer ran');
    assert.equal(give.params.player_name, 'Alejo28mil');
    assert.deepEqual(give.params.items, { dirt: 6 });
    assert.ok(names.indexOf('goTo') < names.indexOf('givePlayer'));
    const sayIdx = bridge.cmds.findIndex(c => c.name === 'say' && c.params.message === 'Aqui tienes tu tierra');
    assert.ok(sayIdx > bridge.cmds.indexOf(give), 'delivery line after givePlayer');
});

test('T43: plan step goTo player without its own say announces arrival; delivery plan runs goTo then givePlayer', async () => {
    const bridge = fakeBridge({ dirt: 6 });
    const fetch = mockFetch([
        { say: 'Voy por tierra', action: { name: 'collectBlocks', params: { type: 'dirt', num: 6 } }, plan: true },
        { goal: 'bring 6 dirt', steps: [
            { action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, say: '', max_seconds: 30 },
            { action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { dirt: 6 } } }, say: 'Listo, aqui esta', max_seconds: 20 },
        ], continue: false },
        { goal: 'bring 6 dirt', steps: [], continue: false },
        (req) => isArrival(req) ? { say: 'Ya llegue', give: null } : { say: '' },
    ]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false });
    await brain.handle('Mateo', chat('traeme 6 de tierra'));
    await sleep(1600);
    const seq = bridge.cmds.map(c => c.name).filter(n => n === 'goTo' || n === 'givePlayer');
    assert.deepEqual(seq, ['goTo', 'givePlayer']);
    assert.equal(fetch.seen.filter(isArrival).length, 0, 'no extra arrival chatter right before the handover');
    assert.ok(said(bridge).includes('Listo, aqui esta'));
});

test('T43: plan step goTo player with nothing after it and no say -> arrival notice', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch([
        { say: 'Voy', action: { name: 'dance', params: {} }, plan: true },
        { goal: 'come and dance', steps: [{ action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, say: '', max_seconds: 30 }], continue: false },
        (req) => isArrival(req) ? { say: 'Llegue!', give: null } : { say: '' },
    ]);
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false });
    await brain.handle('Mateo', chat('ven y baila'));
    await sleep(200);
    assert.ok(said(bridge).includes('Llegue!'), JSON.stringify(said(bridge)));
});
