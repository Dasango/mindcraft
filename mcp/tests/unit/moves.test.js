// Unit checks for src/agent/library/moves.js with a fake mineflayer bot (no server, no world).
// This only proves the control-state sequence and interruption; the visible result needs David's in-game test.
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import { dance, wander, glance, stepAhead } from '../../../src/agent/library/moves.js';
import { Brain, compactCommands } from '../../dist/brain/index.js';

function fakeBot() {
    const bot = {
        output: '', interrupt_code: false, controls: {}, log: [], looks: 0, swings: 0,
        entity: { position: new Vec3(0, 64, 0), yaw: 0, type: 'player', height: 1.8 },
        entities: {}, players: {},
        setControlState(k, v) { this.controls[k] = v; this.log.push(k + '=' + v); },
        clearControlStates() { for (const k of Object.keys(this.controls)) this.controls[k] = false; this.log.push('clear'); },
        look() { this.looks++; return Promise.resolve(); },
        lookAt() { this.looks++; return Promise.resolve(); },
        swingArm() { this.swings++; },
        pathfinder: { stop() {}, setGoal() {}, setMovements() {}, goto: () => new Promise(r => setTimeout(r, 50)) },
        world: {},   // "x,y,z" -> block name; default: stone below y 64, air above
        blockAt(p) { const k = p.x + ',' + p.y + ',' + p.z; const name = this.world[k] ?? (p.y < 64 ? 'stone' : 'air'); return { name, boundingBox: name === 'air' || /water|lava/.test(name) ? 'empty' : 'block' }; },
        dig() { this.dug = true; }, placeBlock() { this.placed = true; },
    };
    bot.entities.me = bot.entity;
    return bot;
}

test('dance shift toggles sneak many times, looks around and leaves no key pressed', async () => {
    const bot = fakeBot();
    const done = await dance(bot, 2, 'shift');
    assert.ok(done.length >= 1 && done.every(m => m === 'shift'));
    assert.ok(bot.log.filter(l => l === 'sneak=true').length >= 6);
    assert.ok(bot.looks >= 10);
    assert.ok(Object.values(bot.controls).every(v => v === false));
    assert.match(bot.output, /Danced \(shift\)/);
});

test('dance mix uses several moves and faces the nearest player', async () => {
    const bot = fakeBot();
    bot.entities.p = { type: 'player', position: new Vec3(3, 64, 0), height: 1.8 };
    const done = await dance(bot, 4, 'weird-style');
    assert.ok(new Set(done).size >= 2, 'moves: ' + done.join(','));
    assert.ok(bot.log.includes('jump=true'));
    assert.ok(bot.swings > 0);
});

test('dance stops quickly when interrupted (!stop / new order)', async () => {
    const bot = fakeBot();
    setTimeout(() => { bot.interrupt_code = true; }, 300);
    const t = Date.now();
    await dance(bot, 30, 'mix');
    assert.ok(Date.now() - t < 1500);
    assert.ok(Object.values(bot.controls).every(v => v === false));
});

test('wander walks and pauses, and stops on interrupt', async () => {
    const bot = fakeBot();
    setTimeout(() => { bot.interrupt_code = true; }, 1200);
    const done = await wander(bot, 60, 8);
    assert.ok(done.stroll + done.circle + done.pause >= 1);
    assert.match(bot.output, /Wandered/);
});

test('glance looks at a known player only', () => {
    const bot = fakeBot();
    assert.equal(glance(bot, 'nobody'), false);
    bot.players.David = { entity: { position: new Vec3(1, 64, 1), height: 1.8 } };
    assert.equal(glance(bot, 'David'), true);
});

test('brain: dance/wander are offered to the model, glance is not, and the speaker is glanced at before the model answers', async () => {
    const spec = [{ name: '!dance', params: [{ name: 'seconds', type: 'int', optional: true }, { name: 'style', type: 'string', optional: true }] },
        { name: '!wander', params: [] }, { name: '!glance', params: [{ name: 'player_name', type: 'string' }] }];
    const cmds = compactCommands(spec);
    assert.match(cmds, /dance\(/); assert.match(cmds, /wander\(/); assert.doesNotMatch(cmds, /glance/);
    const calls = [];
    const bridge = {
        chat_listeners: [], event_listeners: [], agents: [{ name: 'andy', in_game: true }],
        states: { andy: { nearby: { humanPlayers: ['David'], botPlayers: [] } } },
        getCommands: async () => spec,
        runCommand: async (bot, name, params) => { calls.push(name + ' ' + JSON.stringify(params)); return { result: 'ok' }; },
    };
    const fetch = async () => { calls.push('MODEL'); return { ok: true, json: async () => ({ choices: [{ message: { content: '{"say":"vamos","action":{"name":"dance","params":{"style":"shift"}},"plan":false}' } }], usage: {} }) }; };
    const brain = new Brain(bridge, { apiKey: 'x', enabled: true, fetch, log: () => {} });
    await brain.handle('andy', { kind: 'player_chat', from: 'David', text: 'perrea', channel: 'public', routed_to: ['andy'] });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(calls[0], 'glance {"player_name":"David"}');
    assert.equal(calls[1], 'MODEL');
    assert.ok(calls.some(c => c.startsWith('dance ')), calls.join(' | '));
});

test('stepAhead sees step-ups, walls, drops and lava (wander/dance never walk into them)', () => {
    const bot = fakeBot();            // facing yaw 0 = -z
    assert.equal(stepAhead(bot, 0), 'ok');
    bot.world['0,64,-1'] = 'stone';
    assert.equal(stepAhead(bot, 0), 'jump');
    bot.world['0,65,-1'] = 'stone';
    assert.equal(stepAhead(bot, 0), 'blocked');
    bot.world = { '0,63,-1': 'air', '0,62,-1': 'air' };
    assert.equal(stepAhead(bot, 0), 'unsafe');
    bot.world = { '0,63,-1': 'lava' };
    assert.equal(stepAhead(bot, 0), 'unsafe');
});

test('wander circles with the walk keys, turning as it goes, and never digs or places', async () => {
    const bot = fakeBot();
    const real = Math.random;
    Math.random = () => 0.5;          // forces a "circle" segment
    try {
        setTimeout(() => { bot.interrupt_code = true; }, 1500);
        const done = await wander(bot, 30, 8);
        assert.equal(done.circle, 1);
    } finally { Math.random = real; }
    assert.ok(bot.log.includes('forward=true'));
    assert.ok(bot.looks >= 5);
    assert.ok(!bot.dug && !bot.placed);
    assert.ok(Object.values(bot.controls).every(v => v === false));
});

test('dance spams sneak with clicks at the air', async () => {
    const bot = fakeBot();
    await dance(bot, 2, 'shift');
    assert.ok(bot.swings >= 6);
    assert.ok(!bot.dug && !bot.placed);
});
