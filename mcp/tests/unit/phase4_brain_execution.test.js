import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildReflexPrompt, buildPlannerPrompt, T45_HONEST_RULE,
    checkIdlePickupGuard, checkToolMismatchGuard, guardReplyAgainstFailures, checkDuplicateTerminalAction,
    ReflexEngine, PlannerEngine, inventoryFirstSkip,
    StepRunner, createMineflayerWorldProbe, rankBotSurfaceBlocks,
    MemoryManager, TaskStateMachine,
} from '../../dist/index.js';
import { Brain } from '../../brain.js';

const fail = (error, reason = 'no_effect', retryable = true) => ({ ok: false, error, reason, retryable });
const ok = () => ({ ok: true, error: null, reason: null, retryable: false });

/* ---------- prompts ---------- */

test('phase4 prompts: reflex and planner prompts are compact and carry memory, task state and the T45 rule', () => {
    const memory = new MemoryManager({ bot: 'Mateo' });
    memory.noteChat('Alejo28mil', 'traeme 3 de tierra');
    memory.semantic.write('player', 'main', 'Alejo28mil es el jugador principal', { importance: 'core' });
    const machine = new TaskStateMachine({ bot: 'Mateo' });
    machine.startPlanning('traer tierra');
    const r = buildReflexPrompt({ botName: 'Mateo', memory, machine, message: 'traeme 3 de tierra', from: 'Alejo28mil', commands: 'goTo(...)' });
    assert.match(r.system, /instant reflex of Mateo/);
    assert.match(r.system, /T45/);
    assert.match(r.system, /T46/);
    assert.ok(r.system.includes(T45_HONEST_RULE));
    assert.match(r.system, /Commands:\ngoTo/);
    assert.match(r.user, /traeme 3 de tierra/);
    assert.match(r.user, /Alejo28mil es el jugador principal/);
    assert.match(r.user, /Task state: task: PLANNING/);
    const p = buildPlannerPrompt({ botName: 'Mateo', memory, machine, order: 'traeme 3 de tierra', firstAction: 'collectBlocks', progress: ['collectBlocks -> ERROR nothing found'] });
    assert.match(p.system, /plan multi-step work for Mateo/);
    assert.match(p.system, /T45/);
    assert.match(p.user, /Order: traeme 3 de tierra/);
    assert.match(p.user, /Progress so far/);
    assert.match(p.user, /task: PLANNING/);
    assert.ok(r.system.length < 2200, 'reflex system stays compact: ' + r.system.length);
    assert.ok(p.system.length < 2000, 'planner system stays compact: ' + p.system.length);
});

/* ---------- guardrails ---------- */

test('phase4 guardrails: T42 idle pickup guard blocks stray givePlayer / plan / handover line', () => {
    let g = checkIdlePickupGuard({ event: 'bot_pickup', hasActivePlan: false, hasRecentItemChat: false, action: { name: 'givePlayer', params: {} }, plan: false });
    assert.equal(g.block, true);
    assert.equal(g.dropAction, true);
    g = checkIdlePickupGuard({ event: { type: 'bot_pickup' }, hasActivePlan: false, hasRecentItemChat: false, action: null, plan: true });
    assert.equal(g.dropPlan, true);
    g = checkIdlePickupGuard({ event: 'bot_pickup', hasActivePlan: false, hasRecentItemChat: false, action: null, plan: false, say: 'Aqui tienes!' });
    assert.equal(g.dropSay, true);
    g = checkIdlePickupGuard({ event: 'bot_pickup', hasActivePlan: true, hasRecentItemChat: false, action: { name: 'givePlayer', params: {} } });
    assert.equal(g.block, false, 'active plan makes the pickup relevant');
    g = checkIdlePickupGuard({ event: 'bot_pickup', hasActivePlan: false, hasRecentItemChat: true, action: { name: 'givePlayer', params: {} } });
    assert.equal(g.block, false, 'recent item chat makes the pickup relevant');
    g = checkIdlePickupGuard({ event: 'game_hurt', hasActivePlan: false, hasRecentItemChat: false, action: { name: 'givePlayer', params: {} } });
    assert.equal(g.idle, false);
});

