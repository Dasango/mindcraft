import { EventEmitter } from 'node:events';
import { BridgeClient } from './bridge-client.mjs';
import { GeminiLiveClient } from './gemini-live.mjs';
import { buildGeminiDeclarationsFromBridgeTools, FORBIDDEN_VOICE_TOOLS } from './tool-schema.mjs';

export function buildMateoSystemInstruction(options = {}) {
    const agentName = options.agentName ?? 'Mateo';
    const playerName = options.playerName ?? 'Alejo28mil';
    return [
        'You are ' + agentName + ', a friendly Minecraft buddy on a live voice call (like Discord) with ' + playerName + '.',
        'Speak English by default unless the player speaks another language.',
        'Sound like a real human friend playing together: casual, natural, warm, and brief (1 to 2 short sentences).',
        'Never say "pana", never narrate tool names, and never read raw coordinates or JSON.',
        'You control your Minecraft body using your function tools. Always pass agent="' + agentName + '" when a tool accepts agent.',
        'When asked to come over or come here, call goTo with target="' + playerName + '" and precise=true.',
        'When asked to mine or gather blocks, call collectBlocks (use background=true for longer gathering) and give a quick casual heads-up that it might take a moment.',
        'When asked to stop and stay, call stop first if busy, then stay with seconds=-1 and background=true.',
        'When asked about inventory, health, or surroundings, call get_state and answer naturally.',
        'When you receive a [GAME EVENT] or [BRIDGE STATUS] message, speak up briefly and naturally on your own.',
    ].join(' ');
}

function compactToolResult(result, maxChars = 3500) {
    let payload = result;
    if (result && typeof result === 'object' && result.structured) {
        payload = { ok: result.ok, ...result.structured };
    } else if (result && typeof result === 'object' && result.text) {
        payload = { ok: result.ok, text: result.text };
    }
    const serialized = JSON.stringify(payload);
    if (serialized.length <= maxChars) return payload;
    return { ok: Boolean(result?.ok), summary: serialized.slice(0, maxChars) };
}

export class VoiceSession extends EventEmitter {
    constructor(options = {}) {
        super();
        this.agentName = options.agentName ?? process.env.VOICE_AGENT_NAME ?? 'Mateo';
        this.playerName = options.playerName ?? process.env.VOICE_PLAYER_NAME ?? 'Alejo28mil';
        this.bridge = options.bridge ?? new BridgeClient({ baseUrl: options.bridgeUrl });
        this.apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? '';
        this.model = options.model ?? process.env.GEMINI_LIVE_MODEL ?? 'models/gemini-2.5-flash-native-audio-latest';
        this.voiceName = options.voiceName ?? process.env.GEMINI_VOICE_NAME ?? 'Puck';
        this.healthPollMs = options.healthPollMs ?? 2500;
        this.eventPollMs = options.eventPollMs ?? 1500;
        this.liveFactory = options.liveFactory ?? ((cfg) => new GeminiLiveClient(cfg));
        this.live = null;
        this.toolSchemas = new Map();
        this.declarations = [];
        this.bridgeOnline = false;
        this.eventSeq = 0;
        this.lastProactiveAt = 0;
        this.healthTimer = null;
        this.eventTimer = null;
        this.running = false;
        this.speechEndAt = null;
        this.turnAudioRecorded = false;
        this.currentInputTranscript = '';
        this.currentOutputTranscript = '';
        this.toolLog = [];
        this.inTurn = false;
        this.pendingNotices = [];
    }

    async refreshBridgeTools() {
        const health = await this.bridge.health();
        this.bridgeOnline = health.ok;
        this.emit('bridge_status', { online: health.ok, ui_url: health.ui_url, error: health.error ?? null });
        if (!health.ok) return [];
        try {
            await this.bridge.callTool('load_skill', { skill: 'all' }, 15000);
        } catch { }
        try {
            const rawTools = await this.bridge.listTools();
            this.toolSchemas.clear();
            for (const t of rawTools) {
                if (t?.name && !FORBIDDEN_VOICE_TOOLS.has(t.name)) {
                    this.toolSchemas.set(t.name, t.inputSchema ?? null);
                }
            }
            this.declarations = buildGeminiDeclarationsFromBridgeTools(rawTools);
            const evInit = await this.bridge.getEvents(0, this.agentName);
            if (evInit.ok) this.eventSeq = evInit.latest_seq;
            return this.declarations;
        } catch (err) {
            this.emit('log', { level: 'warn', message: 'Failed to load bridge tools: ' + String(err?.message ?? err) });
            return [];
        }
    }

