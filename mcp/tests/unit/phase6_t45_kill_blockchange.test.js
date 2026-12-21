// Phase 6: T45 mining honesty (obsidian / useOn), T48 player-kill awareness and zero-token block-change buffer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Brain } from '../../brain.js';
import { parsePlayerDeathLine, parseDeathMessage } from '../../live.js';
import {
    rerouteMiningAction, miningFailureReason, miningSucceeded, isExcuseReply, honestMiningLine,
    parseBlockChangeLine, RecentBlockChanges,
} from '../../world_events.js';

const SPEC = [
    { name: 'goTo', params: [{ name: 'target', type: 'Target', accepts: ['player', 'block_loc'] }, { name: 'closeness', type: 'float', optional: true }] },
    { name: 'collectBlocks', params: [{ name: 'type', type: 'BlockName' }, { name: 'num', type: 'int', domain: [1, null, '[)'] }] },
    { name: 'placeBlockAt', params: [{ name: 'type', type: 'string' }, { name: 'x', type: 'int' }, { name: 'y', type: 'int' }, { name: 'z', type: 'int' }] },
    { name: 'useOn', params: [{ name: 'tool_name', type: 'string', optional: true }, { name: 'target', type: 'Target', optional: true, accepts: ['block_type', 'block_loc'] }] },
    { name: 'attack', params: [{ name: 'target', type: 'Target', accepts: ['player', 'entity_type'] }, { name: 'num', type: 'int', optional: true }] },
    { name: 'say', params: [{ name: 'message', type: 'string' }] },
    { name: 'stop', params: [] },
    { name: 'wander', params: [] },
];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function fakeBridge(onCmd, extra = {}) {
    const cmds = [];
    return {
        agents: [{ name: 'Mateo', in_game: true }],
        states: { Mateo: { gameplay: { position: { x: 56, y: 68, z: -104 }, health: 20, hunger: 20 }, action: { current: 'Idle' },
            inventory: { counts: { netherite_pickaxe: 1 } }, nearby: { humanPlayers: ['Alejo28mil'], creativePlayers: [], botPlayers: [], entityTypes: [], droppedItems: [], notableBlocks: [] } } },
        chat_listeners: [], event_listeners: [], cmds,
        block_changes: new RecentBlockChanges(),
        async getCommands() { return SPEC; },
        async runCommand(agent, name, params) { cmds.push({ agent, name, params }); return onCmd ? onCmd(name, params) : { result: 'ok', error: null }; },
        async setMode() { return { ok: true }; },
        ...extra,
    };
}
const said = (bridge) => bridge.cmds.filter(c => c.name === 'say').map(c => c.params.message);
function mockFetch(replies, seen = []) {
    return async (_url, init) => {
        const body = JSON.parse(init.body);
        const req = { system: body.messages[0].content, user: body.messages[1].content };
        req.isPlanner = /You plan multi-step/.test(req.system);
        seen.push(req);
        const r = replies(req, seen.filter(s => !s.isPlanner).length);
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(r) } }], usage: {} }) };
    };
}
const chat = (text) => ({ kind: 'player_chat', from: 'Alejo28mil', text, channel: 'public', routed_to: ['Mateo'] });
const USE_ON_OBSIDIAN = { name: 'useOn', params: { tool_name: 'netherite_pickaxe', target: { block_type: 'obsidian' } } };

/* ---------------- T45 ---------------- */

test('T45: useOn on a mine order is rerouted to collectBlocks of that block type', () => {
    const r = rerouteMiningAction({ orderText: 'pica este bloque de obsidiana', action: USE_ON_OBSIDIAN });
    assert.equal(r.rerouted, true);
    assert.deepEqual(r.action, { name: 'collectBlocks', params: { type: 'obsidian', num: 1 } });
});

test('T45: "pica este bloque" with a block just placed nearby breaks that exact block', () => {
    const r = rerouteMiningAction({ orderText: 'oye pica este bloque', action: { name: 'useOn', params: { tool_name: 'hand' } },
        recentPlaced: [{ agent: 'Mateo', kind: 'placed', name: 'obsidian', x: 56, y: 68, z: -106, t: Date.now() - 3000 }] });
    assert.equal(r.rerouted, true);
    assert.deepEqual(r.action, { name: 'placeBlockAt', params: { type: 'air', x: 56, y: 68, z: -106 } });
});

