
import test from 'node:test';
import assert from 'node:assert/strict';
import { Brain, restoreBrainMemory } from '../../brain.js';

const SPEC = [
    { name: 'goTo', params: [{ name: 'target', type: 'Target', accepts: ['player', 'block_loc'] }, { name: 'closeness', type: 'float', optional: true, domain: [0, null, '[)'] }] },
    { name: 'collectBlocks', params: [{ name: 'type', type: 'BlockName' }, { name: 'num', type: 'int', domain: [1, null, '[)'] }] },
    { name: 'givePlayer', params: [{ name: 'player_name', type: 'string' }, { name: 'items', type: 'ItemCounts' }] },
    { name: 'glance', params: [{ name: 'player_name', type: 'string' }] },
    { name: 'dance', params: [{ name: 'seconds', type: 'float', optional: true }, { name: 'style', type: 'string', optional: true }] },
    { name: 'stop', params: [] },
    { name: 'say', params: [{ name: 'message', type: 'string' }] },
];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function clock(start = 1_000_000) { let t = start; const now = () => t; now.advance = (ms) => { t += ms; }; return now; }

function fakeBridge(inv = {}, store = null) {
    const cmds = [];
    return {
        agents: [{ name: 'Mateo', in_game: true }],
        states: { Mateo: {
            gameplay: { position: { x: 0, y: 64, z: 0 }, health: 20, hunger: 20 },
            action: { current: 'Idle', isIdle: true },
            inventory: { counts: { ...inv } },
            nearby: { humanPlayers: ['Alejo28mil'], creativePlayers: [], botPlayers: [], entityTypes: [], droppedItems: [], notableBlocks: [] },
        } },
        chat_listeners: [], event_listeners: [], cmds, store,
        async getCommands() { return SPEC; },
        async runCommand(agent, name, params) {
            cmds.push({ agent, name, params });
            if (name === 'givePlayer') return { result: 'Discarded 1 sand. ' + params.player_name + ' received sand.', error: null };
            return { result: 'ok', error: null };
        },
        async setMode() { return { ok: true }; },
    };
}
function mockFetch(handler) {
    const seen = [];
    const fn = async (_url, opts) => {
        const body = JSON.parse(opts.body);
        const req = { system: body.messages[0].content, user: body.messages[1].content };
        req.isPlanner = /You plan multi-step/.test(req.system);
        req.isArrival = /just reached the player/.test(req.system);
        seen.push(req);
        const reply = handler(req, seen.length - 1);
        return { ok: true, status: 200, async json() { return { choices: [{ message: { content: JSON.stringify(reply) } }], usage: {} }; } };
    };
    fn.seen = seen;
    return fn;
}
const chat = (text) => ({ kind: 'player_chat', from: 'Alejo28mil', text, channel: 'public', addressed: true });
const hurt = () => ({ type: 'game_hurt', agent: 'Mateo', detail: { source: 'game', by: 'Alejo28mil', health: 19, creative: true } });
const count = (bridge, name) => bridge.cmds.filter(c => c.name === name).length;
const isHurtReq = (r) => /GAME EVENT, not chat: Mateo was hit/.test(r.user);

// Live log 19:13-19:15: delivery plan round 0 gave sand, the VERIFY round re-planned collect+goTo+give -> second handover.
test('T44: verify round after a successful handover does not deliver the same items again', async () => {
    const bridge = fakeBridge({ sand: 1 });
    let plannerCalls = 0;
    const fetch = mockFetch((req) => {
        if (req.isArrival) return { say: 'llegue', give: null };
        if (req.isPlanner) {
            plannerCalls++;
            if (plannerCalls === 1) return { goal: 'Give one sand block to Alejo28mil', steps: [
                { action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, say: '', max_seconds: 30 },
                { action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } }, say: 'Aqui tienes', max_seconds: 10 }], continue: false };
            return { goal: 'Give one sand block to Alejo28mil', steps: [
                { action: { name: 'collectBlocks', params: { type: 'sand', num: 1 } }, say: '', max_seconds: 30 },
                { action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, say: '', max_seconds: 30 },
                { action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } }, say: 'Aqui tienes otra vez', max_seconds: 30 }], continue: false };
        }
        return { say: 'Voy por arena', action: { name: 'collectBlocks', params: { type: 'sand', num: 1 } }, plan: true };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {} });
    await brain.handle('Mateo', chat('dame un bloque de arena'));
    await sleep(1800);
    assert.ok(plannerCalls >= 2, 'verify round ran');
    assert.equal(count(bridge, 'givePlayer'), 1, 'sand handed over exactly once');
    const b = brain._bot('Mateo');
    assert.equal(b.plan, null);
    assert.equal(b.prev_plan, null, 'completed plan leaves no resumable prev_plan');
    assert.ok(b.facts.some(f => /gave 1 sand to Alejo28mil/.test(f.text)), 'delivery recorded as notable fact');
});