test('phase4 guardrails: T45 useOn mismatch when mining diamond_block', () => {
    const r = checkToolMismatchGuard('pica el bloque de diamante', { name: 'useOn', params: { target: 'diamond_block' } });
    assert.equal(r.mismatch, true);
    assert.match(r.hint, /collectBlocks|breakBlockAt/);
    assert.equal(checkToolMismatchGuard('mina el bloque de diamante', { name: 'collectBlocks', params: { type: 'diamond_block' } }).mismatch, false);
});

test('phase4 guardrails: T45 guardReplyAgainstFailures repairs a phantom success after a failed action', () => {
    const g = guardReplyAgainstFailures('¡Listo, bloque picado!', [fail('useOn did not break anything')], 'useOn');
    assert.equal(g.repaired, true);
    assert.match(g.text, /^No pude hacerlo/);
    assert.match(g.text, /useOn did not break anything/);
    assert.ok(g.reason);
    const keep = guardReplyAgainstFailures('¡Listo, bloque picado!', [ok()]);
    assert.equal(keep.repaired, false);
    assert.equal(keep.text, '¡Listo, bloque picado!');
    const honest = guardReplyAgainstFailures('No pude picarlo', [fail('x')]);
    assert.equal(honest.repaired, false);
    const none = guardReplyAgainstFailures('Listo', []);
    assert.equal(none.repaired, false);
});

test('phase4 guardrails: T44 duplicate givePlayer blocked by the task machine', () => {
    const m = new TaskStateMachine({ bot: 'Mateo' });
    m.startPlanning('dame un diamante');
    const give = { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { diamond: 1 } } };
    m.setPlan({ goal: 'dame', steps: [{ action: give }], continue: false });
    assert.equal(checkDuplicateTerminalAction(m, give).allowed, true);
    m.beginStep();
    m.recordStepResult(ok());
    const d = checkDuplicateTerminalAction(m, give);
    assert.equal(d.allowed, false);
    assert.equal(d.duplicate, true);
    assert.equal(checkDuplicateTerminalAction(null, give).allowed, true);
});

/* ---------- reflex / planner engines ---------- */

test('phase4 ReflexEngine: parses fenced/chatty JSON and applies guardrails', () => {
    const eng = new ReflexEngine();
    let r = eng.decide('```json\n{"say": "Voy", "action": {"name": "goTo", "params": {"target": {"player": "Alejo28mil"}}}, "plan": true}\n``` Sure!');
    assert.equal(r.ok, true);
    assert.equal(r.action.name, 'goTo');
    assert.equal(r.plan, true);
    r = eng.decide('Here you go: {"say":"hola"}');
    assert.equal(r.ok, true);
    assert.equal(r.action, null);
    assert.equal(r.plan, false);
    r = eng.decide('no json at all');
    assert.equal(r.ok, false);
    assert.equal(r.action, null);

    r = eng.decide('{"say":"Toma","action":{"name":"givePlayer","params":{}},"plan":true}', { isPickup: true, hasActivePlan: false, hasRecentItemChat: false });
    assert.equal(r.action, null);
    assert.equal(r.plan, false);
    assert.ok(r.notes.some(n => /T42/.test(n)));

    r = eng.decide('{"say":"Voy","action":{"name":"useOn","params":{"target":"diamond_block"}},"plan":false}', { goal: 'rompe el bloque de diamante' });
    assert.ok(r.notes.some(n => /T45 tool mismatch/.test(n)));
    assert.equal(r.action.name, 'useOn', 'mismatch is warned, not silently rewritten');

    r = eng.decide('{"say":"Listo, ya lo tengo","action":null,"plan":false}', { recentResults: [fail('collectBlocks: no sand found', 'not_found')] });
    assert.match(r.say, /^No pude hacerlo/);

    const m = new TaskStateMachine({ bot: 'Mateo' });
    m.startPlanning('dame');
    const give = { name: 'givePlayer', params: { player_name: 'A' } };
    m.setPlan({ goal: 'dame', steps: [{ action: give }], continue: false });
    m.beginStep(); m.recordStepResult(ok());
    r = eng.decide(JSON.stringify({ say: '', action: give, plan: false }), { machine: m });
    assert.equal(r.action, null);
    assert.equal(r.blocked.action, true);
});

