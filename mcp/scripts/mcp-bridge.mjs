import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const mcpRoot = path.resolve(here, '..');
const serverEntry = path.join(mcpRoot, 'server.js');

function argValue(flag, fallback) {
    const idx = process.argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
    return fallback;
}

const host = argValue('--host', process.env.MCP_BRIDGE_HOST ?? '127.0.0.1');
const port = Number(argValue('--port', process.env.MCP_BRIDGE_PORT ?? '8765'));
const mindserverPort = String(argValue('--mindserver-port', process.env.MINDSERVER_PORT ?? process.env.MINDCRAFT_MINDSERVER_PORT ?? '8080'));
const uiUrl = 'http://localhost:' + mindserverPort;
const vision = argValue('--vision', process.env.MCP_VISION ?? '0');

const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: mcpRoot,
    env: {
        ...process.env,
        MCP_KEEP_BOT_RUNNING: '1',
        MCP_VISION: vision,
        MINDSERVER_PORT: mindserverPort,
    },
    stderr: 'inherit',
});

const client = new Client({ name: 'mindcraft-http-bridge', version: '1.0.0' });
await client.connect(transport);

function sendJson(res, status, payload) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
}

let shuttingDown = false;
async function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    try { await new Promise((resolve) => server.close(() => resolve())); } catch { }
    try { await client.close(); } catch { }
    try { await transport.close(); } catch { }
    process.exit(code);
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://' + host + ':' + port);
    if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true, host, port, mindserver_port: Number(mindserverPort), ui_url: uiUrl, pid: process.pid });
        return;
    }
    if (req.method === 'GET' && url.pathname === '/tools') {
        try {
            const { tools } = await client.listTools();
            sendJson(res, 200, {
                ok: true,
                count: tools.length,
                tools: tools.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? null })),
            });
        } catch (e) {
            sendJson(res, 500, { ok: false, error: String(e?.message ?? e) });
        }
        return;
    }
    if (req.method === 'GET' && url.pathname === '/events') {
        try {
            const sinceRaw = Number(url.searchParams.get('since') ?? '0');
            const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
            const agent = url.searchParams.get('agent') || undefined;
            const args = agent ? { since, agent } : { since };
            const r = await client.callTool({ name: 'get_events', arguments: args }, undefined, { timeout: 10000 });
            const structured = r.structuredContent ?? {};
            sendJson(res, 200, {
                ok: !r.isError,
                latest_seq: structured.latest_seq ?? since,
                events: Array.isArray(structured.events) ? structured.events : [],
            });
        } catch (e) {
            sendJson(res, 500, { ok: false, error: String(e?.message ?? e) });
        }
        return;
    }
    if (req.method === 'POST' && url.pathname === '/shutdown') {
        sendJson(res, 200, { ok: true, shutting_down: true });
        setTimeout(() => { void shutdown(0); }, 50);
        return;
    }
    if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
        try {
            const parsed = JSON.parse(body || '{}');
            const name = parsed?.name;
            const args = parsed?.args ?? parsed?.arguments ?? {};
            const timeout = typeof parsed?.timeout_ms === 'number' && parsed.timeout_ms > 0 ? parsed.timeout_ms : 180000;
            if (!name || typeof name !== 'string') {
                sendJson(res, 400, { ok: false, error: 'Missing tool name' });
                return;
            }
            if (name === '__list') {
                const { tools } = await client.listTools();
                sendJson(res, 200, {
                    ok: true,
                    tools: tools.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? null })),
                });
                return;
            }
            const startedAt = Date.now();
            const r = await client.callTool({ name, arguments: args }, undefined, { timeout });
            const elapsedMs = Date.now() - startedAt;
            process.stderr.write('[bridge-call] ' + name + ' ok=' + (!r.isError) + ' ms=' + elapsedMs + ' args=' + JSON.stringify(args) + '\n');
            const text = (r.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
            if ((name === 'start_bot' || name === 'bot_status') && !r.isError && r.structuredContent?.status !== 'needs_input') {
                process.stderr.write('MindServer UI: ' + (r.structuredContent?.ui_url ?? uiUrl) + '\n');
            }
            sendJson(res, 200, {
                ok: !r.isError,
                isError: Boolean(r.isError),
                structured: r.structuredContent ?? null,
                text,
            });
        } catch (e) {
            sendJson(res, 500, { ok: false, error: String(e?.message ?? e) });
        }
    });
});

process.on('SIGINT', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });

server.listen(port, host, () => {
    process.stdout.write(JSON.stringify({ ready: true, host, port, mindserver_port: Number(mindserverPort), ui_url: uiUrl, pid: process.pid }) + '\n');
});
