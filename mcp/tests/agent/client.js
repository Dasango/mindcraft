// A minimal MCP client for the in-world tests, shaped like harness.js's TestAgent:
// the runner drives the bot through it and asserts on results, while the harness
// socket (agent.state / agent.inventory / agent.outputs) stays the source of truth
// for what the bot actually did in the world.

import path from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server_path = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../server.js');

const textOf = (res) => (res?.content ?? [])
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('\n');

export class McpTestClient {
    constructor(options = {}) {
        this.mindserver_port = options.mindserverPort ?? 8099;
        this.log_lines = [];
        this.client = new Client({ name: 'mindcraft-mcp-test-client', version: '0.1.0' });
        this.transport = new StdioClientTransport({
            command: process.execPath,
            args: [options.serverPath ?? server_path],
            env: { ...process.env, MINDSERVER_PORT: String(this.mindserver_port) },
            stderr: 'pipe',
        });
        if (this.transport.stderr) {
            this.transport.stderr.setEncoding?.('utf8');
            this.transport.stderr.on?.('data', (chunk) => {
                for (const line of String(chunk).split('\n')) if (line.trim()) this.log_lines.push(line);
            });
        }
    }

    async connect() {
        await this.client.connect(this.transport);
        return this;
    }

    /** Closes the client. Closing the transport ends the server's stdin, which stops its spawned bot. */
    async close() {
        await this.client.close().catch(() => {});
    }

    async listTools() {
        const { tools } = await this.client.listTools();
        return tools;
    }

    async toolNames() {
        return (await this.listTools()).map(t => t.name);
    }

    /** Raw tool call: {text, structured, isError, raw}. Never throws for a tool-level error. */
    async call(name, args = {}) {
        // start_bot legitimately takes tens of seconds while the bot joins; the SDK
        // client's 60s default request timeout is shorter than that.
        const raw = await this.client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
        return { text: textOf(raw), structured: raw.structuredContent ?? null, isError: raw.isError === true, raw };
    }

    /** Tool call that fails the test (by throwing) when the tool reports an error. */
    async callOk(name, args = {}) {
        const res = await this.call(name, args);
        if (res.isError) throw new Error(`${name} failed: ${res.text}`);
        return res;
    }

    /** Runs a bot command through its typed per-command tool when one is listed, else run_command. */
    async cmd(name, params = {}) {
        const names = await this.toolNames();
        if (names.includes(name)) return this.callOk(name, params);
        return this.callOk('run_command', { name, params });
    }

    /** The generic run_command tool, errors included: {text, isError, ...}. */
    async run(name, params = {}) {
        return this.call('run_command', { name, params });
    }

    /** Starts a long-running command without waiting for it. `.done` resolves when the call returns. */
    startCmd(name, params = {}) {
        const call = { result: null, error: null, done: null };
        call.done = this.cmd(name, params)
            .then(res => { call.result = res; return res; })
            .catch(err => { call.error = err; return null; });
        return call;
    }

    getLogText() {
        return this.log_lines.join('\n');
    }
}
