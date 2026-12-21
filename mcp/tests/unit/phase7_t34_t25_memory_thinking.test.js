// T34 (3-layer memory wired into the live brain) + T25/T24 (reactive thinking, multi-step retention, re-planning).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Brain } from '../../dist/brain/index.js';

const SPEC = [
    { name: 'goTo', params: [{ name: 'target', type: 'Target', accepts: ['player', 'block_loc'] }, { name: 'closeness', type: 'float', optional: true }] },
    { name: 'collectBlocks', params: [{ name: 'type', type: 'BlockName' }, { name: 'num', type: 'int', domain: [1, null, '[)'] }] },
    { name: 'craftRecipe', params: [{ name: 'recipe_name', type: 'string' }, { name: 'num', type: 'int' }] },
    { name: 'dance', params: [{ name: 'seconds', type: 'int', optional: true }] },
    { name: 'follow', params: [{ name: 'target', type: 'Target', accepts: ['player'] }, { name: 'seconds', type: 'int', optional: true }] },
    { name: 'attack', params: [{ name: 'target', type: 'Target', accepts: ['player', 'entity_type'] }] },
    { name: 'say', params: [{ name: 'message', type: 'string' }] },
    { name: 'stop', params: [] },
    { name: 'wander', params: [] },
];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function fakeBridge(onCmd, extra = {}) {
    const cmds = [];
    return {
        agents: [{ name: 'Mateo', in_game: true }],
        states: { Mateo: { gameplay: { position: { x: 10, y: 64, z: 10 }, health: 20, hunger: 20 }, action: { current: 'Idle' },
            inventory: { counts: {} }, nearby: { humanPlayers: ['David'], creativePlayers: [], botPlayers: [], entityTypes: [], droppedItems: [], notableBlocks: [] } } },
        chat_listeners: [], event_listeners: [], cmds,
        async getCommands() { return SPEC; },
        async runCommand(agent, name, params) { cmds.push({ agent, name, params, t: Date.now() }); return onCmd ? onCmd(name, params) : { result: 'ok', error: null }; },
        async setMode() { return { ok: true }; },
        ...extra,
    };
}
function mockFetch(replies, seen = []) {
    return async (_url, init) => {
        const body = JSON.parse(init.body);
        const req = { system: body.messages[0].content, user: body.messages[1].content };
        req.isPlanner = /You plan multi-step/.test(req.system);
        seen.push(req);
        const r = await replies(req, seen);
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(r) } }], usage: {} }) };
    };
}
const chat = (text) => ({ kind: 'player_chat', from: 'David', text, channel: 'public', routed_to: ['Mateo'] });
const names = (bridge) => bridge.cmds.filter(c => c.name !== 'say' && c.name !== 'glance').map(c => c.name);
const tmp = () => mkdtempSync(path.join(tmpdir(), 'mem34-'));

/* ---------------- T34 ---------------- */

test('T34: memory_ops from the reflex reply persist to <name>.memory.json with no extra model call', async () => {
    const dir = tmp();
    const bridge = fakeBridge(null, { store: { dir, get: () => null } });
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch(() => ({
        say: 'vale, lo recuerdo', action: null, plan: false,
        memory_ops: [{ op: 'write', category: 'place', key: 'player:home', text: 'la casa de David esta en 100,64,-20' }],
    }), seen) });
    await brain.handle('Mateo', chat('recuerda que mi casa esta en 100 64 -20'));
    assert.equal(seen.length, 1, 'one model call');
    const file = path.join(dir, 'Mateo.memory.json');
    assert.ok(existsSync(file), 'memory file written');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(data.facts.length, 1);
    assert.equal(data.facts[0].key, 'player:home');
});

test('T34: writing the same key replaces in place; forget removes it', async () => {
    const dir = tmp();
    const bridge = fakeBridge(null, { store: { dir, get: () => null } });
    let call = 0;
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch(() => {
        call++;
        if (call === 1) return { say: 'ok', memory_ops: [{ op: 'write', category: 'place', key: 'player:home', text: 'casa en 1,64,1' }] };
        if (call === 2) return { say: 'ok', memory_ops: [{ op: 'write', category: 'place', key: 'player:home', text: 'casa en 50,70,50' }] };
        return { say: 'ok', memory_ops: [{ op: 'forget', category: 'place', key: 'player:home' }] };
    }) });
    await brain.handle('Mateo', chat('recuerda mi casa en 1 64 1'));
    await brain.handle('Mateo', chat('no, mi casa esta en 50 70 50'));
    let facts = JSON.parse(readFileSync(path.join(dir, 'Mateo.memory.json'), 'utf8')).facts;
    assert.equal(facts.length, 1, 'replaced, not piled up');
    assert.match(facts[0].text, /50,70,50/);
    await brain.handle('Mateo', chat('olvida donde esta mi casa'));
    facts = JSON.parse(readFileSync(path.join(dir, 'Mateo.memory.json'), 'utf8')).facts;
    assert.equal(facts.length, 0);
});

