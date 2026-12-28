import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../../dist/server/create.js';
import { MindServerBridge } from '../../dist/bridge/mindserver.js';

async function connectTestServer(bridge) {
    const { server, loadSkill } = createServer(bridge);
    loadSkill({ skill: 'all' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.0.1' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, close: async () => { await client.close(); await server.close(); } };
}

function makeBridge(tmpDir, overrides = {}) {
    const bridge = new MindServerBridge({ storeDir: path.join(tmpDir, 'bots') });
    bridge.socket = { connected: true, emit() {}, disconnect() {} };
    bridge.agents = [{ name: 'Mateo', in_game: true, status: 'online' }];
    bridge.states = {
        Mateo: {
            gameplay: { position: { x: 10, y: 64, z: 20 }, health: 20, food: 20 },
            surroundings: { indoors: true },
            nearby: { playerPositions: [{ name: 'David', pos: [12, 64, 20], dist: 2 }] },
            modes: { door_closing: true, self_preservation: true, item_collecting: true },
        },
    };
    bridge._ensureConnected = async () => true;
    bridge.listAgents = async () => bridge.agents;
    bridge.getCommands = async () => [];
    bridge.cmds = [];
    bridge.runCommand = overrides.runCommand ?? (async (_agent, name, params) => {
        bridge.cmds.push({ name, params });
        return { result: 'ok', error: null };
    });
    return bridge;
}

test('MCP responses use compact JSON without pretty-print indentation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-compact-'));
    try {
        const bridge = makeBridge(tmp);
        const { client, close } = await connectTestServer(bridge);
        const res = await client.callTool({ name: 'get_state', arguments: { agent: 'Mateo' } });
        const rawText = res.content[0].text;
        assert.equal(rawText.includes('\n  '), false);
        assert.deepEqual(JSON.parse(rawText), res.structuredContent);
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('get_state omits modes by default and includes them when include_modes:true', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-modes-'));
    try {
        const bridge = makeBridge(tmp);
        const { client, close } = await connectTestServer(bridge);
        const compact = await client.callTool({ name: 'get_state', arguments: { agent: 'Mateo' } });
        assert.equal('modes' in compact.structuredContent, false);

        const full = await client.callTool({ name: 'get_state', arguments: { agent: 'Mateo', include_modes: true } });
        assert.equal(full.structuredContent.modes.door_closing, true);
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('start_bot omits saved_profile by default and includes it when include_profile:true', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-start-'));
    try {
        const bridge = makeBridge(tmp);
        bridge.connect = async () => {};
        bridge._waitForAgent = async () => true;
        bridge._savedProfile = () => ({ personality: 'friendly', task: { title: 'x' } });
        const { client, close } = await connectTestServer(bridge);

        const r1 = await client.callTool({ name: 'start_bot', arguments: { host: '127.0.0.1', port: 1212, username: 'Mateo' } });
        assert.equal(r1.structuredContent.status, 'running');
        assert.equal('saved_profile' in r1.structuredContent, false);

        const r2 = await client.callTool({ name: 'start_bot', arguments: { host: '127.0.0.1', port: 1212, username: 'Mateo', include_profile: true } });
        assert.equal(r2.structuredContent.saved_profile.personality, 'friendly');
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('wait_for_chat idle timeout returns compact payload with unread and continue:true', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-wait-'));
    try {
        const bridge = makeBridge(tmp);
        const { client, close } = await connectTestServer(bridge);
        const idle = await client.callTool({ name: 'wait_for_chat', arguments: { agent: 'Mateo', timeout_ms: 10 } });
        assert.equal(idle.structuredContent.timed_out, true);
        assert.equal(idle.structuredContent.continue, true);
        assert.equal(idle.structuredContent.unread, 0);
        assert.equal(idle.structuredContent.indoors, true);
        assert.equal('players_nearby' in idle.structuredContent, false);
        assert.equal('active_jobs' in idle.structuredContent, false);
        assert.equal('speaker_pos' in idle.structuredContent, false);
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('enter_building picks walkable adjacent air spot when target is a solid furnace and passes no_dig:true', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-enter-spot-'));
    try {
        const world = new Map([
            ['10,64,20', 'furnace'],
            ['10,65,20', 'air'],
            ['11,64,20', 'air'],
            ['11,65,20', 'air'],
            ['11,63,20', 'oak_planks'],
        ]);
        const bridge = makeBridge(tmp, {
            runCommand: async (_a, name, params) => {
                bridge.cmds.push({ name, params });
                if (name === 'blockAt') {
                    const b = world.get(`${params.x},${params.y},${params.z}`) ?? 'stone';
                    return { result: `Block at (${params.x}, ${params.y}, ${params.z}): ${b}`, error: null };
                }
                if (name === 'goTo') {
                    bridge.states.Mateo.gameplay.position = { x: 11, y: 64, z: 20 };
                    return { result: 'Found a path that breaks no blocks. You have reached at 11.5, 64, 20.5.', error: null };
                }
                return { result: 'ok', error: null };
            },
        });
        const { client, close } = await connectTestServer(bridge);
        const res = await client.callTool({ name: 'enter_building', arguments: { agent: 'Mateo', x: 10, y: 64, z: 20 } });
        assert.equal(res.structuredContent.entered, true);
        assert.deepEqual(res.structuredContent.standing_target, [11, 64, 20]);
        const goToCall = bridge.cmds.find(c => c.name === 'goTo');
        assert.deepEqual(goToCall.params.target.block_loc, [11, 64, 20]);
        assert.equal(goToCall.params.no_dig, true);
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('enter_building rejects destructive movements and reports recent_block_changes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-enter-dest-'));
    try {
        const bridge = makeBridge(tmp, {
            runCommand: async (_a, name, params) => {
                bridge.cmds.push({ name, params });
                if (name === 'goTo') {
                    bridge.block_changes.add({ agent: 'Mateo', kind: 'broken', name: 'furnace', x: 10, y: 64, z: 20 });
                    return { result: 'Path not found, but attempting to navigate anyway using destructive movements.', error: null };
                }
                return { result: 'ok', error: null };
            },
        });
        const { client, close } = await connectTestServer(bridge);
        const res = await client.callTool({ name: 'enter_building', arguments: { agent: 'Mateo', x: 10, y: 64, z: 20 } });
        assert.equal(res.structuredContent.entered, false);
        assert.equal(res.structuredContent.reason, 'blocks_broken_during_entry');
        assert.equal(res.structuredContent.recent_block_changes[0].block, 'furnace');
        assert.equal(res.structuredContent.recent_block_changes[0].action, 'broken');
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
