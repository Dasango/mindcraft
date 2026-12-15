// Protocol tests: spawn the real server over stdio and speak actual MCP to it,
// the way Claude Code/OpenCode will. No Minecraft needed: with no MindServer up,
// start_bot must ask for a LAN address and command tools must fail cleanly.
// Run with: npm --prefix mcp test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server_path = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../server.js');
// A port nothing should be listening on, so "no bot" is deterministic. The runner's
// real MindServer uses 8099 by default; if 18099 happens to be taken the start_bot
// needs_input assertions still hold (they return before any connection attempt).
const TEST_MINDSERVER_PORT = '18099';

async function withClient(run) {
    const client = new Client({ name: 'mindcraft-mcp-test', version: '0.1.0' });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: [server_path],
        env: { ...process.env, MINDSERVER_PORT: TEST_MINDSERVER_PORT },
        stderr: 'ignore',
    });
    await client.connect(transport);
    try {
        return await run(client);
    } finally {
        await client.close().catch(() => {});
    }
}

const TEXT_TOOLS = ['start_bot', 'bot_status', 'stop_bot', 'list_agents', 'get_state', 'get_history', 'send_chat', 'set_mode', 'run_command'];

test('initialize answers with this server and lists the lifecycle tools before any bot exists', async () => {
    await withClient(async (client) => {
        assert.equal(client.getServerVersion()?.name, 'mindcraft-mcp');
        const { tools } = await client.listTools();
        const names = tools.map(t => t.name);
        for (const tool of TEXT_TOOLS) assert.ok(names.includes(tool), `missing tool ${tool}`);
        // per-command tools only exist once a bot is in game and its spec is known
        assert.ok(!names.includes('stats'), 'dynamic tools must not be there before a bot joins');
        assert.ok(!names.includes('collectBlocks'));
        const start = tools.find(t => t.name === 'start_bot');
        assert.match(start.description, /LAN|Open to LAN/);
        assert.equal(start.inputSchema.properties.lan_address.type, 'string');
    });
});

test('start_bot without an address asks for the LAN address instead of guessing one', async () => {
    await withClient(async (client) => {
        const res = await client.callTool({ name: 'start_bot', arguments: {} });
        assert.notEqual(res.isError, true, 'needs_input is a question for the user, not a failure');
        assert.equal(res.structuredContent?.status, 'needs_input');
        assert.deepEqual(res.structuredContent?.needs_input?.missing, ['lan_address']);
        assert.match(res.content[0].text, /Open to LAN/);
    });
});

test('start_bot with a host but no port asks only for the port', async () => {
    await withClient(async (client) => {
        const res = await client.callTool({ name: 'start_bot', arguments: { host: '192.168.1.42' } });
        assert.equal(res.structuredContent?.status, 'needs_input');
        assert.deepEqual(res.structuredContent?.needs_input?.missing, ['port']);
    });
});

test('run_command with no bot running is a clean tool error, and the server stays alive', async () => {
    await withClient(async (client) => {
        const res = await client.callTool({ name: 'run_command', arguments: { name: 'stats' } });
        assert.equal(res.isError, true);
        assert.match(res.content[0].text, /not reachable|No agent|not in game/i);
        // still answering after the failed call
        const { tools } = await client.listTools();
        assert.ok(tools.some(t => t.name === 'run_command'));
    });
});

test('an unknown tool is rejected and the server stays alive', async () => {
    await withClient(async (client) => {
        const rejected = await client.callTool({ name: 'flyToTheMoon', arguments: {} })
            .then(res => res.isError === true, () => true);
        assert.equal(rejected, true, 'an unknown tool must come back as an error, not a result');
        const { tools } = await client.listTools();
        assert.ok(tools.some(t => t.name === 'start_bot'));
    });
});

test('nothing but JSON-RPC ever reaches stdout', async () => {
    const child = spawn(process.execPath, [server_path], {
        env: { ...process.env, MINDSERVER_PORT: TEST_MINDSERVER_PORT },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
        const lines = [];
        child.stdout.setEncoding('utf8');
        let buffer = '';
        child.stdout.on('data', (chunk) => {
            buffer += chunk;
            let nl;
            while ((nl = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (line) lines.push(line);
            }
        });
        const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw-test', version: '0' } } });
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline && !lines.some(l => l.includes('"id":1'))) await new Promise(r => setTimeout(r, 50));
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        while (Date.now() < deadline && !lines.some(l => l.includes('"id":2'))) await new Promise(r => setTimeout(r, 50));
        assert.ok(lines.length >= 2, `expected initialize and tools/list answers, stdout lines: ${JSON.stringify(lines)}`);
        for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), `non-JSON on stdout: ${line}`);
        const list = JSON.parse(lines.find(l => l.includes('"id":2')));
        assert.ok(list.result.tools.some(t => t.name === 'start_bot'));
    } finally {
        child.kill();
    }
});