test('T34: legacy notableFacts are migrated once into the memory file', async () => {
    const dir = tmp();
    const rec = { meta: { brain: { history: [], history_t: [], facts: [{ t: Date.now() - 1000, text: 'gave 1 sand to David' }, { t: Date.now(), text: 'gave 1 sand to David' }] } } };
    const bridge = fakeBridge(null, { store: { dir, get: () => rec } });
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch(() => ({ say: 'hola' })) });
    brain._bot('Mateo');
    const facts = JSON.parse(readFileSync(path.join(dir, 'Mateo.memory.json'), 'utf8')).facts;
    assert.equal(facts.length, 1);
    assert.equal(facts[0].category, 'completed_deed');
});

test('T34: prompt gets pinned core + at most 3 relevant memories and stays compact', async () => {
    const dir = tmp();
    const bridge = fakeBridge(null, { store: { dir, get: () => null } });
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch(() => ({ say: 'ok' }), seen) });
    const b = brain._bot('Mateo');
    b.mem.applyMemoryOperation({ op: 'write', category: 'rule', key: 'rule:no_grief', text: 'David no quiere que rompas sus construcciones', importance: 'core' });
    for (let i = 0; i < 8; i++) b.mem.applyMemoryOperation({ op: 'write', category: 'place', key: 'place:casa' + i, text: 'la casa numero ' + i + ' esta en ' + i + ',64,0' });
    await brain.handle('Mateo', chat('donde estan las casas?'));
    const u = seen[0].user;
    assert.match(u, /Pinned memory: \[rule\] David no quiere/);
    const rel = /Relevant memories: (.*)/.exec(u);
    assert.ok(rel, 'relevant memories line');
    assert.ok(rel[1].split(' | ').length <= 3, 'top K=3');
    assert.ok(u.length < 4000, 'prompt stays compact: ' + u.length);
});

test('T34: completed deliveries are written automatically as completed_deed and idle makes 0 model calls', async () => {
    const dir = tmp();
    const bridge = fakeBridge(null, { store: { dir, get: () => null } });
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch(() => ({ say: '' }), seen) });
    brain._noteFact('Mateo', 'gave 2 oak_log to David');
    brain._noteFact('Mateo', 'gave 3 oak_log to David');
    const facts = JSON.parse(readFileSync(path.join(dir, 'Mateo.memory.json'), 'utf8')).facts.filter(f => f.category === 'completed_deed');
    assert.equal(facts.length, 1, 'same deed key replaced in place');
    assert.match(facts[0].text, /3 oak_log/);
    await sleep(300);
    assert.equal(seen.length, 0, 'no model calls while idle');
});

/* ---------------- T24 / T25 ---------------- */

function planHarness(stepMs = 120) {
    const bridge = fakeBridge(async (name) => { if (name !== 'stop' && name !== 'say') await sleep(stepMs); return { result: 'done', error: null }; });
    return bridge;
}

test('T24: a 3-step order keeps all 3 steps and runs them in order', async () => {
    const bridge = planHarness(20);
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch((req) => {
        if (req.isPlanner) return { goal: 'ir al arbol, picar madera y hacer mesa', continue: false, steps: [
            { action: { name: 'collectBlocks', params: { type: 'oak_log', num: 2 } } },
            { action: { name: 'craftRecipe', params: { recipe_name: 'crafting_table', num: 1 } } },
            { action: { name: 'goTo', params: { target: { player: 'David' } } } },
        ] };
        return { say: 'voy', action: { name: 'goTo', params: { target: { block_type: 'oak_log' } } }, plan: true };
    }) });
    await brain.handle('Mateo', chat('ve al arbol, pica madera y hazme una mesa y traemela'));
    await sleep(400);
    assert.deepEqual(names(bridge), ['goTo', 'collectBlocks', 'craftRecipe', 'goTo']);
});

async function startLongPlan(brain) {
    await brain.handle('Mateo', chat('sigueme un rato'));
    await sleep(40);
}

test('T25: append adds steps to the end of the running queue without stopping the current step', async () => {
    const bridge = planHarness(150);
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch((req) => {
        if (req.isPlanner && /APPENDS/.test(req.user)) return { goal: 'bailar', continue: false, steps: [{ action: { name: 'dance', params: { seconds: 3 } } }] };
        if (req.isPlanner) return { goal: 'seguir a David', continue: false, steps: [
            { action: { name: 'follow', params: { target: { player: 'David' }, seconds: 30 } } },
            { action: { name: 'goTo', params: { target: { player: 'David' } } } },
        ] };
        if (/baila/.test(req.user.split('New message').pop())) return { say: 'luego bailo', action: null, plan: true, plan_intent: 'append' };
        return { say: 'voy', action: null, plan: true };
    }) });
    await startLongPlan(brain);
    await brain.handle('Mateo', chat('y despues baila'));
    await sleep(1200);
    const n = names(bridge);
    assert.ok(!n.includes('stop'), 'no stop on append: ' + n.join(','));
    assert.deepEqual(n, ['follow', 'goTo', 'dance']);
});

