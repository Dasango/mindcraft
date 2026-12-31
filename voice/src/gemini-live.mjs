import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

const DEFAULT_MODEL = 'models/gemini-2.5-flash-native-audio-latest';
const LIVE_ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export class GeminiLiveClient extends EventEmitter {
    constructor(options = {}) {
        super();
        this.apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? '';
        this.model = options.model ?? process.env.GEMINI_LIVE_MODEL ?? DEFAULT_MODEL;
        this.voiceName = options.voiceName ?? process.env.GEMINI_VOICE_NAME ?? 'Puck';
        this.systemInstruction = options.systemInstruction ?? '';
        this.functionDeclarations = options.functionDeclarations ?? [];
        this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
        this.ws = null;
        this.ready = false;
        this.closed = false;
    }

    async connect(timeoutMs = 15000) {
        if (!this.apiKey) {
            throw new Error('GEMINI_API_KEY is not set');
        }
        const url = LIVE_ENDPOINT + '?key=' + encodeURIComponent(this.apiKey);
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                try { this.ws?.close(); } catch { }
                reject(new Error('Gemini Live setup timed out'));
            }, timeoutMs);

            const ws = new this.WebSocketImpl(url);
            this.ws = ws;

            ws.on('open', () => {
                const setupPayload = {
                    setup: {
                        model: this.model,
                        generationConfig: {
                            responseModalities: ['AUDIO'],
                            speechConfig: {
                                voiceConfig: {
                                    prebuiltVoiceConfig: { voiceName: this.voiceName },
                                },
                            },
                        },
                        systemInstruction: {
                            parts: [{ text: this.systemInstruction }],
                        },
                        inputAudioTranscription: {},
                        outputAudioTranscription: {},
                    },
                };
                if (this.functionDeclarations.length > 0) {
                    setupPayload.setup.tools = [{ functionDeclarations: this.functionDeclarations }];
                }
                ws.send(JSON.stringify(setupPayload));
            });

            ws.on('message', (raw) => {
                let msg;
                try {
                    const txt = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
                    msg = JSON.parse(txt);
                } catch {
                    return;
                }
                if (msg.setupComplete) {
                    this.ready = true;
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve();
                    }
                    this.emit('ready');
                    return;
                }
                if (msg.toolCall && Array.isArray(msg.toolCall.functionCalls)) {
                    this.emit('toolCall', msg.toolCall.functionCalls);
                }
                if (msg.toolCallCancellation) {
                    this.emit('toolCallCancellation', msg.toolCallCancellation);
                }
                if (msg.serverContent) {
                    const sc = msg.serverContent;
                    if (sc.interrupted) {
                        this.emit('interrupted');
                    }
                    if (sc.inputTranscription?.text) {
                        this.emit('inputTranscription', sc.inputTranscription.text);
                    }
                    if (sc.outputTranscription?.text) {
                        this.emit('outputTranscription', sc.outputTranscription.text);
                    }
                    if (sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
                        for (const part of sc.modelTurn.parts) {
                            if (part.inlineData?.data) {
                                this.emit('audio', {
                                    pcm: Buffer.from(part.inlineData.data, 'base64'),
                                    mimeType: part.inlineData.mimeType ?? 'audio/pcm;rate=24000',
                                });
                            }
                        }
                    }
                    if (sc.turnComplete) {
                        this.emit('turnComplete');
                    }
                }
            });

            ws.on('error', (err) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err);
                }
                this.emit('error', err);
            });

            ws.on('close', (code, reason) => {
                this.ready = false;
                this.closed = true;
                const reasonText = Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? '');
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(new Error('Gemini Live closed before setup: ' + code + ' ' + reasonText));
                }
                this.emit('close', { code, reason: reasonText });
            });
        });
    }

    sendAudioPcm16k(pcmBuffer) {
        if (!this.ws || !this.ready || this.ws.readyState !== 1) return;
        this.ws.send(JSON.stringify({
            realtimeInput: {
                audio: {
                    data: Buffer.from(pcmBuffer).toString('base64'),
                    mimeType: 'audio/pcm;rate=16000',
                },
            },
        }));
    }

    sendAudioStreamEnd() {
        if (!this.ws || !this.ready || this.ws.readyState !== 1) return;
        this.ws.send(JSON.stringify({
            realtimeInput: {
                audioStreamEnd: true,
            },
        }));
    }

    sendText(text, turnComplete = true) {
        if (!this.ws || !this.ready || this.ws.readyState !== 1) return;
        this.ws.send(JSON.stringify({
            clientContent: {
                turns: [{ role: 'user', parts: [{ text }] }],
                turnComplete,
            },
        }));
    }

    sendToolResponses(functionResponses) {
        if (!this.ws || !this.ready || this.ws.readyState !== 1) return;
        this.ws.send(JSON.stringify({
            toolResponse: { functionResponses },
        }));
    }

    close() {
        this.closed = true;
        this.ready = false;
        if (this.ws) {
            try { this.ws.close(); } catch { }
            this.ws = null;
        }
    }
}