test('T44: after a completed delivery, a hit does not restart collecting/delivering', async () => {
    const bridge = fakeBridge({ sand: 1 });
    const fetch = mockFetch((req) => {
        if (req.isArrival) return { say: 'llegue', give: { sand: 1 } };
        if (isHurtReq(req)) return { say: 'Claro! Voy a buscarte un poco de arena.', action: { name: 'collectBlocks', params: { type: 'sand', num: 1 } }, plan: true };
        if (req.isPlanner) return { goal: 'Collect sand and give it', steps: [{ action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } } }], continue: false };
        return { say: 'Aqui tienes', action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } }, plan: false };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {} });
    await brain.handle('Mateo', chat('dame otro'));
    await sleep(100);
    assert.equal(count(bridge, 'givePlayer'), 1);
    const collects = count(bridge, 'collectBlocks');
    brain.onGameEvent(hurt());
    await sleep(900);
    assert.equal(count(bridge, 'collectBlocks'), collects, 'hit did not start collecting sand again');
    assert.equal(count(bridge, 'givePlayer'), 1, 'hit did not deliver again');
    const hurtReq = fetch.seen.find(isHurtReq);
    assert.match(hurtReq.user, /Active goal: none\./);
    assert.match(hurtReq.user, /Past completed facts .*gave 1 sand to Alejo28mil/);
});

test('T44: a NEW player request after a delivery is still carried out (guard only applies to events)', async () => {
    const bridge = fakeBridge({ sand: 2 });
    const fetch = mockFetch((req) => {
        if (req.isArrival) return { say: 'x', give: null };
        return { say: 'Aqui tienes', action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } }, plan: false };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {} });
    await brain.handle('Mateo', chat('dame arena'));
    await brain.handle('Mateo', chat('dame otro'));
    assert.equal(count(bridge, 'givePlayer'), 2);
});

test('T44: finished dance is not resumed by a hit right after, nor 20 minutes later; dance not in notable memory', async () => {
    const now = clock();
    const bridge = fakeBridge();
    const fetch = mockFetch((req) => {
        if (isHurtReq(req)) return { say: 'Claro, voy a seguir bailando', action: { name: 'dance', params: { seconds: 10, style: 'shift' } }, plan: false };
        return { say: 'Claro, ahi va!', action: { name: 'dance', params: { seconds: 10, style: 'shift' } }, plan: false };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {}, now });
    await brain.handle('Mateo', chat('baila'));
    await sleep(30);
    assert.equal(count(bridge, 'dance'), 1);
    now.advance(20_000);
    brain.onGameEvent(hurt());
    await sleep(900);
    assert.equal(count(bridge, 'dance'), 1, 'hit right after finishing does not restart the dance');
    now.advance(20 * 60_000);
    delete brain._event_last['react|game_hurt|Mateo|Alejo28mil'];
    brain.onGameEvent(hurt());
    await sleep(900);
    assert.equal(count(bridge, 'dance'), 1, 'hit 20 minutes later does not restart the dance');
    const b = brain._bot('Mateo');
    assert.ok(!b.facts.some(f => /dance|bail/i.test(f.text)), 'ephemeral dance not stored as notable fact');
});

test('T44: stale chat/actions age out of the active context, with ages shown while fresh', async () => {
    const now = clock();
    const bridge = fakeBridge();
    const fetch = mockFetch(() => ({ say: '', action: null, plan: false }));
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {}, now });
    await brain.handle('Mateo', chat('baila'));
    brain._remember('Mateo', 'did dance {"seconds":10} -> done');
    let ctx = brain._context('Mateo');
    assert.match(ctx, /baila \(\d+s ago\)/, 'fresh chat shows its age');
    now.advance(80_000);
    ctx = brain._context('Mateo');
    assert.doesNotMatch(ctx, /did dance/, 'ephemeral dance line forgotten after ~75 s');
    assert.match(ctx, /baila/, 'chat still fresh at 80 s');
    now.advance(20 * 60_000);
    brain._remember('Mateo', 'EVENT: Mateo was hit by Alejo28mil');
    ctx = brain._context('Mateo');
    assert.doesNotMatch(ctx, /baila/, '20-minute-old request gone from recent chat');
    assert.match(ctx, /Active goal: none\./);
});

