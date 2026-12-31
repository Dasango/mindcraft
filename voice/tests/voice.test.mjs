import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { encodeWav, decodeWav, resamplePcm16, wavToPcm16k, chunkBuffer } from '../src/audio.mjs';
import { buildGeminiDeclarationsFromBridgeTools, sanitizeSchemaForGemini, FORBIDDEN_VOICE_TOOLS } from '../src/tool-schema.mjs';
import { BridgeClient } from '../src/bridge-client.mjs';
import { VoiceSession } from '../src/voice-session.mjs';

test('encodeWav and decodeWav round-trip 16-bit PCM mono cleanly', () => {
    const samples = Buffer.alloc(160);
    for (let i = 0; i < 80; i++) samples.writeInt16LE(i * 100 - 4000, i * 2);
    const wav = encodeWav(samples, 24000, 1);
    const decoded = decodeWav(wav);
    assert.equal(decoded.sampleRate, 24000);
    assert.equal(decoded.channels, 1);
    assert.deepEqual(decoded.pcm, samples);
    const pcm16k = wavToPcm16k(wav);
    assert.ok(pcm16k.length > 0);
    const chunks = chunkBuffer(pcm16k, 32);
    assert.ok(chunks.length >= 2);
});

test('resamplePcm16 adjusts sample count proportionally', () => {
    const pcm24 = Buffer.alloc(480);
    const pcm16 = resamplePcm16(pcm24, 24000, 16000);
    assert.equal(pcm16.length, 320);
});

test('buildGeminiDeclarationsFromBridgeTools excludes wait_for_chat and sanitizes schemas', () => {
    const bridgeTools = [
        { name: 'wait_for_chat', description: 'Forbidden listener', inputSchema: { type: 'object', properties: {} } },
        {
            name: 'goTo',
            description: 'Move to player or block',
            inputSchema: {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                type: 'object',
                additionalProperties: false,
                properties: {
                    agent: { type: 'string' },
                    target: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Player name' },
                    precise: { type: 'boolean' },
                },
                required: ['target'],
            },
        },
        { name: 'unrelated_internal_tool', description: 'Skip me', inputSchema: { type: 'object', properties: {} } },
    ];
    const decls = buildGeminiDeclarationsFromBridgeTools(bridgeTools);
    assert.deepEqual(decls.map((d) => d.name), ['goTo']);
    assert.equal(decls[0].parameters.type, 'OBJECT');
    assert.equal(decls[0].parameters.properties.target.type, 'STRING');
    assert.deepEqual(decls[0].parameters.required, ['target']);
    assert.ok(FORBIDDEN_VOICE_TOOLS.has('wait_for_chat'));
    assert.equal(sanitizeSchemaForGemini({ type: 'array', items: { type: 'integer' } }).items.type, 'INTEGER');
});

test('BridgeClient blocks wait_for_chat and handles offline bridge gracefully', async () => {
    const client = new BridgeClient({
        baseUrl: 'http://127.0.0.1:9999',
        fetchImpl: async () => { throw new Error('fetch failed: ECONNREFUSED'); },
    });
    const forbidden = await client.callTool('wait_for_chat', { agent: 'Mateo' });
    assert.equal(forbidden.ok, false);
    assert.match(forbidden.error, /forbidden/i);

    const health = await client.health();
    assert.equal(health.ok, false);
    assert.equal(client.online, false);

    const callRes = await client.callTool('bot_status', {});
    assert.equal(callRes.ok, false);
});

test('VoiceSession stays alive when bridge drops, notifies Gemini Live, and forwards proactive game events', async () => {
    let bridgeUp = true;
    let fakeEvents = [];
    const bridgeCalls = [];

    const fakeBridge = {
        online: true,
        uiUrl: 'http://localhost:8080',
        async health() {
            this.online = bridgeUp;
            return bridgeUp ? { ok: true, ui_url: 'http://localhost:8080' } : { ok: false, ui_url: 'http://localhost:8080', error: 'ECONNREFUSED' };
        },
        async listTools() {
            return [
                { name: 'goTo', description: 'Move', inputSchema: { type: 'object', properties: { agent: { type: 'string' }, target: { type: 'string' } } } },
                { name: 'wait_for_chat', description: 'Forbidden', inputSchema: { type: 'object', properties: {} } },
            ];
        },
        async callTool(name, args) {
            bridgeCalls.push({ name, args });
            if (!bridgeUp) {
                this.online = false;
                return { ok: false, isError: true, error: 'ECONNREFUSED' };
            }
            return { ok: true, structured: { moved: true } };
        },
        async getEvents(since) {
            if (!bridgeUp) {
                this.online = false;
                return { ok: false, latest_seq: since, events: [], error: 'ECONNREFUSED' };
            }
            const fresh = fakeEvents.filter((e) => e.seq > since);
            const latest = fakeEvents.length ? fakeEvents[fakeEvents.length - 1].seq : since;
            return { ok: true, latest_seq: latest, events: fresh };
        },
    };

    class FakeLive extends EventEmitter {
        constructor() {
            super();
            this.ready = false;
            this.sentTexts = [];
            this.sentToolResponses = [];
        }
        async connect() { this.ready = true; }
        sendText(text) { this.sentTexts.push(text); }
        sendToolResponses(resp) { this.sentToolResponses.push(resp); }
        sendAudioPcm16k() { }
        sendAudioStreamEnd() { }
        close() { this.ready = false; }
    }

    let fakeLive = null;
    const session = new VoiceSession({
        bridge: fakeBridge,
        agentName: 'Mateo',
        playerName: 'Alejo28mil',
        healthPollMs: 0,
        eventPollMs: 0,
        liveFactory: () => {
            fakeLive = new FakeLive();
            return fakeLive;
        },
    });

    await session.start();
    assert.deepEqual(session.declarations.map((d) => d.name), ['goTo']);

    fakeLive.emit('toolCall', [{ id: 'tc-1', name: 'goTo', args: { target: 'Alejo28mil' } }]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(bridgeCalls.some((c) => c.name === 'goTo' && c.args.agent === 'Mateo'), true);
    assert.equal(fakeLive.sentToolResponses.length, 1);

    fakeEvents.push({ seq: 1, type: 'hurt', agent: 'Mateo', detail: { health: 12 }, at: new Date().toISOString() });
    await session.pollEventsOnce();
    assert.equal(fakeLive.sentTexts.some((t) => t.includes('[GAME EVENT]') && t.includes('hurt')), true);

    fakeLive.emit('turnComplete');
    bridgeUp = false;
    await session.pollHealthOnce();
    assert.equal(session.running, true);
    assert.equal(fakeLive.ready, true);
    assert.equal(fakeLive.sentTexts.some((t) => t.includes('[BRIDGE STATUS]') && t.includes('offline')), true);

    fakeLive.emit('turnComplete');
    bridgeUp = true;
    await session.pollHealthOnce();
    assert.equal(fakeLive.sentTexts.some((t) => t.includes('[BRIDGE STATUS]') && t.includes('back online')), true);

    session.stop();
});