test('phase4 PlannerEngine: parses chatty JSON, prunes redundant collectBlocks (T46), flags mismatches, loads machine', () => {
    const eng = new PlannerEngine();
    const raw = 'Plan:\n```json\n' + JSON.stringify({ goal: 'traer 3 de tierra', steps: [
        { action: { name: 'collectBlocks', params: { type: 'dirt', num: 3 } } },
        { action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } } },
        { action: { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { dirt: 3 } } } },
    ], continue: false }) + '\n```';
    let r = eng.plan(raw, { inventory: { dirt: 5 }, loadIntoMachine: false });
    assert.equal(r.ok, true);
    assert.equal(r.plan.steps.length, 2);
    assert.equal(r.plan.steps[0].action.name, 'goTo');
    assert.equal(r.skipped.length, 1);
    assert.equal(r.skipped[0].action.name, 'collectBlocks');
    assert.match(r.skipped[0].reason, /already have 5 dirt/);

    r = eng.plan(raw, { inventory: { dirt: 1 }, loadIntoMachine: false });
    assert.equal(r.plan.steps.length, 3, 'not enough dirt: keep gathering');
    assert.equal(r.skipped.length, 0);

    r = eng.plan(JSON.stringify({ goal: 'pica el bloque de diamante', steps: [{ action: { name: 'useOn', params: {} } }], continue: false }));
    assert.ok(r.warnings.some(w => /T45/.test(w)));

    const m = new TaskStateMachine({ bot: 'Mateo' });
    m.startPlanning('traer tierra');
    r = eng.plan(raw, { inventory: { dirt: 3 }, machine: m });
    assert.equal(r.loaded, true);
    assert.equal(m.state, 'EXECUTING');
    assert.equal(m.getSteps().length, 2);

    r = eng.plan('nothing');
    assert.equal(r.ok, false);

    assert.equal(inventoryFirstSkip({ name: 'collectBlocks', params: { type: 'log', num: 2 } }, { oak_log: 3 }).skip, true);
    assert.equal(inventoryFirstSkip({ name: 'goTo', params: {} }, { oak_log: 3 }).skip, false);
});

/* ---------- StepRunner ---------- */

function loadedMachine(steps, opts = {}) {
    const m = new TaskStateMachine({ bot: 'Mateo', ...opts });
    m.startPlanning('tarea');
    m.setPlan({ goal: 'tarea', steps: steps.map(action => ({ action })), continue: false });
    return m;
}

test('phase4 StepRunner: multi-step happy path reaches DONE with receipts', async () => {
    const calls = [];
    const m = loadedMachine([
        { name: 'collectBlocks', params: { type: 'dirt', num: 2 } },
        { name: 'goTo', params: { target: { player: 'Alejo28mil' } } },
        { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { dirt: 2 } } },
    ]);
    const runner = new StepRunner(m, async (a) => { calls.push(a.name); return ok(); });
    const out = await runner.runPlan();
    assert.equal(out.status, 'done');
    assert.equal(out.state, 'DONE');
    assert.deepEqual(calls, ['collectBlocks', 'goTo', 'givePlayer']);
    assert.equal(out.results.length, 3);
    assert.equal(out.failureReport, null);
    assert.equal(out.receipts.filter(r => r.ok).length, 3);
});