test('T44: important completed facts survive past the short-term chat TTL', async () => {
    const now = clock();
    const bridge = fakeBridge({ diamond: 1 });
    const fetch = mockFetch((req) => req.isArrival ? { say: '', give: null } : ({ say: 'Toma', action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { diamond: 1 } } }, plan: false }));
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {}, now });
    await brain.handle('Mateo', chat('dame un diamante'));
    now.advance(30 * 60_000);
    const ctx = brain._context('Mateo');
    assert.doesNotMatch(ctx, /dame un diamante/);
    assert.match(ctx, /Past completed facts \(already done, do NOT repeat unless asked again\): gave 1 diamond to Alejo28mil \(30m ago\)/);
});

test('T44: persisted memory keeps timestamps and facts; old untimestamped saved lines are treated as forgotten', async () => {
    const saved = { meta: { brain: { history: ['Alejo28mil (public): baila', 'did dance {} -> done'], last_goal: null, saved_at: new Date(Date.now() - 3600_000).toISOString() } } };
    const r = restoreBrainMemory(saved);
    assert.deepEqual(r.history_t, []);
    const bridge = fakeBridge({}, { get: () => saved });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch: mockFetch(() => ({})), idleWander: false, log: () => {} });
    assert.doesNotMatch(brain._context('Mateo'), /baila/);

    const t = Date.now();
    const saved2 = { meta: { brain: { history: ['Alejo28mil (public): hola'], history_t: [t], facts: [{ t, text: 'gave 1 diamond to Alejo28mil' }] } } };
    const brain2 = new Brain(fakeBridge({}, { get: () => saved2 }), { apiKey: 't', enabled: true, fetch: mockFetch(() => ({})), idleWander: false, log: () => {} });
    const ctx = brain2._context('Mateo');
    assert.match(ctx, /hola/);
    assert.match(ctx, /gave 1 diamond to Alejo28mil/);
});

test('T44: an interrupted in-progress plan is shown as interrupted only while fresh; stale prev_plan expires', async () => {
    const now = clock();
    const brain = new Brain(fakeBridge(), { apiKey: 't', enabled: true, fetch: mockFetch(() => ({})), idleWander: false, log: () => {}, now });
    const b = brain._bot('Mateo');
    b.prev_plan = { goal: 'bring wood', order: 'traeme madera', remaining: ['collectBlocks', 'givePlayer'], interrupted_at: now() };
    assert.match(brain._context('Mateo'), /Active goal: bring wood .*\(interrupted\)/);
    now.advance(3 * 60_000);
    assert.match(brain._context('Mateo'), /Active goal: none\./);
});

const said = (bridge) => bridge.cmds.filter(c => c.name === 'say').map(c => c.params.message);
const died = () => ({ type: 'game_died', agent: 'Mateo', detail: { source: 'game', message: 'Mateo was slain by Alejo28mil' } });
const isDiedReq = (r) => /GAME EVENT, not chat: Mateo died/.test(r.user);
const isRepair = (r) => /wrongly answered\/repeated an earlier request/.test(r.user);

// Live log 19:35:30-19:36:31
test('MM-9: after a delivered sand, a hit reacts to the hit: phantom "Claro, voy por ella" is replaced by a model reaction', async () => {
    const bridge = fakeBridge({ sand: 1 });
    const fetch = mockFetch((req) => {
        if (req.isArrival) return { say: '', give: null };
        if (isRepair(req)) return { say: 'Oye! Por que me pegas?', action: null, plan: false };
        if (isHurtReq(req)) return { say: '¡Claro, voy por ella!', action: { name: 'collectBlocks', params: { type: 'sand', num: 1 } }, plan: true };
        if (req.isPlanner) return { goal: 'x', steps: [], continue: false };
        return { say: '¡Claro, voy por ella!', action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } }, plan: false };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {} });
    await brain.handle('Mateo', chat('traeme una arena'));
    await sleep(50);
    assert.equal(count(bridge, 'givePlayer'), 1);
    const collects = count(bridge, 'collectBlocks');
    brain.onGameEvent(hurt());
    await sleep(1100);
    const hurtReq = fetch.seen.find(isHurtReq);
    assert.match(hurtReq.user, /THIS TURN IS ONLY A REACTION TO THE GAME EVENT/);
    assert.match(hurtReq.user, /ALREADY delivered: 1 sand given to Alejo28mil/);
    assert.match(hurtReq.user, /traeme una arena \(\d+s ago\) \[you answered this; it is NOT a new request now\]/);
    assert.equal(count(bridge, 'collectBlocks'), collects, 'no sand collected again');
    assert.equal(count(bridge, 'givePlayer'), 1, 'no second delivery');
    assert.ok(fetch.seen.some(isRepair), 'mismatched reply sent back to the model');
    assert.deepEqual(said(bridge).slice(-1), ['Oye! Por que me pegas?'], 'hit gets a spoken reaction instead of silence');
    assert.ok(!said(bridge).slice(1).includes('¡Claro, voy por ella!'), 'phantom promise not spoken');
});