test('T45: follow-up without a mining verb still reroutes while the mining order is open', () => {
    const r = rerouteMiningAction({ orderText: 'no no eres un mentiroso si te veo que estas dando vueltas', openMineOrder: 'pica este bloque de obsidiana', action: USE_ON_OBSIDIAN });
    assert.equal(r.rerouted, true);
    assert.equal(r.action.name, 'collectBlocks');
});

test('T45: useOn is left alone when nobody asked to mine, and blocked when no block can be identified', () => {
    assert.equal(rerouteMiningAction({ orderText: 'usa el mechero en el portal', action: USE_ON_OBSIDIAN }).rerouted, false);
    const b = rerouteMiningAction({ orderText: 'pica eso', action: { name: 'activateBlock', params: {} } });
    assert.equal(b.blocked, true);
    assert.equal(b.action, null);
});

test('T45: mining failures hidden in Mindcraft output text are recognised with a factual reason', () => {
    assert.match(miningFailureReason('collectBlocks', 'Action output: No obsidian nearby to collect.'), /no encontré ningún bloque de obsidian/);
    assert.match(miningFailureReason('placeBlockAt', "Action output: Don't have right tools to break obsidian."), /herramienta adecuada.*obsidian/);
    assert.equal(miningFailureReason('collectBlocks', 'Action output: Collected 1 obsidian.'), null);
    assert.equal(miningSucceeded('placeBlockAt', 'Broke obsidian at x:56.0, y:68.0, z:-106.0.'), true);
    assert.equal(miningSucceeded('collectBlocks', 'No obsidian nearby to collect.'), false);
});

test('T45: the excuses from tonight are detected, a plain "ahí voy" is not', () => {
    assert.equal(isExcuseReply('¡Es que es obsidiana, tarda un poco!'), true);
    assert.equal(isExcuseReply('¡Es que la obsidiana es muy dura, espera un poco!'), true);
    assert.equal(isExcuseReply('¡Claro, ahí voy!'), false);
    assert.match(honestMiningLine({ target: 'obsidian', reason: 'no encontré ningún bloque de obsidian cerca' }), /^No pude picar el bloque de obsidian: no encontré/);
});

test('T45 wiring: brain reroutes the reflex useOn for obsidian and replaces the later excuse with the real failure', async () => {
    const bridge = fakeBridge((name) => name === 'collectBlocks'
        ? { result: 'Action output: No obsidian nearby to collect.', error: null }
        : { result: 'Action output: Used netherite_pickaxe on obsidian.', error: null });
    const replies = [
        { say: '¡Claro, ahí voy!', action: USE_ON_OBSIDIAN, plan: false },
        { say: '¡Es que es obsidiana, tarda un poco!', action: USE_ON_OBSIDIAN, plan: false },
    ];
    let i = 0;
    const seen = [];
    const logs = [];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, idleWander: false, arrivalNotice: false, log: (...a) => logs.push(a.join(' ')),
        fetch: mockFetch((req) => req.isPlanner ? { goal: 'x', steps: [], continue: false } : replies[Math.min(i++, replies.length - 1)], seen) });
    await brain.handle('Mateo', chat('pica este bloque de obsidiana'));
    await sleep(60);
    assert.ok(!bridge.cmds.some(c => c.name === 'useOn'), 'useOn must not run: ' + JSON.stringify(bridge.cmds));
    assert.ok(bridge.cmds.some(c => c.name === 'collectBlocks' && c.params.type === 'obsidian'), JSON.stringify(bridge.cmds));
    assert.ok(logs.some(l => /mining rerouted \(T45\)/.test(l)), logs.join('\n'));
    assert.ok(logs.some(l => /mining failed \(T45\)/.test(l)), logs.join('\n'));
    assert.equal(brain._recentResults('Mateo').at(-1).ok, false);
    await brain.handle('Mateo', chat('pero picalo?!!'));
    await sleep(60);
    const lines = said(bridge);
    assert.ok(!lines.includes('¡Es que es obsidiana, tarda un poco!'), JSON.stringify(lines));
    assert.ok(lines.some(l => /^No pude picar/.test(l) && /obsidian/.test(l)), JSON.stringify(lines));
    assert.ok(seen.some(s => /LAST MINING ATTEMPT FAILED/.test(s.user)), 'failure reason reaches the model context');
    assert.ok(!bridge.cmds.some(c => c.name === 'useOn'));
});