test('phase4 StepRunner: failing step retries up to the cap then FAILED with an HonestFailureReport', async () => {
    let calls = 0;
    const m = loadedMachine([{ name: 'collectBlocks', params: { type: 'sand', num: 1 } }], { maxStepRetries: 2 });
    const runner = new StepRunner(m, async () => { calls++; return fail('no visible surface sand found', 'not_found', true); });
    const out = await runner.runPlan();
    assert.equal(calls, 3, '1 attempt + 2 retries');
    assert.equal(out.status, 'failed');
    assert.equal(out.state, 'FAILED');
    assert.ok(out.failureReport);
    assert.equal(out.failureReport.forbidClaimingSuccess, true);
    assert.equal(out.failureReport.category, 'unreachable_target');
    assert.match(out.failureReport.factualSummary, /failed/);
});

test('phase4 StepRunner: non-retryable failure fails immediately; thrown dispatcher errors are failures', async () => {
    let calls = 0;
    const m = loadedMachine([{ name: 'givePlayer', params: { player_name: 'A' } }]);
    let out = await new StepRunner(m, async () => { calls++; return fail('diamond not in the inventory', 'missing_item', false); }).runPlan();
    assert.equal(calls, 1);
    assert.equal(out.state, 'FAILED');
    assert.equal(out.failureReport.category, 'missing_item');

    const m2 = loadedMachine([{ name: 'goTo', params: {} }], { maxStepRetries: 0 });
    out = await new StepRunner(m2, async () => { throw new Error('socket closed, bot disconnected'); }).runPlan();
    assert.equal(out.state, 'FAILED');
    assert.equal(out.failureReport.category, 'disconnected');
});

test('phase4 StepRunner: retry then success reaches DONE', async () => {
    let calls = 0;
    const m = loadedMachine([{ name: 'goTo', params: { target: { player: 'A' } } }]);
    const out = await new StepRunner(m, async () => (++calls === 1 ? fail('path blocked', 'unreachable', true) : ok())).runPlan();
    assert.equal(calls, 2);
    assert.equal(out.state, 'DONE');
});

test('phase4 StepRunner: duplicate givePlayer in the same plan is not executed twice', async () => {
    const give = { name: 'givePlayer', params: { player_name: 'Alejo28mil', items: { sand: 1 } } };
    const m = loadedMachine([give, give]);
    const calls = [];
    const out = await new StepRunner(m, async (a) => { calls.push(a.name); return ok(); }).runPlan();
    assert.deepEqual(calls, ['givePlayer']);
    assert.equal(out.skippedDuplicates.length, 1);
    assert.equal(out.state, 'DONE');
});

/* ---------- Mineflayer probe ---------- */

function mockBot(world, pos = { x: 0.5, y: 64, z: 0.5 }, canSee = null) {
    const bot = {
        entity: { position: pos },
        blockAt(p) {
            const k = Math.floor(p.x) + ',' + Math.floor(p.y) + ',' + Math.floor(p.z);
            if (k in world) return world[k] === null ? null : { name: world[k], position: p };
            if (p.y >= 64) return { name: 'air', position: p };
            return { name: 'stone', position: p };
        },
    };
    if (canSee) bot.canSeeBlock = canSee;
    return bot;
}