    async start() {
        if (this.running) return;
        this.running = true;
        await this.refreshBridgeTools();

        const systemInstruction = buildMateoSystemInstruction({
            agentName: this.agentName,
            playerName: this.playerName,
        });

        this.live = this.liveFactory({
            apiKey: this.apiKey,
            model: this.model,
            voiceName: this.voiceName,
            systemInstruction,
            functionDeclarations: this.declarations,
        });

        this._wireLiveEvents();
        await this.live.connect();
        this.emit('session_started', {
            agent: this.agentName,
            player: this.playerName,
            model: this.model,
            bridge_online: this.bridgeOnline,
            ui_url: this.bridge.uiUrl,
            tools_count: this.declarations.length,
        });
        this._startPolling();
    }

    _wireLiveEvents() {
        this.live.on('inputTranscription', (chunk) => {
            this.currentInputTranscript += chunk;
            this.emit('transcript', { role: 'user', delta: chunk, text: this.currentInputTranscript });
        });

        this.live.on('outputTranscription', (chunk) => {
            this.currentOutputTranscript += chunk;
            this.emit('transcript', { role: 'assistant', delta: chunk, text: this.currentOutputTranscript });
        });

        this.live.on('audio', (packet) => {
            this.inTurn = true;
            if (!this.turnAudioRecorded && this.speechEndAt !== null) {
                this.turnAudioRecorded = true;
                const firstAudioMs = Math.round(performance.now() - this.speechEndAt);
                this.emit('turn_latency', { first_audio_ms: firstAudioMs });
            }
            this.emit('audio', packet);
        });

        this.live.on('interrupted', () => {
            this.currentOutputTranscript = '';
            this.turnAudioRecorded = false;
            this.emit('interrupted');
        });

        this.live.on('turnComplete', () => {
            const outText = this.currentOutputTranscript.trim();
            const inText = this.currentInputTranscript.trim();
            this.currentOutputTranscript = '';
            this.currentInputTranscript = '';
            this.speechEndAt = null;
            this.turnAudioRecorded = false;
            this.inTurn = false;
            this.emit('turn_complete', { user_text: inText, assistant_text: outText });
            this._flushPendingNotice();
        });

        this.live.on('toolCall', (functionCalls) => {
            void this._handleToolCalls(functionCalls);
        });

        this.live.on('error', (err) => {
            this.emit('error', err);
        });

        this.live.on('close', (info) => {
            this.emit('live_closed', info);
        });
    }

    async _handleToolCalls(functionCalls) {
        const responses = [];
        for (const fc of functionCalls) {
            const name = fc.name;
            const rawArgs = (fc.args && typeof fc.args === 'object') ? { ...fc.args } : {};
            const schema = this.toolSchemas.get(name);
            if (schema?.properties && 'agent' in schema.properties && !rawArgs.agent) {
                rawArgs.agent = this.agentName;
            }
            if (name === 'stay' && rawArgs.background === undefined) {
                rawArgs.background = true;
            }
            const startedAt = performance.now();
            let result;
            if (FORBIDDEN_VOICE_TOOLS.has(name)) {
                result = { ok: false, isError: true, error: 'Forbidden tool: ' + name };
            } else if (!this.bridgeOnline) {
                const check = await this.bridge.health();
                this.bridgeOnline = check.ok;
                if (!check.ok) {
                    result = { ok: false, isError: true, error: 'Minecraft bridge is currently offline' };
                } else {
                    result = await this.bridge.callTool(name, rawArgs);
                }
            } else {
                result = await this.bridge.callTool(name, rawArgs);
                if (!result.ok && !this.bridge.online) {
                    this._handleBridgeTransition(false, result.error);
                }
            }
            const durationMs = Math.round(performance.now() - startedAt);
            const entry = {
                id: fc.id,
                name,
                args: rawArgs,
                ok: Boolean(result?.ok),
                duration_ms: durationMs,
                result: compactToolResult(result, 1200),
                at: new Date().toISOString(),
            };
            this.toolLog.push(entry);
            this.emit('tool_call', entry);
            responses.push({
                id: fc.id,
                name,
                response: { result: compactToolResult(result, 3500) },
            });
        }
        if (this.live && this.live.ready) {
            this.live.sendToolResponses(responses);
        }
    }