test('MM-9: death after a delivered sand does not speak the old delivery promise; death event presented as event only', async () => {
    const bridge = fakeBridge({ sand: 1 });
    const fetch = mockFetch((req) => {
        if (req.isArrival) return { say: '', give: null };
        if (isRepair(req)) return { say: 'Auch, me mataste!', action: null, plan: false };
        if (isDiedReq(req)) return { say: '¡Claro, voy por ella!', action: { name: 'collectBlocks', params: { type: 'sand', num: 1 } }, plan: true };
        if (req.isPlanner) return { goal: 'x', steps: [], continue: false };
        return { say: 'Voy por ella', action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } }, plan: false };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {} });
    brain._bot('Mateo');
    await brain.handle('Mateo', chat('traeme una arena'));
    await sleep(50);
    const collects = count(bridge, 'collectBlocks');
    brain.onGameEvent(died());
    await sleep(400);
    const dReq = fetch.seen.find(isDiedReq);
    assert.match(dReq.user, /THIS TURN IS ONLY A REACTION TO THE GAME EVENT ABOVE \(Mateo died/);
    assert.equal(count(bridge, 'collectBlocks'), collects);
    assert.equal(count(bridge, 'givePlayer'), 1);
    assert.deepEqual(said(bridge).slice(-1), ['Auch, me mataste!']);
});

test('MM-9: if the repair model repeats the phantom line, nothing phantom is spoken', async () => {
    const bridge = fakeBridge({ sand: 1 });
    const fetch = mockFetch((req) => {
        if (req.isArrival) return { say: '', give: null };
        if (isDiedReq(req) || isRepair(req)) return { say: 'Claro, voy por ella!', action: null, plan: false };
        return { say: 'Claro, voy por ella!', action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } }, plan: false };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {} });
    await brain.handle('Mateo', chat('traeme una arena'));
    await sleep(50);
    brain.onGameEvent(died());
    await sleep(400);
    assert.equal(said(bridge).filter(s => /voy por ella/.test(s)).length, 1, 'only the original reply');
});

test('MM-9: a normal hit reaction (no stale action, new line) is spoken as-is without a repair call', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch((req) => isHurtReq(req) ? { say: 'Oye, cuidado!', action: { name: 'moveAway', params: { distance: 5 } }, plan: false } : { say: '', action: null });
    bridge.states.Mateo.nearby.creativePlayers = ['Alejo28mil'];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, log: () => {} });
    brain.onGameEvent(hurt());
    await sleep(1000);
    assert.deepEqual(said(bridge), ['Oye, cuidado!']);
    assert.ok(!fetch.seen.some(isRepair));
});

test('MM-9: what the bot says on an event turn and on arrival is remembered, and a follow-up question sees its own last words', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch((req) => {
        if (req.isArrival) return { say: 'Ya llegue, aqui estoy!', give: null };
        if (isDiedReq(req)) return { say: 'Auch, otra vez no!', action: null, plan: false };
        return { say: 'Voy para alla!', action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, plan: false };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, arrivalNotice: true, log: () => {} });
    await brain.handle('Mateo', chat('ven'));
    await sleep(300);
    brain.onGameEvent(died());
    await sleep(300);
    const h = brain._bot('Mateo').history;
    assert.ok(h.includes('me (said): Voy para alla!'), 'chat reply recorded');
    assert.ok(h.includes('me (said): Ya llegue, aqui estoy!'), 'arrival line recorded: ' + JSON.stringify(h));
    assert.ok(h.includes('me (said): Auch, otra vez no!'), 'event reaction recorded');
    // crowd the history with dodge-like movement lines
    for (let i = 0; i < 9; i++) brain._remember('Mateo', 'did goTo {"target":{"block_loc":[' + i + ',68,-60]},"closeness":2} -> done');
    await brain.handle('Mateo', chat('que dijiste?'));
    const q = fetch.seen[fetch.seen.length - 1];
    assert.match(q.user, /What YOU yourself said in chat recently[^\n]*"Auch, otra vez no!"/);
    assert.match(q.user, /me \(said\): Auch, otra vez no!/);
});

