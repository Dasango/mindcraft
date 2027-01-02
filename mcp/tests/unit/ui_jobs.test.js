import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MindServerBridge } from '../../dist/bridge/index.js';
import { installUi, injectMcpUiHtml } from '../../dist/runtime/ui.js';

test('getJob returns one job by id and lists jobs by agent when id is omitted', () => {
    const bridge = new MindServerBridge({ mindserverPort: 8099 });
    bridge.log = () => {};
    const j1 = { id: 'job-1', agent: 'Mateo', name: 'stay', status: 'running', params: {}, _watchdog: null };
    const j2 = { id: 'job-2', agent: 'Other', name: 'stay', status: 'done', params: {}, _watchdog: null };
    bridge.jobs.set(j1.id, j1);
    bridge.jobs.set(j2.id, j2);
    assert.equal(bridge.getJob('job-1').id, 'job-1');
    assert.equal(bridge.getJob('job-1')._watchdog, undefined);
    const listed = bridge.getJob(undefined, 'Mateo');
    assert.deepEqual(listed.jobs.map(j => j.id), ['job-1']);
    assert.match(bridge.getJob('missing').error, /No job/);
});

test('installUi keeps get-view-frame single-flight and returns cached frame while busy', async () => {
    class FakeServer extends EventEmitter {
        attach() { return this; }
    }
    const fakeRequire = (id) => {
        if (id === 'socket.io') return { Server: FakeServer };
        throw new Error('unexpected require: ' + id);
    };
    installUi(fakeRequire, process.cwd());
    const io = new FakeServer();
    io.attach();
    const makeSocket = (auth = {}) => {
        const s = new EventEmitter();
        s.connected = true;
        s.handshake = { auth };
        s.flags = {};
        s.sent = [];
        s.emit = function (event, ...args) { s.sent.push({ event, args }); return true; };
        s.dispatch = function () {};
        return s;
    };
    const viewer = makeSocket({});
    const agent = makeSocket({});
    io.emit('connection', viewer);
    io.emit('connection', agent);
    viewer.dispatch(['listen-to-agents']);
    agent.dispatch(['login-agent', 'Mateo']);
    const replies = [];
    agent.emit('get-view-frame', (err, view) => replies.push({ err, view }));
    agent.emit('get-view-frame', (err, view) => replies.push({ err, view }));
    assert.equal(agent.sent.filter(x => x.event === 'get-view-frame').length, 1);
    await new Promise(r => setImmediate(r));
    assert.equal(replies.length, 1);
    assert.equal(replies[0].view.status, 'view loading');
    const pendingCb = agent.sent[0].args[agent.sent[0].args.length - 1];
    pendingCb(null, { frame: Buffer.from([1, 2, 3]) });
    assert.equal(replies.length, 2);
    assert.ok(Buffer.isBuffer(replies[1].view.frame));
    agent.emit('get-view-frame', (err, view) => replies.push({ err, view }));
    assert.equal(agent.sent.filter(x => x.event === 'get-view-frame').length, 1);
    await new Promise(r => setImmediate(r));
    assert.equal(replies.length, 3);
    assert.ok(Buffer.isBuffer(replies[2].view.frame));
});