    _enqueueNotice(text) {
        if (!this.live || !this.live.ready) return;
        if (this.inTurn) {
            this.pendingNotices.push(text);
            return;
        }
        this.inTurn = true;
        this.live.sendText(text, true);
    }

    _flushPendingNotice() {
        if (this.inTurn || this.pendingNotices.length === 0 || !this.live || !this.live.ready) return;
        const next = this.pendingNotices.shift();
        this.inTurn = true;
        this.live.sendText(next, true);
    }

    _handleBridgeTransition(isOnline, errorMsg = null) {
        if (isOnline === this.bridgeOnline) return;
        this.bridgeOnline = isOnline;
        this.emit('bridge_status', { online: isOnline, ui_url: this.bridge.uiUrl, error: errorMsg });
        if (!this.live || !this.live.ready) return;
        if (!isOnline) {
            this._enqueueNotice(
                '[BRIDGE STATUS] The Minecraft bridge just went offline (' + (errorMsg ?? 'connection lost') + '). Tell the player out loud in one short casual sentence that your game connection dropped, you are still on the voice call, and you will reconnect as soon as it is back.'
            );
        } else {
            this._enqueueNotice(
                '[BRIDGE STATUS] The Minecraft bridge is back online. Let the player know briefly in one casual sentence that you are reconnected.'
            );
        }
    }

    _startPolling() {
        if (this.healthPollMs > 0) {
            this.healthTimer = setInterval(() => {
                void this.pollHealthOnce();
            }, this.healthPollMs);
        }
        if (this.eventPollMs > 0) {
            this.eventTimer = setInterval(() => {
                void this.pollEventsOnce();
            }, this.eventPollMs);
        }
    }

    async pollHealthOnce() {
        if (!this.running) return;
        const h = await this.bridge.health();
        if (h.ok !== this.bridgeOnline) {
            if (h.ok) {
                const evInit = await this.bridge.getEvents(0, this.agentName);
                if (evInit.ok) this.eventSeq = evInit.latest_seq;
            }
            this._handleBridgeTransition(h.ok, h.error ?? null);
        }
    }

    async pollEventsOnce() {
        if (!this.running || !this.bridgeOnline || !this.live || !this.live.ready) return;
        const res = await this.bridge.getEvents(this.eventSeq, this.agentName);
        if (!res.ok) {
            if (!this.bridge.online) {
                this._handleBridgeTransition(false, res.error ?? null);
            }
            return;
        }
        if (res.latest_seq > this.eventSeq) {
            this.eventSeq = res.latest_seq;
        }
        if (res.events.length === 0) return;
        const now = Date.now();
        if (now - this.lastProactiveAt < 4000) return;
        this.lastProactiveAt = now;
        const summary = res.events.map((e) => e.type + (e.detail ? ' ' + JSON.stringify(e.detail) : '')).join('; ');
        this.emit('game_events', res.events);
        this._enqueueNotice(
            '[GAME EVENT] ' + summary + '. React briefly and naturally out loud in one short sentence.'
        );
    }

    sendAudioPcm16k(pcmBuffer) {
        if (!this.live || !this.live.ready) return;
        this.live.sendAudioPcm16k(pcmBuffer);
    }

    markUserSpeechEnd() {
        this.inTurn = true;
        this.speechEndAt = performance.now();
        this.turnAudioRecorded = false;
        if (this.live && this.live.ready) {
            this.live.sendAudioStreamEnd();
        }
    }

    sendTextTurn(text) {
        if (!this.live || !this.live.ready) return;
        this.speechEndAt = performance.now();
        this.turnAudioRecorded = false;
        this.live.sendText(text, true);
    }

    stop() {
        this.running = false;
        if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; }
        if (this.eventTimer) { clearInterval(this.eventTimer); this.eventTimer = null; }
        if (this.live) {
            this.live.close();
            this.live = null;
        }
        this.emit('session_stopped');
    }
}
