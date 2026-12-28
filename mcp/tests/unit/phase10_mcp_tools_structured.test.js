import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MindServerBridge } from '../../dist/bridge/index.js';
import { createServer } from '../../dist/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

async function connectTestServer(bridge) {
    const { server, loadSkill } = createServer(bridge, { brain: null, reflex: null });
    loadSkill({ skill: 'all' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '0.1.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, server, close: async () => { await client.close(); await server.close(); } };
}

function makeBridge(tmpDir, handlers = {}) {
    const bridge = new MindServerBridge({ storeDir: path.join(tmpDir, 'bots') });
    bridge.agents = [{ name: 'Mateo', in_game: true }];
    bridge.states = {
        Mateo: {
            name: 'Mateo',
            gameplay: { position: { x: 10, y: 64, z: 20 }, health: 20, hunger: 20 },
            surroundings: { below: 'oak_planks', legs: 'air', head: 'air', firstBlockAboveHead: 'oak_planks', indoors: true },
            inventory: { counts: { diamond_pickaxe: 1 } },
            nearby: {
                humanPlayers: ['Alejo28mil'],
                playerPositions: [{ name: 'Alejo28mil', pos: [12, 64, 20], distance: 2.0 }],
                notableBlocks: [],
                droppedItems: [],
            },
        },
    };
    bridge._ensureConnected = async () => true;
    bridge.getCommands = async () => [];
    bridge.cmds = [];
    bridge.runCommand = async (agent, name, params, opts) => {
        bridge.cmds.push({ agent, name, params, opts });
        if (handlers.runCommand) return handlers.runCommand(agent, name, params, opts);
        return { result: 'ok', error: null };
    };
    return bridge;
}

test('MCP memory tools persist across separate server instances with the external MCP host agent', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-mem-'));
    try {
        const b1 = makeBridge(tmp);
        const c1 = await connectTestServer(b1);
        const saved = await c1.client.callTool({ name: 'remember', arguments: { agent: 'Mateo', category: 'place', key: 'place:home', fact: 'Alejo house', coords: [100, 64, -50] } });
        assert.equal(saved.isError, undefined);
        assert.equal(saved.structuredContent.saved.key, 'place:home');
        assert.match(saved.structuredContent.saved.text, /\[100,64,-50\]/);
        await c1.close();

        const b2 = makeBridge(tmp);
        const c2 = await connectTestServer(b2);
        const recalled = await c2.client.callTool({ name: 'recall_memory', arguments: { agent: 'Mateo', query: 'Alejo house', category: 'place' } });
        assert.equal(recalled.structuredContent.facts.length, 1);
        assert.equal(recalled.structuredContent.facts[0].key, 'place:home');

        const forgot = await c2.client.callTool({ name: 'forget_memory', arguments: { agent: 'Mateo', key: 'place:home' } });
        assert.equal(forgot.structuredContent.forgotten, true);
        const after = await c2.client.callTool({ name: 'recall_memory', arguments: { agent: 'Mateo', category: 'place' } });
        assert.equal(after.structuredContent.facts.length, 0);
        await c2.close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('get_state and wait_for_chat expose recent_block_changes, players_nearby, speaker_pos, indoors, and active_jobs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-vis-'));
    try {
        const bridge = makeBridge(tmp);
        bridge.block_changes.add({ agent: 'Mateo', kind: 'placed', name: 'obsidian', x: 11, y: 64, z: 20 });
        bridge._pushInbox({ agent: 'Mateo', from: 'Alejo28mil', text: 'break this', kind: 'player_chat', channel: 'public', routed_to: ['Mateo'] });
        const { client, close } = await connectTestServer(bridge);

        const st = await client.callTool({ name: 'get_state', arguments: { agent: 'Mateo' } });
        assert.equal(st.structuredContent.indoors, true);
        assert.equal(st.structuredContent.recent_block_changes.length, 1);
        assert.equal(st.structuredContent.recent_block_changes[0].block, 'obsidian');
        assert.deepEqual(st.structuredContent.recent_block_changes[0].pos, [11, 64, 20]);
        assert.equal(st.structuredContent.players_nearby[0].name, 'Alejo28mil');

        const chat = await client.callTool({ name: 'wait_for_chat', arguments: { agent: 'Mateo', timeout_ms: 50 } });
        assert.equal(chat.structuredContent.timed_out, false);
        assert.equal(chat.structuredContent.speaker_pos.name, 'Alejo28mil');
        assert.deepEqual(chat.structuredContent.speaker_pos.pos, [12, 64, 20]);
        assert.equal(chat.structuredContent.recent_block_changes[0].block, 'obsidian');
        assert.ok(Array.isArray(chat.structuredContent.active_jobs));
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('break_block verifies block change before and after digging', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-dig-'));
    try {
        let calls = 0;
        const bridgeOk = makeBridge(tmp, {
            runCommand: async (_a, name) => {
                if (name === 'blockAt') return { result: (++calls === 1 ? 'Block at (5, 64, 5): obsidian' : 'Block at (5, 64, 5): air'), error: null };
                if (name === 'placeBlockAt') return { result: 'Broke obsidian at x:5.0, y:64.0, z:5.0.', error: null };
                return { result: 'ok', error: null };
            },
        });
        const cOk = await connectTestServer(bridgeOk);
        const rOk = await cOk.client.callTool({ name: 'break_block', arguments: { agent: 'Mateo', x: 5, y: 64, z: 5 } });
        assert.equal(rOk.structuredContent.broken, true);
        assert.equal(rOk.structuredContent.block_before, 'obsidian');
        assert.equal(rOk.structuredContent.block_after, 'air');
        await cOk.close();

        const bridgeFail = makeBridge(tmp, {
            runCommand: async (_a, name) => {
                if (name === 'blockAt') return { result: 'Block at (5, 64, 5): obsidian', error: null };
                if (name === 'placeBlockAt') return { result: 'Cannot break obsidian at x:5.0, y:64.0, z:5.0: block is still obsidian.', error: null };
                return { result: 'ok', error: null };
            },
        });
        const cFail = await connectTestServer(bridgeFail);
        const rFail = await cFail.client.callTool({ name: 'break_block', arguments: { agent: 'Mateo', x: 5, y: 64, z: 5 } });
        assert.equal(rFail.structuredContent.broken, false);
        assert.equal(rFail.structuredContent.block_after, 'obsidian');
        await cFail.close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('background run_command is listed in wait_for_chat active_jobs and cancelled cleanly by cancel_job', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-bg-'));
    try {
        let release;
        const blocker = new Promise(r => { release = r; });
        const bridge = makeBridge(tmp, {
            runCommand: async (_a, name) => {
                if (name === 'collectBlocks') { await blocker; return { result: 'done', error: null }; }
                return { result: 'ok', error: null };
            },
        });
        const { client, close } = await connectTestServer(bridge);
        const jobRes = await client.callTool({ name: 'run_command', arguments: { agent: 'Mateo', name: 'collectBlocks', params: { type: 'oak_log', num: 10 }, background: true } });
        const jobId = jobRes.structuredContent.id;
        assert.equal(jobRes.structuredContent.status, 'running');

        const chat = await client.callTool({ name: 'wait_for_chat', arguments: { agent: 'Mateo', timeout_ms: 20 } });
        assert.equal(chat.structuredContent.active_jobs.length, 1);
        assert.equal(chat.structuredContent.active_jobs[0].id, jobId);

        const cancelRes = await client.callTool({ name: 'cancel_job', arguments: { id: jobId } });
        assert.equal(cancelRes.structuredContent.count, 1);
        assert.ok(bridge.cmds.some(c => c.name === 'stop'));
        assert.equal(bridge.jobStatus(jobId).status, 'cancelled');
        release();
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('enter_building verifies indoors status and distance honestly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-door-'));
    try {
        const bridge = makeBridge(tmp);
        const { client, close } = await connectTestServer(bridge);
        const inside = await client.callTool({ name: 'enter_building', arguments: { agent: 'Mateo', x: 10, y: 64, z: 20 } });
        assert.equal(inside.structuredContent.entered, true);
        assert.equal(inside.structuredContent.indoors, true);

        bridge.states.Mateo.surroundings.indoors = false;
        bridge.states.Mateo.gameplay.position = { x: 2, y: 64, z: 20 };
        const outside = await client.callTool({ name: 'enter_building', arguments: { agent: 'Mateo', x: 10, y: 64, z: 20 } });
        assert.equal(outside.structuredContent.entered, false);
        assert.equal(outside.structuredContent.indoors, false);
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