test('phase4 probe: buried sand and underwater dirt are rejected, surface blocks ranked', () => {
    const world = {
        // surface sand at (3,63,0): air above
        '3,63,0': 'sand',
        // buried sand at (2,60,0): surrounded by stone
        '2,60,0': 'sand',
        // underwater dirt at (4,62,3): water above
        '4,62,3': 'dirt', '4,63,3': 'water',
        // surface dirt at (-2,63,1)
        '-2,63,1': 'dirt',
        // unloaded chunk
        '9,63,9': null,
    };
    const bot = mockBot(world);
    const probe = createMineflayerWorldProbe(bot);
    assert.equal(probe.isAir({ x: 3, y: 64, z: 0 }), true);
    assert.equal(probe.isFluid({ x: 4, y: 63, z: 3 }), true);
    assert.equal(probe.isAir({ x: 9, y: 63, z: 9 }), false, 'unloaded chunk is not air');
    const throwing = createMineflayerWorldProbe({ blockAt() { throw new Error('chunk not loaded'); } });
    assert.equal(throwing.isAir({ x: 0, y: 0, z: 0 }), false);
    assert.equal(throwing.isFluid({ x: 0, y: 0, z: 0 }), false);

    const sel = rankBotSurfaceBlocks(bot, [
        { pos: { x: 2, y: 60, z: 0 }, name: 'sand' },
        { pos: { x: 4, y: 62, z: 3 }, name: 'dirt' },
        { pos: { x: 3, y: 63, z: 0 }, name: 'sand' },
        { pos: { x: -2, y: 63, z: 1 }, name: 'dirt' },
    ]);
    assert.equal(sel.rejectedCounts.buried, 1);
    assert.equal(sel.rejectedCounts.underwater, 1);
    assert.deepEqual(sel.selected.map(s => s.pos.x + ',' + s.pos.y + ',' + s.pos.z), ['-2,63,1', '3,63,0']);
    assert.ok(sel.selected.every(s => s.topExposedToAir));

    const none = rankBotSurfaceBlocks(bot, [{ pos: { x: 2, y: 60, z: 0 }, name: 'sand' }, { pos: { x: 4, y: 62, z: 3 }, name: 'dirt' }]);
    assert.equal(none.selected.length, 0);
    assert.equal(none.diagnostic, 'no_surface_blocks_visible');
});

test('phase4 probe: line of sight from canSeeBlock boosts ranking', () => {
    const world = { '5,63,0': 'sand', '1,63,0': 'sand' };
    const bot = mockBot(world, { x: 0.5, y: 64, z: 0.5 }, (b) => Math.floor(b.position.x) === 5);
    const sel = rankBotSurfaceBlocks(bot, [{ pos: { x: 1, y: 63, z: 0 }, name: 'sand' }, { pos: { x: 5, y: 63, z: 0 }, name: 'sand' }]);
    assert.equal(sel.selected[0].pos.x, 5);
    assert.equal(sel.selected[0].lineOfSight, true);
});

/* ---------- wiring into mcp/brain.js ---------- */

const SPEC = [
    { name: 'goTo', params: [{ name: 'target', type: 'Target', accepts: ['player', 'block_loc'] }, { name: 'closeness', type: 'float', optional: true }] },
    { name: 'collectBlocks', params: [{ name: 'type', type: 'BlockName' }, { name: 'num', type: 'int', domain: [1, null, '[)'] }] },
    { name: 'givePlayer', params: [{ name: 'player_name', type: 'string' }, { name: 'items', type: 'ItemCounts' }] },
    { name: 'useOn', params: [{ name: 'target', type: 'string', optional: true }] },
    { name: 'say', params: [{ name: 'message', type: 'string' }] },
    { name: 'stop', params: [] },
];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fakeBridge(inv, onCmd) {
    const cmds = [];
    return {
        agents: [{ name: 'Mateo', in_game: true }],
        states: { Mateo: { gameplay: { position: { x: 0, y: 64, z: 0 }, health: 20, hunger: 20 }, action: { current: 'Idle' },
            inventory: { counts: { ...inv } }, nearby: { humanPlayers: ['Alejo28mil'], creativePlayers: [], botPlayers: [], entityTypes: [], droppedItems: [], notableBlocks: [] } } },
        chat_listeners: [], event_listeners: [], cmds,
        async getCommands() { return SPEC; },
        async runCommand(agent, name, params) { cmds.push({ agent, name, params }); return onCmd ? onCmd(name, params) : { result: 'ok', error: null }; },
        async setMode() { return { ok: true }; },
    };
}
const said = (bridge) => bridge.cmds.filter(c => c.name === 'say').map(c => c.params.message);
function mockFetch(replies) {
    let i = 0;
    const fn = async (_url, init) => {
        const body = JSON.parse(init.body);
        const req = { system: body.messages[0].content, user: body.messages[1].content };
        req.isPlanner = /You plan multi-step/.test(req.system);
        const r = typeof replies === 'function' ? replies(req) : replies[Math.min(i, replies.length - 1)];
        i++;
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(r) } }], usage: {} }) };
    };
    return fn;
}
const chat = (text) => ({ kind: 'player_chat', from: 'Alejo28mil', text, channel: 'public', routed_to: ['Mateo'] });

