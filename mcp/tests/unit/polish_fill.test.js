import test from 'node:test';
import assert from 'node:assert/strict';
import { MindServerBridge } from '../../dist/bridge/index.js';

function setup() {
    const sent = [];
    const socket = { connected: true, on() { return this; }, timeout() { return this; },
        emit(ev, ...args) { const ack = args.find(a => typeof a === 'function'); if (ev === 'run-command') { sent.push(args[1].name); ack?.(null, { result: 'ok', error: null }); } } };
    const b = new MindServerBridge({ mindserverPort: 8099, socketFactory: () => socket });
    b.log = () => {};
    b.socket = socket;
    b.agents = [{ name: 'andy', in_game: true }];
    b.states = { andy: { gameplay: { position: { x: 5.9, y: 64, z: 3.5 } } } };
    b._state_at = { andy: Date.now() };
    return { b, sent };
}

test('T02 the body counts, not the centre block: a bot at x=5.9 is inside a box starting at x=6', () => {
    const { b } = setup();
    assert.equal(b._boxOccupants(6, 64, 0, 8, 66, 6).length, 1);
    assert.equal(b._boxOccupants(7, 64, 0, 8, 66, 6).length, 0);
});

test('T02 a raw fillBlocks run is guarded: the bot is walked out before the fill', async () => {
    const { b, sent } = setup();
    b._waitFreshState = async () => true;
    let moved = false;
    const orig = b._boxOccupants.bind(b);
    b._boxOccupants = (...a) => moved ? [] : orig(...a);
    const realRun = b.runCommand.bind(b);
    b.runCommand = async (agent, name, params, opts) => { if (name === 'goTo') moved = true; return realRun(agent, name, params, opts); };
    const r = await b.runCommand('andy', 'fillBlocks', { x1: 6, y1: 64, z1: 0, x2: 8, y2: 66, z2: 6, type: 'stone' });
    assert.equal(r.error, null);
    assert.deepEqual(sent, ['goTo', 'fillBlocks']);
});
