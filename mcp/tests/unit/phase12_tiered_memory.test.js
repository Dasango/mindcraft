import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MemoryManager, SemanticMemory } from '../../dist/memory/index.js';
import { MEMORY_TIER_TTL_MS } from '../../dist/types/index.js';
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

test('6 retention tiers expire at their exact TTLs while permanent never expires', () => {
    let t = 1_000_000;
    const mem = new SemanticMemory({ now: () => t });
    mem.write('place', 'home', 'Mateo house at 45,65,-157', { tier: 'permanent' });
    mem.write('goal', 'castle', 'Build northern castle', { tier: 'month' });
    mem.write('goal', 'today', 'Gather spruce wood today', { tier: 'day' });
    mem.write('goal', 'roof', 'Finish roof planks', { tier: 'hour' });
    mem.write('place', 'furnace', 'Smelting iron right now', { tier: 'minute' });
    mem.write('player', 'glance', 'Player crouched briefly', { tier: 'ephemeral' });

    assert.equal(mem.size(), 6);

    t += MEMORY_TIER_TTL_MS.ephemeral + 1;
    assert.deepEqual(mem.all().map(f => f.tier).sort(), ['day', 'hour', 'minute', 'month', 'permanent']);

    t = 1_000_000 + MEMORY_TIER_TTL_MS.minute + 1;
    assert.deepEqual(mem.all().map(f => f.tier).sort(), ['day', 'hour', 'month', 'permanent']);

    t = 1_000_000 + MEMORY_TIER_TTL_MS.hour + 1;
    assert.deepEqual(mem.all().map(f => f.tier).sort(), ['day', 'month', 'permanent']);

    t = 1_000_000 + MEMORY_TIER_TTL_MS.day + 1;
    assert.deepEqual(mem.all().map(f => f.tier).sort(), ['month', 'permanent']);

    t = 1_000_000 + MEMORY_TIER_TTL_MS.month + 1;
    assert.deepEqual(mem.all().map(f => f.tier), ['permanent']);
    assert.equal(mem.all()[0].key, 'home');
});

test('legacy v1 memory file migrates core facts to permanent tier without losing data', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-mem-mig-'));
    try {
        const filePath = SemanticMemory.defaultPath('Mateo', tmp);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify({
            version: 1,
            bot: 'Mateo',
            facts: [
                {
                    layer: 'semantic',
                    id: 'sem-1',
                    category: 'place',
                    key: 'place:home',
                    text: 'Mateo home [45,65,-157]',
                    importance: 'core',
                    createdAt: 1000,
                    updatedAt: 1000,
                },
            ],
        }), 'utf8');

        const mem = new SemanticMemory({ bot: 'Mateo', filePath, now: () => 1000 + 365 * 24 * 60 * 60 * 1000 });
        const all = mem.all();
        assert.equal(all.length, 1);
        assert.equal(all[0].id, 'sem-1');
        assert.equal(all[0].tier, 'permanent');
        assert.equal(all[0].expiresAt, null);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('upsert by key/id deduplicates and resolved:true drops completed temporary items', () => {
    let t = 5000;
    const mem = new SemanticMemory({ now: () => t });
    const first = mem.write('goal', 'build_wall', 'Build east wall', { tier: 'hour' });
    assert.equal(first.ok, true);
    const second = mem.write('goal', 'build_wall', 'Build east wall with oak', { tier: 'day' });
    assert.equal(second.ok, true);
    assert.equal(second.deduped, true);
    assert.equal(mem.size(), 1);
    assert.equal(mem.all()[0].tier, 'day');
    assert.equal(mem.all()[0].text, 'Build east wall with oak');

    const done = mem.write('goal', 'build_wall', 'Build east wall with oak', { resolved: true });
    assert.equal(done.ok, true);
    assert.equal(done.removed, 1);
    assert.equal(mem.size(), 0);
});

test('tier-filtered recall via MemoryManager and MCP remember/recall_memory tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-mem-mcp-'));
    try {
        const bridge = new MindServerBridge({ storeDir: path.join(tmp, 'bots') });
        bridge.agents = [{ name: 'Mateo', in_game: true, status: 'online' }];
        bridge.listAgents = async () => bridge.agents;
        bridge.getCommands = async () => [];
        const { client, close } = await connectTestServer(bridge);

        await client.callTool({ name: 'remember', arguments: { agent: 'Mateo', category: 'place', key: 'home', fact: 'David home', coords: [98, 64, -145], tier: 'permanent' } });
        await client.callTool({ name: 'remember', arguments: { agent: 'Mateo', category: 'goal', key: 'today_task', fact: 'Expand David house', tier: 'day' } });
        await client.callTool({ name: 'remember', arguments: { agent: 'Mateo', category: 'place', key: 'temp_spot', fact: 'Standing near furnace', tier: 'ephemeral' } });

        const onlyPerm = await client.callTool({ name: 'recall_memory', arguments: { agent: 'Mateo', tiers: ['permanent'] } });
        assert.equal(onlyPerm.structuredContent.facts.length, 1);
        assert.equal(onlyPerm.structuredContent.facts[0].key, 'home');

        const minDay = await client.callTool({ name: 'recall_memory', arguments: { agent: 'Mateo', min_tier: 'day' } });
        assert.equal(minDay.structuredContent.facts.length, 2);
        assert.deepEqual(minDay.structuredContent.facts.map(f => f.tier).sort(), ['day', 'permanent']);

        const resolved = await client.callTool({ name: 'remember', arguments: { agent: 'Mateo', category: 'goal', key: 'today_task', fact: 'Expand David house', resolved: true } });
        assert.equal(resolved.structuredContent.removed, 1);

        const afterResolve = await client.callTool({ name: 'recall_memory', arguments: { agent: 'Mateo', min_tier: 'day' } });
        assert.equal(afterResolve.structuredContent.facts.length, 1);
        await close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
