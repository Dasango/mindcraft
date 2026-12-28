import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
    loadMcpRuntimeConfig, isOffValue, BotEventBus,
    resolveServerMode, describeServerCapabilities,
} from '../../dist/index.js';

const mcp_root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const server_path = path.join(mcp_root, 'server.js');
const TEST_MINDSERVER_PORT = '18099';


test('phase5 config: defaults are agent-agnostic with safe typed values', () => {
    const cfg = loadMcpRuntimeConfig({});
    assert.equal(cfg.keepBotRunning, false);
    assert.equal(cfg.minecraftHost, null);
    assert.equal(cfg.minecraftPort, null);
    assert.equal(cfg.mindserverPort, 8080);
    assert.equal(cfg.dataDir, null);
    const mode = resolveServerMode({});
    assert.equal(mode.brainEnabled, false);
    assert.equal(mode.mode, 'agent-agnostic');
    assert.match(describeServerCapabilities(mode), /agent-agnostic/);
    assert.equal(isOffValue('0'), true);
    assert.equal(isOffValue(undefined), false);
});

test('phase5 config: parses host, ports, data dir and keep-running with fallbacks', () => {
    const cfg = loadMcpRuntimeConfig({
        MCP_KEEP_BOT_RUNNING: '1', MINDCRAFT_HOST: 'localhost', MINDCRAFT_PORT: '62198',
        MINDSERVER_PORT: '8099', MINDCRAFT_DATA_DIR: 'D:/data', MINDCRAFT_BOT_STORE_DIR: 'D:/bots',
    });
    assert.equal(cfg.keepBotRunning, true);
    assert.equal(cfg.minecraftHost, 'localhost');
    assert.equal(cfg.minecraftPort, 62198);
    assert.equal(cfg.mindserverPort, 8099);
    assert.equal(cfg.dataDir, 'D:/data');
    assert.equal(cfg.botStoreDir, 'D:/bots');
    const legacy = loadMcpRuntimeConfig({ MINECRAFT_HOST: '10.0.0.2', MINECRAFT_PORT: '25565', MINDCRAFT_MINDSERVER_PORT: '8100' });
    assert.equal(legacy.minecraftHost, '10.0.0.2');
    assert.equal(legacy.minecraftPort, 25565);
    assert.equal(legacy.mindserverPort, 8100);
    const bad = loadMcpRuntimeConfig({ MINDCRAFT_PORT: 'abc', MINDSERVER_PORT: '99999' });
    assert.equal(bad.minecraftPort, null);
    assert.equal(bad.mindserverPort, 8080);
});


const ev = (type, extra = {}) => ({ type, agent: 'Mateo', t: 1, ...extra });

test('phase5 bus: type listeners and wildcard listeners both receive events', () => {
    const bus = new BotEventBus();
    const got = [];
    bus.on('chat', e => got.push(['chat', e.message]));
    bus.on('game_hurt', e => got.push(['hurt', e.message]));
    bus.on('*', e => got.push(['*', e.type]));
    bus.emit(ev('chat', { message: 'hola' }));
    bus.emit(ev('game_died'));
    assert.deepEqual(got, [['chat', 'hola'], ['*', 'chat'], ['*', 'game_died']]);
    assert.equal(bus.listenerCount(), 3);
    assert.equal(bus.listenerCount('chat'), 1);
    assert.equal(bus.listenerCount('*'), 1);
    assert.equal(bus.listenerCount('bot_pickup'), 0);
});

test('phase5 bus: unsubscribe removes only that listener and is idempotent', () => {
    const bus = new BotEventBus();
    let a = 0, b = 0;
    const offA = bus.on('chat', () => { a++; });
    bus.on('chat', () => { b++; });
    bus.emit(ev('chat'));
    offA();
    offA();
    bus.emit(ev('chat'));
    assert.equal(a, 1);
    assert.equal(b, 2);
    assert.equal(bus.listenerCount('chat'), 1);
});

test('phase5 bus: a throwing listener never breaks other listeners or the emitter', async () => {
    const errors = [];
    const bus = new BotEventBus({ onError: (e) => errors.push(String(e?.message ?? e)) });
    const seen = [];
    bus.on('game_hurt', () => { throw new Error('boom'); });
    bus.on('game_hurt', () => { seen.push('second'); });
    bus.on('*', async () => { throw new Error('async boom'); });
    bus.on('*', () => { seen.push('wild'); });
    assert.doesNotThrow(() => bus.emit(ev('game_hurt')));
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(seen, ['second', 'wild']);
    assert.deepEqual(errors.sort(), ['async boom', 'boom']);
    const plain = new BotEventBus();
    let ok = false;
    plain.on('*', () => { throw new Error('x'); });
    plain.on('*', () => { ok = true; });
    assert.doesNotThrow(() => plain.emit(ev('chat')));
    assert.equal(ok, true);
});


async function runServer() {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'mcp-phase5-'));
    const env = { ...process.env, MINDSERVER_PORT: TEST_MINDSERVER_PORT, MINDCRAFT_BOT_STORE_DIR: path.join(tmp, 'bots') };
    const client = new Client({ name: 'phase5-test', version: '0.1.0' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [server_path], env, stderr: 'pipe' });
    let stderr = '';
    transport.stderr?.on('data', c => { stderr += String(c); });
    try {
        await client.connect(transport);
        transport.stderr?.on('data', c => { stderr += String(c); });
        const { tools } = await client.listTools();
        await new Promise(r => setTimeout(r, 400));
        return { names: tools.map(t => t.name), stderr };
    } finally {
        await client.close().catch(() => {});
        rmSync(tmp, { recursive: true, force: true });
    }
}

const CORE_TOOLS = ['start_bot', 'bot_status', 'stop_bot', 'list_agents', 'get_state', 'send_chat', 'wait_for_chat', 'solve_goal', 'batch_actions', 'run_command', 'load_skill'];

test('phase5 server: runs agent-agnostic without instantiating the brain', async () => {
    const r = await runServer();
    for (const tool of CORE_TOOLS) assert.ok(r.names.includes(tool), 'missing tool ' + tool);
    assert.ok(!r.names.includes('brain_status'), 'brain tools must not be registered without a brain');
    assert.ok(!r.names.includes('set_brain'));
    assert.match(r.stderr, /agent-agnostic/);
    assert.match(r.stderr, /brain: off \(not instantiated\)/);
    assert.match(r.stderr, /mindcraft-mcp running on stdio/);
    assert.doesNotMatch(r.stderr, /brain lease (taken|held)/);
});
