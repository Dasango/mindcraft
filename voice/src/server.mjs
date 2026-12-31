import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { BridgeClient } from './bridge-client.mjs';
import { VoiceSession } from './voice-session.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', 'public');
const indexHtmlPath = path.join(publicDir, 'index.html');

function argValue(flag, fallback) {
    const idx = process.argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
    return fallback;
}

const host = argValue('--host', process.env.VOICE_HOST ?? '127.0.0.1');
const port = Number(argValue('--port', process.env.VOICE_PORT ?? '8090'));
const bridgeUrl = argValue('--bridge', process.env.MCP_BRIDGE_URL ?? 'http://127.0.0.1:8765');
const agentName = argValue('--agent', process.env.VOICE_AGENT_NAME ?? 'Mateo');
const playerName = argValue('--player', process.env.VOICE_PLAYER_NAME ?? 'Alejo28mil');
const voiceName = argValue('--voice', process.env.GEMINI_VOICE_NAME ?? 'Puck');
const model = argValue('--model', process.env.GEMINI_LIVE_MODEL ?? 'models/gemini-2.5-flash-native-audio-latest');

const probeBridge = new BridgeClient({ baseUrl: bridgeUrl });

function sendJson(res, status, payload) {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(payload));
}

const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://' + host + ':' + port);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        try {
            const html = fs.readFileSync(indexHtmlPath, 'utf8');
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.end(html);
        } catch (err) {
            sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
        }
        return;
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
        const bh = await probeBridge.health();
        sendJson(res, 200, {
            ok: true,
            voice_url: 'http://' + host + ':' + port,
            bridge_url: bridgeUrl,
            bridge_online: bh.ok,
            ui_url: bh.ui_url,
            agent: agentName,
            player: playerName,
            model,
            has_api_key: Boolean(process.env.GEMINI_API_KEY),
        });
        return;
    }
    sendJson(res, 404, { ok: false, error: 'Not found' });
});

const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

function wsSend(ws, msg) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

wss.on('connection', (ws) => {
    let session = null;

    const startSession = async (opts = {}) => {
        if (session) session.stop();
        session = new VoiceSession({
            bridgeUrl,
            agentName: opts.agent ?? agentName,
            playerName: opts.player ?? playerName,
            voiceName: opts.voice ?? voiceName,
            model,
        });

        session.on('session_started', (info) => wsSend(ws, { type: 'session_started', ...info }));
        session.on('bridge_status', (st) => wsSend(ws, { type: 'bridge_status', ...st }));
        session.on('transcript', (tr) => wsSend(ws, { type: 'transcript', ...tr }));
        session.on('tool_call', (tc) => wsSend(ws, { type: 'tool_call', ...tc }));
        session.on('turn_latency', (lat) => wsSend(ws, { type: 'turn_latency', ...lat }));
        session.on('interrupted', () => wsSend(ws, { type: 'interrupted' }));
        session.on('turn_complete', (tc) => wsSend(ws, { type: 'turn_complete', ...tc }));
        session.on('game_events', (events) => wsSend(ws, { type: 'game_events', events }));
        session.on('audio', (packet) => {
            wsSend(ws, {
                type: 'audio',
                mimeType: packet.mimeType,
                data: packet.pcm.toString('base64'),
            });
        });
        session.on('error', (err) => wsSend(ws, { type: 'error', message: String(err?.message ?? err) }));
        session.on('live_closed', (info) => wsSend(ws, { type: 'live_closed', ...info }));

        try {
            await session.start();
        } catch (err) {
            wsSend(ws, { type: 'error', message: String(err?.message ?? err) });
            session.stop();
            session = null;
        }
    };

    ws.on('message', (raw, isBinary) => {
        if (isBinary) {
            if (session) session.sendAudioPcm16k(Buffer.from(raw));
            return;
        }
        let msg;
        try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
        if (msg.type === 'start') {
            void startSession(msg);
        } else if (msg.type === 'stop') {
            if (session) { session.stop(); session = null; }
            wsSend(ws, { type: 'session_stopped' });
        } else if (msg.type === 'audio' && msg.data && session) {
            session.sendAudioPcm16k(Buffer.from(msg.data, 'base64'));
        } else if (msg.type === 'speech_end' && session) {
            session.markUserSpeechEnd();
        } else if (msg.type === 'text' && msg.text && session) {
            session.sendTextTurn(String(msg.text));
        }
    });

    ws.on('close', () => {
        if (session) { session.stop(); session = null; }
    });
});

let shuttingDown = false;
function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const client of wss.clients) {
        try { client.close(); } catch { }
    }
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

httpServer.listen(port, host, () => {
    process.stdout.write(JSON.stringify({
        ready: true,
        voice_url: 'http://' + host + ':' + port,
        bridge_url: bridgeUrl,
        agent: agentName,
        player: playerName,
        model,
        pid: process.pid,
    }) + '\n');
});
