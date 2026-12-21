import test from 'node:test';
import assert from 'node:assert/strict';
import { Brain } from '../../dist/brain/index.js';

test('T15 cowardice only while idle: off as soon as an order action fires, back on after idle', async () => {
    const calls = [];
    let release;
    const bridge = { chat_listeners: [], event_listeners: [], states: {},
        setMode: async (n, m, on) => { calls.push(n + ' ' + m + ' ' + on); return {}; },
        runCommand: () => new Promise(r => { release = r; }) };
    const brain = new Brain(bridge, { log: () => {} });
    brain.idle_flee_ms = 20;
    const p1 = brain._fire('andy', { name: 'goToPlayer', params: {} });
    release({ result: 'ok' }); await p1;
    await new Promise(r => setTimeout(r, 60));
    assert.deepEqual(calls, ['andy cowardice true'], 'idle -> may flee');
    const p2 = brain._fire('andy', { name: 'collectBlocks', params: {} });
    assert.deepEqual(calls, ['andy cowardice true', 'andy cowardice false'], 'order -> no fleeing');
    brain._bot('andy').plan = { goal: 'x', steps: 2, at: 1 };
    release({ result: 'ok' }); await p2;
    await new Promise(r => setTimeout(r, 60));
    assert.equal(calls.length, 2, 'still in a plan -> stays off');
});
