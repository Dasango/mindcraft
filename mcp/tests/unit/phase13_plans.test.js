import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PlanStore, executePlan } from '../../dist/builder/plans.js';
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
            gameplay: { position: { x: 0, y: 64, z: 0 }, gamemode: overrides.gamemode ?? 'creative' },
            surroundings: { indoors: false },
            modes: { cheat: overrides.cheat ?? false },
        },
    };
    bridge._ensureConnected = async () => true;
    bridge.listAgents = async () => bridge.agents;
    bridge.getCommands = async () => [];
    bridge.fills = [];
    bridge.cmds = [];
    bridge.fillBlocksSafe = overrides.fillBlocksSafe ?? (async (_agent, params) => {
        bridge.fills.push(params);
        return { result: 'filled', error: null };
    });
    bridge.runCommand = overrides.runCommand ?? (async (_agent, name, params) => {
        bridge.cmds.push({ name, params });
        return { result: 'ok', error: null };
    });
    return bridge;
}

test('PlanStore saves, reloads, lists compact summaries without dumping ops unless requested', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-plans-'));
    try {
        const store = new PlanStore({ bot: 'Mateo', dataDir: tmp });
        const saved = store.save({
            name: 'Expand house',
            ops: [
                { op: 'clear', from: [10, 64, 10], to: [12, 66, 12] },
                { op: 'fill', from: [10, 63, 10], to: [12, 63, 12], block: 'oak_planks' },
            ],
        });
        assert.equal(saved.id, 'plan-1');
        assert.equal(saved.status, 'saved');
        assert.deepEqual(saved.progress, { completed: 0, total: 2 });

        const reloaded = new PlanStore({ bot: 'Mateo', dataDir: tmp });
        const compact = reloaded.list();
        assert.equal(compact.length, 1);
        assert.equal(compact[0].op_count, 2);
        assert.equal('ops' in compact[0], false);

        const full = reloaded.list({ includeOps: true });
        assert.equal(full[0].ops.length, 2);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('executePlan runs fill/box/clear via fillBlocksSafe in creative mode with progress tracking', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-plan-creative-'));
    try {
        const bridge = makeBridge(tmp, { gamemode: 'creative' });
        const store = new PlanStore({ bot: 'Mateo', dataDir: tmp });
        const plan = store.save({
            name: 'Small cabin',
            ops: [
                { op: 'box', from: [10, 64, 10], to: [14, 67, 14], wall: 'oak_planks', floor: 'cobblestone', roof: 'oak_planks', doorway: { side: 'south', width: 1, height: 2 } },
                { op: 'blocks', blocks: [{ x: 12, y: 65, z: 12, block: 'torch' }] },
            ],
        });
        const res = await executePlan(bridge, 'Mateo', store, plan.id);
        assert.equal(res.ok, true);
        assert.equal(res.mode, 'creative');
        assert.equal(res.status, 'completed');
        assert.equal(res.completed, 2);
        assert.ok(bridge.fills.length >= 5);
        assert.equal(store.get(plan.id).status, 'completed');
        assert.deepEqual(store.get(plan.id).progress, { completed: 2, total: 2 });
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('executePlan falls back to survival placeBlockAt and supports cancellation and resume', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-plan-surv-'));
    try {
        let cancelAfter = false;
        const bridge = makeBridge(tmp, {
            gamemode: 'survival',
            runCommand: async (_a, name, params) => {
                if (name === 'placeBlockAt') {
                    bridge.cmds.push({ name, params });
                    if (bridge.cmds.length === 2) cancelAfter = true;
                    return { result: 'Placed', error: null };
                }
                if (name === 'blockAt') {
                    return { result: `Block at (${params.x}, ${params.y}, ${params.z}): air`, error: null };
                }
                return { result: 'unsupported', error: null };
            },
        });
        const store = new PlanStore({ bot: 'Mateo', dataDir: tmp });
        const plan = store.save({
            name: 'Two pillars',
            ops: [
                { op: 'blocks', blocks: [{ x: 1, y: 64, z: 1, block: 'oak_planks' }, { x: 1, y: 65, z: 1, block: 'oak_planks' }] },
                { op: 'blocks', blocks: [{ x: 2, y: 64, z: 1, block: 'oak_planks' }] },
            ],
        });
        const cRes = await executePlan(bridge, 'Mateo', store, plan.id, { isCancelled: () => cancelAfter });
        assert.equal(cRes.ok, false);
        assert.equal(cRes.status, 'canceled');
        assert.equal(cRes.completed, 1);

        cancelAfter = false;
        const rRes = await executePlan(bridge, 'Mateo', store, plan.id, { resume: true });
        assert.equal(rRes.ok, true);
        assert.equal(rRes.status, 'completed');
        assert.equal(rRes.completed, 2);
        assert.equal(bridge.cmds.length, 3);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('MCP save_plan, list_plans, and execute_plan work end to end', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-plan-mcp-'));
    try {
        const bridge = makeBridge(tmp, { gamemode: 'creative' });
        const { client, close } = await connectTestServer(bridge);

        const saved = await client.callTool({
            name: 'save_plan',
            arguments: {
                agent: 'Mateo',
                name: 'Clear room',
                ops: [{ op: 'excavate', from: [5, 64, 5], to: [7, 66, 7] }],
            },
        });
        const planId = saved.structuredContent.plan.id;
        assert.equal(saved.structuredContent.plan.status, 'saved');

        const listed = await client.callTool({ name: 'list_plans', arguments: { agent: 'Mateo' } });
        assert.equal(listed.structuredContent.plans.length, 1);
        assert.equal('ops' in listed.structuredContent.plans[0], false);

        const exec = await client.callTool({ name: 'execute_plan', arguments: { agent: 'Mateo', id: planId, background: false } });
        assert.equal(exec.structuredContent.ok, true);
        assert.equal(exec.structuredContent.status, 'completed');
        assert.equal(bridge.fills.length, 1);
        assert.equal(bridge.fills[0].type, 'air');
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