test('phase4 wiring: brain skips a planned collectBlocks when the inventory already has enough (T46)', async () => {
    const bridge = fakeBridge({ dirt: 6 });
    const fetch = mockFetch((req) => req.isPlanner
        ? { goal: 'bring dirt', steps: [
            { action: { name: 'collectBlocks', params: { type: 'dirt', num: 3 } }, say: '' },
            { action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, say: '' },
        ], continue: false }
        : { say: 'Voy', action: null, plan: true });
    const logs = [];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, arrivalNotice: false, log: (...a) => logs.push(a.join(' ')) });
    await brain.handle('Mateo', chat('traeme 3 de tierra'));
    await sleep(1800);
    assert.equal(bridge.cmds.filter(c => c.name === 'collectBlocks').length, 0, JSON.stringify(bridge.cmds));
    assert.ok(bridge.cmds.some(c => c.name === 'goTo'), 'later steps still run');
    assert.ok(logs.some(l => /inventory first \(T46\)/.test(l)), logs.join('\n'));
});

test('phase4 wiring: brain does not skip collectBlocks when inventory lacks the items', async () => {
    const bridge = fakeBridge({ dirt: 1 });
    const fetch = mockFetch((req) => req.isPlanner
        ? { goal: 'bring dirt', steps: [{ action: { name: 'collectBlocks', params: { type: 'dirt', num: 3 } }, say: '' }], continue: false }
        : { say: 'Voy', action: null, plan: true });
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, arrivalNotice: false, log: () => {} });
    await brain.handle('Mateo', chat('traeme 3 de tierra'));
    await sleep(1800);
    assert.ok(bridge.cmds.filter(c => c.name === 'collectBlocks').length >= 1);
});

test('phase4 wiring: reflex reply claiming success after a failed action is repaired (T45) and useOn mismatch is logged', async () => {
    const bridge = fakeBridge({}, (name) => (name === 'useOn' || name === 'collectBlocks' || name === 'placeBlockAt') ? { result: null, error: 'could not break the diamond block' } : { result: 'ok', error: null });
    let turn = 0;
    const fetch = mockFetch((req) => {
        if (req.isPlanner) return { goal: 'x', steps: [], continue: false };
        turn++;
        if (turn === 1) return { say: 'Voy', action: { name: 'useOn', params: { target: 'diamond_block' } }, plan: false };
        return { say: 'Listo, bloque picado!', action: null, plan: false };
    });
    const logs = [];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, fetch, idleWander: false, arrivalNotice: false, log: (...a) => logs.push(a.join(' ')) });
    await brain.handle('Mateo', chat('pica el bloque de diamante'));
    await sleep(80);
    assert.ok(logs.some(l => /tool\/intent mismatch \(T45\)/.test(l)), logs.join('\n'));
    const results = brain._recentResults('Mateo');
    // (T45 fix) the useOn is rerouted to a digging action instead of being run
    assert.ok(!bridge.cmds.some(c => c.name === 'useOn'), JSON.stringify(bridge.cmds));
    assert.ok(bridge.cmds.some(c => c.name === 'collectBlocks' || c.name === 'placeBlockAt'), JSON.stringify(bridge.cmds));
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
    await brain.handle('Mateo', chat('ya lo picaste?'));
    await sleep(50);
    const lines = said(bridge);
    assert.ok(!lines.includes('Listo, bloque picado!'), JSON.stringify(lines));
    assert.ok(lines.some(l => /^No pude hacerlo/.test(l)), JSON.stringify(lines));
});
