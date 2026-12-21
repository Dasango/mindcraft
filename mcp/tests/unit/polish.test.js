import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { Brain, chatGate, restoreBrainMemory } from '../../dist/brain/index.js';
import { BotStore } from '../../dist/store/index.js';

test('T10 chatGate drops junk, command echoes, repeats, cross-bot echoes and floods', () => {
    const r = [];
    assert.equal(chatGate(r, 'andy', 'The command has no name', 0).ok, false);
    assert.equal(chatGate(r, 'andy', 'Exiting.', 0).ok, false);
    assert.equal(chatGate(r, 'andy', '!goToPlayer("x", 2)', 0).ok, false);
    assert.equal(chatGate(r, 'andy', 'Voy para alla!', 0).ok, true);
    assert.equal(chatGate(r, 'andy', 'voy para alla', 2000).ok, false, 'same bot repeats');
    assert.equal(chatGate(r, 'beto', 'Voy para alla!', 2500).ok, false, 'other bot echoes the same line');
    assert.equal(chatGate(r, 'beto', 'Ya voy', 2600).ok, true);
    assert.equal(chatGate(r, 'andy', 'Voy para alla!', 20000).ok, true, 'repeat allowed after 15 s');
    const f = [];
    assert.equal(chatGate(f, 'andy', 'uno', 0).ok, true);
    assert.equal(chatGate(f, 'andy', 'dos', 100).ok, true);
    assert.equal(chatGate(f, 'andy', 'tres', 200).ok, true);
    assert.equal(chatGate(f, 'andy', 'cuatro', 300).ok, false, 'flood');
});

test('T13 restoreBrainMemory tolerates blank and bad records', () => {
    assert.deepEqual(restoreBrainMemory({}).history, []);
    const m = restoreBrainMemory({ personality: 'grumpy', memory: [{ text: 'David likes oak' }], meta: { brain: { history: ['a', 3, 'b'], last_goal: 'build a house' } } });
    assert.deepEqual(m.history, ['a', 'b']);
    assert.equal(m.last_goal, 'build a house');
    assert.deepEqual(m.notes, ['David likes oak']);
});

test('T13 brain memory survives a new Brain (restart) through BotStore', async () => {
    const store = new BotStore(mkdtempSync(path.join(os.tmpdir(), 'brain-store-')));
    const mk = () => ({ store, chat_listeners: [], event_listeners: [], states: {}, runCommand: async () => ({}) });
    const b1 = new Brain(mk(), { log: () => {} });
    b1.persist_delay_ms = 5;
    b1._remember('andy', 'Alejo28mil: ven aca');
    b1._remember('andy', 'me (said): voy');
    b1._bot('andy').plan = { goal: 'cut 5 oak logs', at: 1, steps: 3 };
    b1._remember('andy', 'me: step 1 ok');
    await new Promise(r => setTimeout(r, 60));
    store.setProfile('andy', { personality: 'cheerful', note: 'David hates lava' });
    const b2 = new Brain(mk(), { log: () => {} });
    assert.deepEqual(b2._bot('andy').history, ['Alejo28mil: ven aca', 'me (said): voy', 'me: step 1 ok']);
    const ctx = b2._context('andy');
    assert.match(ctx, /Last session you were working on: cut 5 oak logs/);
    assert.match(ctx, /cheerful/);
    assert.match(ctx, /David hates lava/);
    assert.equal(b2._bot('beto').history.length, 0, 'per bot: beto has its own empty memory');
});