/* ---------------- T48 player death ---------------- */

test('T48: parsePlayerDeathLine reads who died and who killed them', () => {
    assert.deepEqual(parsePlayerDeathLine('Mateo game-event player-died - : Alejo28mil was slain by Mateo'),
        { agent: 'Mateo', type: 'game_player_died', player: 'Alejo28mil', killer: 'Mateo', message: 'Alejo28mil was slain by Mateo' });
    assert.equal(parsePlayerDeathLine('Mateo game-event player-died - : Alejo28mil was slain by Mateo using [Netherite Sword]').killer, 'Mateo');
    assert.equal(parsePlayerDeathLine('Mateo game-event player-died - : Alejo28mil fue asesinado por Mateo').killer, 'Mateo');
    assert.equal(parseDeathMessage('Steve fell from a high place').killer, null);
    assert.equal(parsePlayerDeathLine('Agent died:  Mateo was slain by Alejo28mil'), null);
});

test('T48 wiring: a player slain by the bot is remembered and the bot reacts once; duplicates are ignored', async () => {
    const bridge = fakeBridge();
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, idleWander: false, arrivalNotice: false, log: () => {},
        fetch: mockFetch(() => ({ say: 'Ups, perdón, te maté.', action: null, plan: false }), seen) });
    brain.holdsLease = () => true;
    const ev = { type: 'game_player_died', agent: 'Mateo', detail: { player: 'Alejo28mil', killer: 'Mateo', message: 'Alejo28mil was slain by Mateo', source: 'game' } };
    brain.onGameEvent(ev);
    brain.onGameEvent(ev);
    await sleep(400);
    const reactions = seen.filter(s => /you just killed Alejo28mil/.test(s.user));
    assert.equal(reactions.length, 1, 'exactly one reaction call');
    assert.ok(brain._bot('Mateo').hist.some(h => /EVENT: Alejo28mil died \(killed by you/.test(h.line)), JSON.stringify(brain._bot('Mateo').hist));
    assert.ok(said(bridge).includes('Ups, perdón, te maté.'));
});

test('T48 wiring: "Successfully killed player." in the attack result also tells the brain, and stops a running attack', async () => {
    const bridge = fakeBridge((name) => name === 'attack' ? { result: 'Action output: Successfully killed player. Picked up 1 items.', error: null } : { result: 'ok', error: null });
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, idleWander: false, arrivalNotice: false, log: () => {},
        fetch: mockFetch(() => ({ say: 'Jaja.', action: null, plan: false }), seen) });
    const p = brain._fire('Mateo', { name: 'attack', params: { target: { player: 'Alejo28mil' }, num: 1 } });
    await p;
    // the attack command already returned; a follow/chase of the dead player may still be running
    brain._bot('Mateo').action = { name: 'follow', params: { target: { player: 'Alejo28mil' } }, done: false };
    brain._playerDied('Mateo', { player: 'Alejo28mil', killer: 'Mateo', message: 'Alejo28mil was slain by Mateo' });
    await sleep(400);
    assert.equal(brain._bot('Mateo').last_kill?.player, 'Alejo28mil');
    assert.ok(bridge.cmds.some(c => c.name === 'stop'), 'chase of the killed player stopped: ' + JSON.stringify(bridge.cmds));
    assert.equal(seen.filter(s => /you just killed Alejo28mil/.test(s.user)).length, 1);
});

test('T48 wiring: a player killed by someone else is noted but gets no kill reaction', async () => {
    const bridge = fakeBridge();
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, idleWander: false, arrivalNotice: false, log: () => {},
        fetch: mockFetch(() => ({ say: 'x', action: null, plan: false }), seen) });
    brain.onGameEvent({ type: 'game_player_died', agent: 'Mateo', detail: { player: 'Steve', killer: 'Zombie', message: 'Steve was slain by Zombie', source: 'game' } });
    await sleep(400);
    assert.equal(seen.length, 0);
    assert.ok(brain.world_events.some(e => /Steve died \(killed by Zombie\)/.test(e.text)));
});

