import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Brain } from '../../dist/brain/index.js';
import { parseDeathMessage, parsePlayerDeathLine } from '../../dist/live/index.js';
import {
    miningFailureCode, miningSucceeded,
    parseBlockChangeLine, RecentBlockChanges, recentBlockChangesData,
} from '../../dist/world/index.js';

const SPEC = [
    { name: 'collectBlocks', params: [{ name: 'type', type: 'BlockName' }, { name: 'num', type: 'int' }] },
    { name: 'placeBlockAt', params: [{ name: 'type', type: 'BlockName' }, { name: 'x', type: 'int' }, { name: 'y', type: 'int' }, { name: 'z', type: 'int' }] },
    { name: 'attack', params: [{ name: 'target', type: 'Target', accepts: ['player', 'entity_type'] }] },
    { name: 'stop', params: [] },
    { name: 'say', params: [{ name: 'message', type: 'string' }] },
];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function fakeBridge(onCmd) {
    const cmds = [];
    return {
        cmds,
        block_changes: new RecentBlockChanges(),
        states: { Mateo: { gameplay: { position: { x: 55, y: 68, z: -106 }, health: 20, hunger: 20 }, inventory: { counts: { diamond_pickaxe: 1 } }, nearby: { humanPlayers: ['Alejo28mil'], notableBlocks: [], droppedItems: [] } } },
        agents: [{ name: 'Mateo', in_game: true }],
        chat_listeners: [], event_listeners: [],
        async getCommands() { return SPEC; },
        async runCommand(a, name, params) { cmds.push({ name, params }); return onCmd ? onCmd(name, params) : { result: 'ok', error: null }; },
        async setMode() {},
    };
}

function mockFetch(fn, seen = []) {
    return async (_url, init) => {
        const body = JSON.parse(init.body);
        const sys = body.messages[0].content, user = body.messages[1].content;
        const isPlanner = /You plan multi-step/.test(sys);
        seen.push({ isPlanner, user });
        const out = typeof fn === 'function' ? fn({ isPlanner, user }) : fn;
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(out) } }], usage: { total_tokens: 40 } }) };
    };
}

test('miningFailureCode classifies Mindcraft digging outputs without language hacks', () => {
    assert.equal(miningFailureCode('collectBlocks', "Action output: Don't have right tools to break obsidian.").code, 'missing_tool');
    assert.equal(miningFailureCode('collectBlocks', 'Action output: No obsidian nearby to collect.').code, 'not_found');
    assert.equal(miningFailureCode('placeBlockAt', 'Action output: Skipping block at (1,64,2) because it is air.').code, 'empty_target');
    assert.equal(miningFailureCode('collectBlocks', 'Action output: Collected 1 obsidian.'), null);
    assert.equal(miningSucceeded('placeBlockAt', 'Action output: Broke obsidian at x:1, y:64, z:2.'), true);
    assert.equal(miningSucceeded('collectBlocks', 'Action output: Collected 1 obsidian.'), true);
    assert.equal(miningSucceeded('collectBlocks', 'Action output: No obsidian nearby to collect.'), false);
});

test('parseDeathMessage and parsePlayerDeathLine parse structured JSON in any language', () => {
    const enPayload = JSON.stringify({ translate: 'death.attack.player', victim: 'Alejo28mil', killer: 'Mateo', message: 'Alejo28mil was slain by Mateo' });
    const esPayload = JSON.stringify({ translate: 'death.attack.player', victim: 'Alejo28mil', killer: 'Mateo', message: 'Alejo28mil fue asesinado por Mateo' });
    const jpPayload = JSON.stringify({ translate: 'death.attack.player', victim: 'Alejo28mil', killer: 'Mateo', message: 'Alejo28milはMateoに殺された' });
    for (const p of [enPayload, esPayload, jpPayload]) {
        const d = parseDeathMessage(p);
        assert.equal(d.player, 'Alejo28mil');
        assert.equal(d.killer, 'Mateo');
        assert.equal(d.translate, 'death.attack.player');
    }
    const ev = parsePlayerDeathLine('Mateo game-event player-died - : ' + jpPayload);
    assert.equal(ev.agent, 'Mateo');
    assert.equal(ev.type, 'game_player_died');
    assert.equal(ev.player, 'Alejo28mil');
    assert.equal(ev.killer, 'Mateo');
});

test('player-kill awareness: when Mateo kills a player via structured event, combat stops and brain reacts', async () => {
    const bridge = fakeBridge();
    const seen = [];
    const brain = new Brain(bridge, { apiKey: 't', enabled: true, idleWander: false, arrivalNotice: false, log: () => {}, fetch: mockFetch(() => ({ say: 'got you', action: null, plan: false }), seen) });
    const b = brain._bot('Mateo');
    b.action = { name: 'attack', params: { target: { player: 'Alejo28mil' } }, done: false };
    brain.onGameEvent({ type: 'game_player_died', agent: 'Mateo', detail: { player: 'Alejo28mil', killer: 'Mateo', translate: 'death.attack.player', message: 'Alejo28mil was slain by Mateo', source: 'game' } });
    await sleep(420);
    assert.ok(bridge.cmds.some(c => c.name === 'stop'));
    assert.ok(bridge.cmds.some(c => c.name === 'say'));
    assert.ok(seen.some(s => /killed Alejo28mil/i.test(s.user)));
});

test('block-change buffer: parses world-event lines, returns structured array, and expires after TTL', () => {
    const ev = parseBlockChangeLine('Mateo world-event block_placed obsidian 56,68,-106');
    assert.deepEqual(ev, { agent: 'Mateo', kind: 'placed', name: 'obsidian', x: 56, y: 68, z: -106 });
    assert.equal(parseBlockChangeLine('Mateo world-event block_broken stone 1,2,3').kind, 'broken');
    assert.equal(parseBlockChangeLine('Mateo chat-in public Alejo : hi'), null);
    const buf = new RecentBlockChanges({ ttl_ms: 30000 });
    const now = Date.now();
    buf.add({ agent: 'Mateo', kind: 'placed', name: 'obsidian', x: 12, y: 64, z: -5 }, now - 4000);
    buf.add({ agent: 'Mateo', kind: 'broken', name: 'dirt', x: 1, y: 64, z: 1 }, now - 2000);
    buf.add({ agent: 'Mateo', kind: 'placed', name: 'stone', x: 0, y: 64, z: 0 }, now - 40000);
    const structured = buf.recentStructured('Mateo', now);
    assert.equal(structured.length, 2);
    assert.deepEqual(structured[0], { action: 'broken', block: 'dirt', pos: [1, 64, 1], age_s: 2 });
    assert.deepEqual(structured[1], { action: 'placed', block: 'obsidian', pos: [12, 64, -5], age_s: 4 });
    assert.equal(recentBlockChangesData([], now).length, 0);
});