// ---- (T42 follow-up) dirt thrown after a death must not produce a phantom "toma" ----
const pickup = (items) => ({ type: 'bot_pickup', agent: 'Mateo', detail: { items } });
const diedEv = () => ({ type: 'game_died', agent: 'Mateo', detail: { source: 'game', message: 'Mateo was slain by Alejo28mil' } });
const saidMsgs = (bridge) => bridge.cmds.filter(c => c.name === 'say').map(c => c.params.message);
const HANDOVER = /toma|aqu[ií] tienes|here you go/i;

test('T42+: kill + dirt thrown 26s after "tramee una tierra" already delivered -> silent, no phantom handover', async () => {
    const bridge = fakeBridge({ dirt: 1 });
    const fetch = mockFetch((req) => /picked up/.test(req.user)
        ? { say: '¡Aquí tienes tu tierra, amigo!', action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { dirt: 1 } } }, plan: false }
        : { say: '¡Otra vez no, por favor!', action: null, plan: false });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, pickupDebounceMs: 20, log: () => {} });
    const b = brain._bot('Mateo');
    await brain.handle('Mateo', chat('tramee una tierra'));
    b.delivered = { seq: b.order_seq, player: 'Alejo28mil', items: { dirt: 1 }, t: Date.now() };
    brain.onGameEvent(diedEv());
    await sleep(60);
    const before = fetch.seen.length;
    brain.onGameEvent(pickup({ dirt: 1 }));
    await sleep(120);
    assert.equal(fetch.seen.length, before, 'pickup after delivered order does not wake the brain');
    assert.equal(count(bridge, 'givePlayer'), 0);
    assert.ok(!saidMsgs(bridge).some(m => HANDOVER.test(m)), 'no phantom handover line: ' + JSON.stringify(saidMsgs(bridge)));
    assert.ok(b.history.some(h => /picked up: 1 dirt/.test(h)), 'pickup still remembered');
});

test('T42+: dirt thrown shortly after unrelated chat ("que dijiste?") -> silent', async () => {
    const bridge = fakeBridge();
    const fetch = mockFetch((req) => /picked up/.test(req.user) ? { say: '¡Aquí tienes tu tierra, amigo!', action: null, plan: false } : { say: 'Auch!', action: null, plan: false });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, pickupDebounceMs: 20, log: () => {} });
    await brain.handle('Mateo', chat('que dijiste?'));
    brain.onGameEvent(diedEv());
    await sleep(60);
    const before = fetch.seen.length;
    brain.onGameEvent(pickup({ dirt: 1 }));
    await sleep(120);
    assert.equal(fetch.seen.length, before, 'unrelated recent chat does not make a pickup matter');
    assert.ok(!saidMsgs(bridge).some(m => HANDOVER.test(m)));
});

test('T42+: pickup that does wake the brain never says a handover line without giving', async () => {
    const bridge = fakeBridge({ dirt: 1 });
    const fetch = mockFetch((req) => {
        if (/pretended to hand the item over/.test(req.user)) return { say: 'Uy, una tierra.', action: null, plan: false };
        if (/picked up/.test(req.user)) return { say: '¡Aquí tienes tu tierra, amigo!', action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { dirt: 1 } } }, plan: false };
        return { say: 'ok', action: null, plan: false };
    });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, pickupDebounceMs: 20, log: () => {} });
    const b = brain._bot('Mateo');
    await brain.handle('Mateo', chat('hola mateo'));
    b.action = { name: 'look', done: false };   // busy -> pickup matters
    brain.onGameEvent(pickup({ dirt: 1 }));
    await sleep(150);
    assert.equal(count(bridge, 'givePlayer'), 0, 'no givePlayer without a delivery goal');
    assert.ok(!saidMsgs(bridge).some(m => HANDOVER.test(m)), 'phantom handover replaced: ' + JSON.stringify(saidMsgs(bridge)));
});