/* ---------------- T48 block changes ---------------- */

test('T48: parseBlockChangeLine', () => {
    assert.deepEqual(parseBlockChangeLine('Mateo world-event block_placed obsidian 12,64,-5'), { agent: 'Mateo', kind: 'placed', name: 'obsidian', x: 12, y: 64, z: -5 });
    assert.equal(parseBlockChangeLine('Mateo world-event block_broken stone -1,70,3').kind, 'broken');
    assert.equal(parseBlockChangeLine('Mateo game-event hurt x : health 1'), null);
});

test('T48: ring buffer caps at 15, expires after 30 s, dedupes coords and drops noise', () => {
    const buf = new RecentBlockChanges({ max: 15, ttl_ms: 30000 });
    const t0 = 1_000_000;
    for (let i = 0; i < 20; i++) buf.add({ agent: 'Mateo', kind: 'placed', name: 'stone', x: i, y: 64, z: 0 }, t0 + i);
    assert.equal(buf.recent('Mateo', t0 + 20).length, 15);
    assert.equal(buf.recent('Mateo', t0 + 20)[0].x, 5);
    buf.add({ agent: 'Mateo', kind: 'placed', name: 'obsidian', x: 5, y: 64, z: 0 }, t0 + 30);
    const same = buf.recent('Mateo', t0 + 31).filter(c => c.x === 5);
    assert.equal(same.length, 1);
    assert.equal(same[0].name, 'obsidian');
    assert.equal(buf.add({ agent: 'Mateo', kind: 'placed', name: 'water', x: 1, y: 1, z: 1 }, t0 + 31), false);
    assert.equal(buf.add({ agent: 'Mateo', kind: 'broken', name: 'short_grass', x: 2, y: 1, z: 1 }, t0 + 31), false);
    assert.equal(buf.recent('Mateo', t0 + 30 + 30001).length, 0, 'TTL 30 s');
});

test('T48: prompt line names the recent placed block with exact coordinates and age', () => {
    const buf = new RecentBlockChanges();
    const now = Date.now();
    buf.add({ agent: 'Mateo', kind: 'placed', name: 'obsidian', x: 12, y: 64, z: -5 }, now - 4000);
    buf.add({ agent: 'Mateo', kind: 'broken', name: 'dirt', x: 1, y: 64, z: 1 }, now - 2000);
    const line = buf.promptLine('Mateo', now);
    assert.match(line, /^Recent nearby blocks placed: obsidian at \(12, 64, -5\) \(4s ago\)/);
    assert.doesNotMatch(line, /dirt/);
    assert.equal(buf.promptLine('andy', now), '');
});

test('T48 wiring: recent placed blocks reach the model only when a player speaks, and "pica este bloque" breaks that block', async () => {
    const bridge = fakeBridge((name) => name === 'placeBlockAt' ? { result: 'Action output: Broke obsidian at x:56.0, y:68.0, z:-106.0.', error: null } : { result: 'ok', error: null });
    bridge.block_changes.add({ agent: 'Mateo', kind: 'placed', name: 'obsidian', x: 56, y: 68, z: -106 });
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, idleWander: false, arrivalNotice: false, log: () => {},
        fetch: mockFetch(() => ({ say: 'Voy', action: { name: 'useOn', params: { tool_name: 'netherite_pickaxe' } }, plan: false }), seen) });
    brain.onGameEvent({ type: 'game_hurt', agent: 'Mateo', detail: { by: 'zombie', health: 19, source: 'game' } });
    await brain.handle('Mateo', chat('pica este bloque'));
    await sleep(60);
    const reflex = seen.find(s => !s.isPlanner && /pica este bloque/.test(s.user));
    assert.ok(reflex && /Recent nearby blocks placed: obsidian at \(56, 68, -106\)/.test(reflex.user), reflex?.user);
    assert.ok(bridge.cmds.some(c => c.name === 'placeBlockAt' && c.params.type === 'air' && c.params.x === 56 && c.params.y === 68 && c.params.z === -106), JSON.stringify(bridge.cmds));
    assert.ok(!bridge.cmds.some(c => c.name === 'useOn'));
    assert.equal(brain._bot('Mateo').mine_issue ?? null, null, 'successful break clears the mining issue');
});
