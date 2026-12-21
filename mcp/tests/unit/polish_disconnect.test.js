import test from 'node:test';
import assert from 'node:assert/strict';
import { explainDisconnect } from '../../dist/live/index.js';
import { MindServerBridge } from '../../dist/bridge/index.js';

test('T03 explainDisconnect turns raw reasons into readable sentences', () => {
    assert.match(explainDisconnect('[LoginGuard] Network Error: Connection timed out or was lost.').reason, /timed out/);
    assert.match(explainDisconnect({ translate: 'multiplayer.disconnect.kicked' }).reason, /operator/);
    assert.match(explainDisconnect('socketClosed').reason, /LAN world closed/);
    assert.match(explainDisconnect({ translate: 'multiplayer.disconnect.duplicate_login' }).reason, /same name/);
    assert.match(explainDisconnect({ translate: 'multiplayer.disconnect.invalid_player_movement' }).reason, /invalid movement/);
    assert.match(explainDisconnect('something odd').reason, /^disconnected: something odd/);
});

class S { constructor() { this.h = {}; } on(e, cb) { (this.h[e] ??= []).push(cb); return this; } fire(e, ...a) { for (const cb of this.h[e] ?? []) cb(...a); } emit() {} timeout() { return this; } }

test('T03 the bot that left gets the logged reason (one event, right bot)', async () => {
    const s = new S();
    const bridge = new MindServerBridge({ mindserverPort: 8099, socketFactory: () => s });
    bridge.log = () => {};
    bridge.disconnect_wait_ms = 20; bridge.disconnect_orphan_ms = 200;
    const evs = []; bridge.event_listeners.push(e => evs.push(e));
    bridge._createSocket();
    s.fire('agents-status', [{ name: 'andy', in_game: true }, { name: 'beto', in_game: true }]);
    bridge._noteDisconnectReason('multiplayer.disconnect.kicked');
    bridge._noteDisconnectReason('Kicked by an operator');
    s.fire('agents-status', [{ name: 'andy', in_game: true }, { name: 'beto', in_game: false }]);
    await new Promise(r => setTimeout(r, 300));
    const d = evs.filter(e => e.type === 'bot_disconnected');
    assert.equal(d.length, 1);
    assert.equal(d[0].agent, 'beto');
    assert.match(d[0].detail.detail, /operator/);
});
