import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PlanStore, executePlan } from '../../dist/builder/plans.js';
import { IdleReflexLoop, resolveReflexConfig } from '../../dist/bridge/reflex_loop.js';
import { MindServerBridge } from '../../dist/bridge/mindserver.js';
import { createServer } from '../../dist/server/create.js';

class FakeSocket {
    constructor() {
        this.handlers = {};
        this.connected = true;
        this.emitted = [];
    }
    on(ev, cb) {
        (this.handlers[ev] ??= []).push(cb);
        return this;
    }
    fire(ev, ...args) {
        for (const cb of this.handlers[ev] ?? []) cb(...args);
    }
    emit(ev, ...args) {
        this.emitted.push({ ev, args });
        return this;
    }
    disconnect() {
        this.connected = false;
    }
    timeout() {
        return this;
    }
}

async function connectTestServer(bridge) {
    const { server, loadSkill } = createServer(bridge);
    loadSkill({ skill: 'all' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.1' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, close: async () => { await client.close(); await server.close(); } };
}

function makeBridge(tmpDir, overrides = {}) {
    const sock = overrides.socket ?? new FakeSocket();
    const bridge = new MindServerBridge({
        storeDir: path.join(tmpDir, 'bots'),
        socketFactory: () => sock,
        log: () => {},
        ...(overrides.logPath ? { logPath: overrides.logPath } : {}),
    });
    bridge.socket = sock;
    bridge.agents = overrides.agents ?? [{ name: 'Mateo', in_game: true, status: 'online' }];
    bridge.states = overrides.states ?? {
        Mateo: {
            gameplay: { position: { x: 10, y: 64, z: 10 }, health: 20, gamemode: overrides.gamemode ?? 'survival' },
            surroundings: { indoors: true, head: 'air', legs: 'air' },
            action: { isIdle: true, kind: 'idle', current: 'Idle' },
            nearby: { playerPositions: [], humanPlayers: ['David'], botPlayers: [], entityTypes: [] },
            modes: { cheat: false },
        },
    };
    bridge._ensureConnected = async () => true;
    bridge.listAgents = async () => bridge.agents;
    bridge.getCommands = async () => [];
    if (overrides.runCommand) bridge.runCommand = overrides.runCommand;
    return { bridge, sock };
}

test('executePlan in survival skips already-air and matching cells, tracks skipped/changed/failed, and resumes from per-block checkpoint', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-p15-plan-'));
    try {
        const world = new Map([
            ['0,64,0', 'air'],
            ['1,64,0', 'cave_air'],
            ['2,64,0', 'stone'],
            ['3,64,0', 'dirt'],
            ['4,64,0', 'bedrock'],
        ]);
        const placed = [];
        let cancelAfterFirstStone = false;
        const { bridge } = makeBridge(tmp, {
            gamemode: 'survival',
            runCommand: async (_a, name, params) => {
                if (name === 'scanBlocks') return { result: 'unsupported', error: null };
                if (name === 'blockAt') {
                    const b = world.get(`${params.x},${params.y},${params.z}`) ?? 'air';
                    return { result: `Block at (${params.x}, ${params.y}, ${params.z}): ${b}`, error: null };
                }
                if (name === 'placeBlockAt') {
                    placed.push({ x: params.x, y: params.y, z: params.z, type: params.type });
                    if (params.x === 2) {
                        world.set('2,64,0', 'air');
                        cancelAfterFirstStone = true;
                        return { result: 'Broke stone at (2, 64, 0)', error: null };
                    }
                    if (params.x === 4) {
                        return { result: 'Could not break bedrock (unbreakable)', error: null };
                    }
                    world.set(`${params.x},${params.y},${params.z}`, params.type);
                    return { result: 'Broke dirt', error: null };
                }
                return { result: 'ok', error: null };
            },
        });
        const store = new PlanStore({ bot: 'Mateo', dataDir: tmp });
        const plan = store.save({
            name: 'Excavate tunnel',
            ops: [{ op: 'excavate', from: [0, 64, 0], to: [4, 64, 0] }],
        });

        const first = await executePlan(bridge, 'Mateo', store, plan.id, {
            checkpointEvery: 1,
            isCancelled: () => cancelAfterFirstStone,
        });
        assert.equal(first.status, 'canceled');
        assert.equal(first.skipped, 2);
        assert.equal(first.changed, 1);
        assert.equal(placed.length, 1);
        assert.equal(placed[0].x, 2);
        assert.equal(store.get(plan.id).progress.current_op_block_index, 3);

        cancelAfterFirstStone = false;
        const second = await executePlan(bridge, 'Mateo', store, plan.id, {
            resume: true,
            checkpointEvery: 1,
        });
        assert.equal(second.ok, false);
        assert.equal(second.status, 'partial');
        assert.equal(second.skipped, 2);
        assert.equal(second.changed, 2);
        assert.equal(second.failed, 1);
        assert.equal(second.failed_count, 1);
        assert.deepEqual(placed.map(p => p.x), [2, 3, 4]);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('executePlan in survival uses batch scanBlocks to skip matching cells without per-cell blockAt', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-p15-scan-'));
    try {
        const calls = [];
        const scanText = [
            'Blocks from (0, 64, 0) to (1, 64, 1):',
            '- air: 3',
            '- stone: 1',
            'Map legend: .=air s=stone',
            'y=64:',
            '.s',
            '..',
        ].join('\n');
        const { bridge } = makeBridge(tmp, {
            gamemode: 'survival',
            runCommand: async (_a, name, params) => {
                calls.push({ name, params });
                if (name === 'scanBlocks') return { result: scanText, error: null };
                if (name === 'placeBlockAt') return { result: 'Broke stone', error: null };
                return { result: 'ok', error: null };
            },
        });
        const store = new PlanStore({ bot: 'Mateo', dataDir: tmp });
        const plan = store.save({
            name: 'Scan excavate',
            ops: [{ op: 'clear', from: [0, 64, 0], to: [1, 64, 1] }],
        });
        const res = await executePlan(bridge, 'Mateo', store, plan.id);
        assert.equal(res.ok, true);
        assert.equal(res.skipped, 3);
        assert.equal(res.changed, 1);
        assert.equal(calls.filter(c => c.name === 'blockAt').length, 0);
        const placements = calls.filter(c => c.name === 'placeBlockAt');
        assert.equal(placements.length, 1);
        assert.equal(placements[0].params.x, 1);
        assert.equal(placements[0].params.z, 0);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('bot disconnect and restart immediately fail running jobs and reset stale running plans', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-p15-disc-'));
    try {
        const sock = new FakeSocket();
        const { bridge } = makeBridge(tmp, {
            socket: sock,
            runCommand: () => new Promise(() => {}),
        });
        bridge._createSocket();
        sock.fire('agents-status', [{ name: 'Mateo', in_game: true }]);

        const store = new PlanStore({ bot: 'Mateo', dataDir: tmp });
        const plan = store.save({
            name: 'House expansion',
            ops: [{ op: 'clear', from: [0, 64, 0], to: [1, 64, 1] }],
        });
        store.updateProgress(plan.id, { status: 'running', progress: { completed: 0, total: 1 } });

        const job = bridge.startJob('Mateo', 'placeBlockAt', { type: 'air', x: 0, y: 64, z: 0 }, { timeout_ms: 55000 });
        assert.equal(bridge.jobStatus(job.id).status, 'running');

        sock.fire('agents-status', [{ name: 'Mateo', in_game: false }]);

        const after = bridge.jobStatus(job.id);
        assert.equal(after.status, 'error');
        assert.equal(after.error, 'bot_disconnected');
        const reloaded = new PlanStore({ bot: 'Mateo', dataDir: tmp }).get(plan.id);
        assert.equal(reloaded.status, 'failed');
        assert.equal(reloaded.lastError, 'bot_disconnected');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('lifecycle and damage events surface once in wait_for_chat and fleeFrom passes no_dig:true', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-p15-ev-'));
    try {
        const logPath = path.join(tmp, 'main.log');
        fs.writeFileSync(logPath, '', 'utf8');
        const cmds = [];
        const { bridge } = makeBridge(tmp, {
            logPath,
            runCommand: async (_a, name, params) => {
                cmds.push({ name, params });
                if (name === 'locate') return { result: 'David is at (12, 64, 10)', error: null };
                return { result: 'ok', error: null };
            },
        });
        const { client, close } = await connectTestServer(bridge);

        const idle1 = await client.callTool({ name: 'wait_for_chat', arguments: { agent: 'Mateo', timeout_ms: 10 } });
        assert.equal('events' in idle1.structuredContent, false);

        fs.appendFileSync(logPath, 'Agent process restarted for Mateo: Infinite action loop detected\n', 'utf8');
        bridge._pushEvent('bot_damaged', 'Mateo', { from_health: 20, to_health: 18, possible_sources: ['David'] });

        const withEvents = await client.callTool({ name: 'wait_for_chat', arguments: { agent: 'Mateo', timeout_ms: 10 } });
        assert.ok(Array.isArray(withEvents.structuredContent.events));
        const types = withEvents.structuredContent.events.map(e => e.type);
        assert.ok(types.includes('bot_restarted'));
        assert.ok(types.includes('hurt'));

        const drained = await client.callTool({ name: 'wait_for_chat', arguments: { agent: 'Mateo', timeout_ms: 10 } });
        assert.equal('events' in drained.structuredContent, false);

        await bridge.fleeFrom('Mateo', { player: 'David' });
        const goToCall = cmds.find(c => c.name === 'goTo');
        assert.ok(goToCall);
        assert.equal(goToCall.params.no_dig, true);
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('IdleReflexLoop stays quiet during recent bridge activity or in-flight commands and allows indoors idle wander after 60s', async () => {
    let now = 100000;
    const ran = [];
    const bridge = {
        states: {
            Mateo: {
                gameplay: { health: 20, position: { x: 10, y: 64, z: 10 } },
                surroundings: { indoors: true, head: 'air', legs: 'air' },
                action: { isIdle: true, kind: 'idle' },
            },
        },
        agents: [{ name: 'Mateo', in_game: true }],
        jobs: new Map(),
        last_activity_at: { Mateo: now },
        in_flight_commands: { Mateo: 0 },
        runCommand: async (_a, name, params, opts) => {
            ran.push({ name, params, opts });
            return { result: 'ok', error: null };
        },
    };

    const cfg = resolveReflexConfig({ MCP_IDLE_MS: '65000' }, false);
    assert.equal(cfg.idleMs, 65000);

    const loop = new IdleReflexLoop(bridge, { now: () => now, log: () => {} });
    assert.equal(loop.idleMs, 60000);

    now += 45000;
    await loop.tick();
    assert.equal(ran.length, 0);

    now += 20000;
    bridge.in_flight_commands.Mateo = 1;
    await loop.tick();
    assert.equal(ran.length, 0);

    bridge.in_flight_commands.Mateo = 0;
    bridge.last_activity_at.Mateo = now - 10000;
    await loop.tick();
    assert.equal(ran.length, 0);

    now += 61000;
    await loop.tick();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(ran.length, 1);
    assert.equal(ran[0].name, 'wander');
    assert.equal(ran[0].opts._reflex, true);
});

test('bot_status and get_bot_memory return compact outputs by default and full data when requested', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-p15-compact-'));
    try {
        const { bridge } = makeBridge(tmp);
        for (let i = 0; i < 20; i++) {
            bridge.bot_output.push({ agent: 'Mateo', message: `line-${i}-` + 'x'.repeat(250), at: new Date().toISOString() });
        }
        bridge.store.get('Mateo');
        for (let i = 0; i < 15; i++) {
            bridge.store.setProfile('Mateo', { note: `note-${i}` });
            bridge.store.addEvent('Mateo', 'tick', { i });
        }
        const rec = bridge.store.get('Mateo');
        rec.lastKnownState = { huge: 'y'.repeat(2000) };
        bridge.store._write(rec);

        const { client, close } = await connectTestServer(bridge);

        const stCompact = await client.callTool({ name: 'bot_status', arguments: {} });
        const compactChars = stCompact.structuredContent.recent_bot_output.reduce((a, e) => a + e.message.length, 0);
        assert.ok(compactChars <= 1200);
        assert.ok(stCompact.structuredContent.recent_bot_output.length < 20);

        const stFull = await client.callTool({ name: 'bot_status', arguments: { full_log: true } });
        assert.equal(stFull.structuredContent.recent_bot_output.length, 20);

        const memCompact = await client.callTool({ name: 'get_bot_memory', arguments: { agent: 'Mateo' } });
        assert.equal(memCompact.structuredContent.memory.memory.length, 10);
        assert.equal(memCompact.structuredContent.memory.memory_total, 15);
        assert.equal(memCompact.structuredContent.memory.events.length, 10);
        assert.equal('lastKnownState' in memCompact.structuredContent.memory, false);

        const memFull = await client.callTool({ name: 'get_bot_memory', arguments: { agent: 'Mateo', full: true } });
        assert.equal(memFull.structuredContent.memory.memory.length, 15);
        assert.ok(memFull.structuredContent.memory.lastKnownState);

        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