test('T25: replace stops the current action and the old plan is not finished', async () => {
    const bridge = planHarness(200);
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch((req) => {
        if (req.isPlanner) return { goal: 'seguir', continue: false, steps: [
            { action: { name: 'follow', params: { target: { player: 'David' }, seconds: 30 } } },
            { action: { name: 'dance', params: {} } },
        ] };
        if (/mejor ven/.test(req.user.split('New message').pop())) return { say: 'voy', action: { name: 'goTo', params: { target: { player: 'David' } } }, plan: false, plan_intent: 'replace' };
        return { say: 'ok', action: null, plan: true };
    }) });
    await startLongPlan(brain);
    await brain.handle('Mateo', chat('mejor ven aqui'));
    await sleep(700);
    const n = names(bridge);
    assert.ok(n.includes('stop'), 'stop sent: ' + n.join(','));
    assert.ok(!n.includes('dance'), 'old plan not finished: ' + n.join(','));
    assert.ok(n.includes('goTo'));
});

test('T25: cancel stops the action, clears the plan and goes idle', async () => {
    const bridge = planHarness(200);
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch((req) => {
        if (req.isPlanner) return { goal: 'seguir', continue: false, steps: [
            { action: { name: 'follow', params: { target: { player: 'David' }, seconds: 30 } } },
            { action: { name: 'dance', params: {} } },
        ] };
        if (/cancela/.test(req.user.split('New message').pop())) return { say: 'vale', action: null, plan: false, plan_intent: 'cancel' };
        return { say: 'ok', action: null, plan: true };
    }) });
    await startLongPlan(brain);
    await brain.handle('Mateo', chat('cancela todo'));
    await sleep(600);
    const n = names(bridge);
    assert.ok(n.includes('stop'), n.join(','));
    assert.ok(!n.includes('dance'), n.join(','));
    assert.equal(brain._bot('Mateo').plan, null);
});

test('T25: pause snapshots the remaining queue and resume continues it', async () => {
    const bridge = planHarness(200);
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch((req) => {
        if (req.isPlanner) return { goal: 'seguir', continue: false, steps: [
            { action: { name: 'follow', params: { target: { player: 'David' }, seconds: 30 } } },
            { action: { name: 'dance', params: {} } },
            { action: { name: 'goTo', params: { target: { player: 'David' } } } },
        ] };
        const msg = req.user.split('New message').pop();
        if (/espera/.test(msg)) return { say: 'espero', action: null, plan: false, plan_intent: 'pause' };
        if (/continua/.test(msg)) return { say: 'sigo', action: null, plan: false, plan_intent: 'resume' };
        return { say: 'ok', action: null, plan: true };
    }) });
    await startLongPlan(brain);
    await brain.handle('Mateo', chat('espera un momento'));
    await sleep(100);
    const b = brain._bot('Mateo');
    assert.ok(b.paused, 'paused snapshot saved');
    assert.ok(names(bridge).includes('stop'), 'stop on pause');
    assert.ok(!names(bridge).includes('dance'), 'paused before dance');
    await brain.handle('Mateo', chat('ya, continua'));
    await sleep(900);
    const n = names(bridge);
    assert.ok(n.includes('dance') && n.includes('goTo'), 'resumed remaining steps: ' + n.join(','));
    assert.equal(b.paused, null);
});

test('T25: paused snapshot expires after 2 minutes', async () => {
    let now = Date.now();
    const bridge = planHarness(10);
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, now: () => now, fetch: mockFetch(() => ({ say: '' })) });
    const b = brain._bot('Mateo');
    b.paused = { goal: 'x', order: 'x', steps: [], paused_at: now };
    now += 121000;
    assert.equal(brain._livePaused('Mateo'), null);
});

test('T25: diamond_ore noticed while busy is surfaced as "Noticed nearby" with no extra model calls', async () => {
    const bridge = planHarness(150);
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 'k', enabled: true, idleWander: false, log: () => {}, fetch: mockFetch((req) => {
        if (req.isPlanner) return { goal: 'seguir', continue: false, steps: [
            { action: { name: 'follow', params: { target: { player: 'David' }, seconds: 30 } } },
            { action: { name: 'goTo', params: { target: { player: 'David' } } } },
        ] };
        return { say: 'ok', action: null, plan: true };
    }, seen) });
    await startLongPlan(brain);
    bridge.states.Mateo.nearby.notableBlocks = ['stone', 'deepslate_diamond_ore'];
    const before = seen.length;
    await sleep(200);
    assert.equal(seen.length, before, 'noticing costs no model calls');
    await brain.handle('Mateo', chat('como vas?'));
    const last = seen.filter(s => !s.isPlanner).pop();
    assert.match(last.user, /Noticed nearby: deepslate_diamond_ore/);
});