test('installUi handles capture-view, get-agent-state, and injects MCP UI into index.html', () => {
    const repoRoot = path.resolve(process.cwd(), '..');
    const rawHtml = readFileSync(path.join(repoRoot, 'src/mindcraft/public/index.html'), 'utf8');
    const patchedHtml = injectMcpUiHtml(rawHtml);
    assert.ok(patchedHtml.includes("if (typeof openMcpSections === 'function') openMcpSections(agent);"));
    assert.ok(patchedHtml.includes("socket.emit('get-mcp-ui'"));
    assert.equal(injectMcpUiHtml(patchedHtml), patchedHtml);

    class FakeServer extends EventEmitter {
        attach() { return this; }
    }
    const fakeRequire = (id) => {
        if (id === 'socket.io') return { Server: FakeServer };
        throw new Error('unexpected require: ' + id);
    };
    installUi(fakeRequire, repoRoot);
    const httpServer = new EventEmitter();
    const io = new FakeServer();
    io.attach(httpServer);

    let status = 0;
    let body = '';
    const fakeRes = {
        writeHead(code) { status = code; },
        end(chunk) { body = chunk; },
    };
    httpServer.emit('request', { method: 'GET', url: '/' }, fakeRes);
    assert.equal(status, 200);
    assert.ok(body.includes("socket.emit('get-mcp-ui'"));

    const makeSocket = (auth = {}) => {
        const s = new EventEmitter();
        s.connected = true;
        s.handshake = { auth };
        s.flags = {};
        s.sent = [];
        s.timeout = () => ({ emit: (event, ...args) => s.emit(event, ...args) });
        s.emit = function (event, ...args) { s.sent.push({ event, args }); return true; };
        s.dispatch = function () {};
        return s;
    };
    const control = makeSocket({ mcp: true });
    const agent = makeSocket({});
    io.emit('connection', control);
    io.emit('connection', agent);

    let offlineView = null;
    control.dispatch(['capture-view', 'Mateo', {}, (res) => { offlineView = res; }]);
    assert.equal(offlineView.status, 'Mateo is not in game.');

    let offlineState = null;
    control.dispatch(['get-agent-state', 'Mateo', (res) => { offlineState = res; }]);
    assert.equal(offlineState.error, 'Mateo is not in game.');

    agent.dispatch(['login-agent', 'Mateo']);
    let liveView = null;
    control.dispatch(['capture-view', 'Mateo', { quality: 0.5 }, (res) => { liveView = res; }]);
    const viewCall = agent.sent.find(x => x.event === 'capture-view');
    assert.ok(viewCall);
    viewCall.args[1](null, { frame: Buffer.from([9]) });
    assert.ok(Buffer.isBuffer(liveView.frame));

    let liveState = null;
    control.dispatch(['get-agent-state', 'Mateo', (res) => { liveState = res; }]);
    const stateCall = agent.sent.find(x => x.event === 'get-full-state');
    assert.ok(stateCall);
    stateCall.args[0](null, { health: 20 });
    assert.equal(liveState.health, 20);
});

test('getRecentEvents peeks lifecycle events by seq without advancing drain cursor', () => {
    const bridge = new MindServerBridge({ mindserverPort: 8099 });
    bridge.log = () => {};
    bridge._recordLifecycleEvent('hurt', 'Mateo', { health: 14 }, '2026-12-31T00:00:00.000Z');
    bridge._recordLifecycleEvent('action_finished', 'Mateo', { action: 'goTo' }, '2026-12-31T00:00:05.000Z');
    const first = bridge.getRecentEvents(0, 'Mateo');
    assert.equal(first.events.length, 2);
    assert.equal(first.latest_seq, 2);
    const second = bridge.getRecentEvents(1, 'Mateo');
    assert.equal(second.events.length, 1);
    assert.equal(second.events[0].type, 'action_finished');
    const drained = bridge._drainLifecycleEvents('Mateo');
    assert.equal(drained.length, 2);
});

test('camera_loader redirects vision_interpreter ./camera.js to camera_proxy.js', async () => {
    const { resolve } = await import('../../dist/runtime/camera_loader.js');
    const hit = await resolve(
        './camera.js',
        { parentURL: 'file:///D:/git/learning_case/mindcraft/src/agent/vision/vision_interpreter.js' },
        async () => ({ url: 'fallback' }),
    );
    assert.equal(hit.shortCircuit, true);
    assert.ok(hit.url.endsWith('/dist/runtime/camera_proxy.js'));

    const miss = await resolve(
        './other.js',
        { parentURL: 'file:///D:/git/learning_case/mindcraft/src/agent/vision/vision_interpreter.js' },
        async () => ({ url: 'fallback' }),
    );
    assert.equal(miss.url, 'fallback');
});
