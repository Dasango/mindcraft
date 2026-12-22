import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReactiveBrain, toolsForCategories } from '../../dist/brain/index.js';
import { resolveServerMode } from '../../dist/server/mode.js';
import { MindServerBridge } from '../../dist/bridge/mindserver.js';

function makeBridge(tmpDir) {
    const bridge = new MindServerBridge({ data_dir: tmpDir });
    bridge.socket = { connected: true, emit() {}, disconnect() {} };
    bridge.agents = [{ name: 'Mateo', in_game: true, status: 'online' }];
    bridge.states = {
        Mateo: {
            gameplay: { position: { x: 45, y: 65, z: -157 }, gamemode: 'creative' },
            surroundings: { indoors: true },
        },
    };
    bridge._ensureConnected = async () => true;
    bridge.listAgents = async () => bridge.agents;
    bridge.cmds = [];
    bridge.runCommand = async (_agent, name, params) => {
        bridge.cmds.push({ name, params });
        return { result: 'ok', error: null };
    };
    return bridge;
}

test('Stage 0 idle listening makes 0 LLM calls until player chat arrives', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-react-idle-'));
    try {
        const bridge = makeBridge(tmp);
        const brain = new ReactiveBrain(bridge, {
            dataDir: tmp,
            callLlm: async () => { throw new Error('should not call LLM while idle'); },
        });
        assert.equal(brain.llmCalls, 0);
        assert.equal(bridge.chat_listeners.length, 1);
        brain.stop();
        assert.equal(bridge.chat_listeners.length, 0);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('Stage 1 sends tiny payload without memory/tools and skips Stage 2 when needs_action:false', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-react-s1-'));
    try {
        const bridge = makeBridge(tmp);
        const calls = [];
        const brain = new ReactiveBrain(bridge, {
            dataDir: tmp,
            callLlm: async (req) => {
                calls.push(req);
                return JSON.stringify({ say: 'todo bien', needs_action: false, categories: [] });
            },
        });
        brain.memoryFor('Mateo').semantic.write('place', 'david_home', 'David home at 98,64,-145', { tier: 'permanent' });

        const res = await brain.handlePlayerChat({ agent: 'Mateo', from: 'David', text: 'hola mateo' });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].stage, 1);
        assert.equal(calls[0].user.includes('David home'), false);
        assert.equal(calls[0].system.includes('save_plan'), false);
        assert.equal(res.stage2, null);
        assert.deepEqual(res.spoke, ['todo bien']);
        assert.equal(bridge.cmds[0].name, 'say');
        assert.equal(bridge.cmds[0].params.message, 'todo bien');
        brain.stop();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('Stage 2 loads ONLY requested category tools and targeted memory, and respects silent:true', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-react-s2-'));
    try {
        const bridge = makeBridge(tmp);
        const calls = [];
        const brain = new ReactiveBrain(bridge, {
            dataDir: tmp,
            callLlm: async (req) => {
                calls.push(req);
                if (req.stage === 1) {
                    return JSON.stringify({
                        say: 'yendo',
                        needs_action: true,
                        categories: ['move'],
                        memory_query: 'David home',
                        memory_tiers: ['permanent'],
                    });
                }
                return JSON.stringify({
                    actions: [{ tool: 'enter_building', params: { x: 98, y: 64, z: -145, no_dig: true } }],
                    silent: true,
                    say: null,
                });
            },
        });
        const mem = brain.memoryFor('Mateo');
        mem.semantic.write('place', 'david_home', 'David home [98,64,-145]', { tier: 'permanent' });
        mem.semantic.write('goal', 'ephemeral_note', 'Temporary unrelated note', { tier: 'ephemeral' });

        const res = await brain.handlePlayerChat({ agent: 'Mateo', from: 'David', text: 'ven a mi casa' });
        assert.equal(calls.length, 2);
        assert.equal(res.stage2Payload.memories.length, 1);
        assert.equal(res.stage2Payload.memories[0].key, 'david_home');
        assert.deepEqual(res.stage2Payload.tools.map(t => t.category), toolsForCategories(['move']).map(t => t.category));
        assert.equal(res.stage2Payload.tools.some(t => t.name === 'save_plan'), false);
        assert.equal(res.stage2Payload.tools.some(t => t.name === 'enter_building'), true);
        assert.equal(res.stage2Payload.already_said, 'yendo');
        assert.deepEqual(res.spoke, ['yendo']);
        assert.equal(res.executed.length, 1);
        assert.equal(res.executed[0].tool, 'enter_building');
        brain.stop();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('MINDCRAFT_BRAIN=0 keeps server in agent-agnostic mode with zero API keys', () => {
    const mode = resolveServerMode({ MINDCRAFT_BRAIN: '0' });
    assert.equal(mode.brainEnabled, false);
    assert.equal(mode.mode, 'agent-agnostic');
});
