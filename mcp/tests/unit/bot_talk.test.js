import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Brain } from '../../dist/brain/index.js';

function brain() {
    const bridge = { chat_listeners: [], event_listeners: [], agents: [{ name: 'andy', in_game: true }, { name: 'beto', in_game: true }],
        states: { beto: { action: { current: 'action:collectBlocks' } } } };
    const b = new Brain(bridge, { enabled: false, log: () => {} });
    b.calls = [];
    b.handle = (n, e) => { b.calls.push([n, e.from, e.channel, e.depth]); return Promise.resolve(); };
    return b;
}
const later = () => new Promise(r => setTimeout(r, 400));

test('T12: a bot naming another bot is heard by it, as bot chat, one hop', async () => {
    const b = brain();
    b._botHear('andy', 'Oye Beto, trae madera');
    b._botHear('andy', 'hola a todos');
    await later();
    assert.deepEqual(b.calls, [['beto', 'andy', 'bot', 1]]);
});

test('T12: no loops — same pair throttled, and hop 2 is the last', async () => {
    const b = brain();
    b._botHear('andy', 'beto ven');
    b._botHear('andy', 'beto otra vez');
    b._bot('beto').bot_depth = 2;
    b._botHear('beto', 'andy ok');
    await later();
    assert.equal(b.calls.length, 1);
});

test('T12: a name inside another word does not count', async () => {
    const b = brain();
    b._botHear('andy', 'alfabetos');
    await later();
    assert.equal(b.calls.length, 0);
});

test('T06: other bots line shows what each is doing and last said', () => {
    const b = brain();
    b._remember('beto', 'me (said): voy por madera');
    const line = b._otherBotsLine('andy');
    assert.match(line, /beto doing action:collectBlocks/);
    assert.match(line, /voy por madera/);
});
