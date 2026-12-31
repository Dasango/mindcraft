import fs from 'node:fs';
import path from 'node:path';
import { encodeWav, wavToPcm16k, chunkBuffer } from './audio.mjs';
import { VoiceSession } from './voice-session.mjs';

function argValue(flag, fallback) {
    const idx = process.argv.indexOf(flag);
    if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
    return fallback;
}

function collectFlags(flag) {
    const values = [];
    for (let i = 0; i < process.argv.length; i++) {
        if (process.argv[i] === flag && i + 1 < process.argv.length) {
            values.push(process.argv[i + 1]);
            i++;
        }
    }
    return values;
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function run() {
    const bridgeUrl = argValue('--bridge', process.env.MCP_BRIDGE_URL ?? 'http://127.0.0.1:8765');
    const agentName = argValue('--agent', process.env.VOICE_AGENT_NAME ?? 'Mateo');
    const playerName = argValue('--player', process.env.VOICE_PLAYER_NAME ?? 'Alejo28mil');
    const outDir = path.resolve(argValue('--out-dir', './headless-out'));
    const manifestPath = argValue('--manifest', null);
    const wavArgs = collectFlags('--wav');
    const turnTimeoutMs = Number(argValue('--turn-timeout-ms', '35000'));
    const killBridgeAfterIdx = argValue('--kill-bridge-after', null);
    const shutdownBridgeUrl = bridgeUrl.replace(/\/+$/, '') + '/shutdown';

    fs.mkdirSync(outDir, { recursive: true });

    let turns = [];
    if (manifestPath) {
        turns = JSON.parse(fs.readFileSync(path.resolve(manifestPath), 'utf8'));
    } else {
        turns = wavArgs.map((w, i) => ({ id: 'turn-' + (i + 1), wav: w }));
    }

    if (turns.length === 0) {
        process.stderr.write('Usage: node src/headless.mjs --wav file1.wav [--wav file2.wav] --out-dir ./out\n');
        process.exit(2);
    }

    const session = new VoiceSession({
        bridgeUrl,
        agentName,
        playerName,
        healthPollMs: 1500,
        eventPollMs: 1500,
    });

    const report = {
        started_at: new Date().toISOString(),
        bridge_url: bridgeUrl,
        agent: agentName,
        player: playerName,
        model: session.model,
        turns: [],
        bridge_events: [],
        disconnect_proof: null,
    };

    session.on('live_closed', (info) => {
        process.stderr.write('[headless] live_closed: ' + JSON.stringify(info) + '\n');
    });
    session.on('bridge_status', (st) => {
        report.bridge_events.push({ ...st, at: new Date().toISOString() });
    });

    await session.start();
    report.tools_loaded = session.declarations.map((d) => d.name);

    const waitForTurn = (timeoutMs) => new Promise((resolve) => {
        const audioChunks = [];
        const turnToolCalls = [];
        let firstAudioMs = null;
        let resolved = false;

        const onAudio = (pkt) => audioChunks.push(pkt.pcm);
        const onLatency = (lat) => { if (firstAudioMs === null) firstAudioMs = lat.first_audio_ms; };
        const onTool = (tc) => turnToolCalls.push(tc);
        const onComplete = (tc) => {
            finish({
                timed_out: false,
                user_transcript: tc.user_text,
                assistant_transcript: tc.assistant_text,
                first_audio_ms: firstAudioMs,
                audio_pcm: Buffer.concat(audioChunks),
                tool_calls: turnToolCalls,
            });
        };

        const timer = setTimeout(() => {
            const u = session.currentInputTranscript.trim();
            const a = session.currentOutputTranscript.trim();
            session.currentInputTranscript = '';
            session.currentOutputTranscript = '';
            finish({
                timed_out: true,
                user_transcript: u,
                assistant_transcript: a,
                first_audio_ms: firstAudioMs,
                audio_pcm: Buffer.concat(audioChunks),
                tool_calls: turnToolCalls,
            });
        }, timeoutMs);

        function finish(result) {
            if (resolved) return;
            resolved = true;
            clearTimeout(timer);
            session.off('audio', onAudio);
            session.off('turn_latency', onLatency);
            session.off('tool_call', onTool);
            session.off('turn_complete', onComplete);
            resolve(result);
        }

        session.on('audio', onAudio);
        session.on('turn_latency', onLatency);
        session.on('tool_call', onTool);
        session.on('turn_complete', onComplete);
    });

    for (let i = 0; i < turns.length; i++) {
        const turn = turns[i];
        const turnId = turn.id ?? ('turn-' + (i + 1));
        const wavPath = path.resolve(turn.wav);
        const pcm16k = wavToPcm16k(fs.readFileSync(wavPath));
        const chunks = chunkBuffer(pcm16k, 3200);

        const turnPromise = waitForTurn(turnTimeoutMs);
        for (const chunk of chunks) {
            session.sendAudioPcm16k(chunk);
            await sleep(80);
        }
        const silence = Buffer.alloc(6400);
        session.sendAudioPcm16k(silence);
        session.markUserSpeechEnd();

        const res = await turnPromise;
        let replyWavPath = null;
        if (res.audio_pcm.length > 0) {
            replyWavPath = path.join(outDir, turnId + '-reply.wav');
            fs.writeFileSync(replyWavPath, encodeWav(res.audio_pcm, 24000, 1));
        }

        const record = {
            id: turnId,
            label: turn.label ?? null,
            input_wav: wavPath,
            reply_wav: replyWavPath,
            reply_audio_bytes: res.audio_pcm.length,
            first_audio_ms: res.first_audio_ms,
            user_transcript: res.user_transcript,
            assistant_transcript: res.assistant_transcript,
            tool_calls: res.tool_calls,
            timed_out: res.timed_out,
        };
        report.turns.push(record);
        process.stdout.write(JSON.stringify({ turn: turnId, first_audio_ms: res.first_audio_ms, tools: res.tool_calls.map((t) => t.name), assistant: res.assistant_transcript }) + '\n');

        if (killBridgeAfterIdx !== null && Number(killBridgeAfterIdx) === i) {
            await sleep(1200);
            const disconnectPromise = waitForTurn(20000);
            try {
                await fetch(shutdownBridgeUrl, { method: 'POST' });
            } catch { }
            await sleep(1200);
            await session.pollHealthOnce();
            const discRes = await disconnectPromise;
            let discWavPath = null;
            if (discRes.audio_pcm.length > 0) {
                discWavPath = path.join(outDir, 'bridge-down-reply.wav');
                fs.writeFileSync(discWavPath, encodeWav(discRes.audio_pcm, 24000, 1));
            }
            report.disconnect_proof = {
                voice_alive_after_bridge_kill: Boolean(session.running && session.live && session.live.ready),
                bridge_online: session.bridgeOnline,
                assistant_transcript: discRes.assistant_transcript,
                reply_wav: discWavPath,
                reply_audio_bytes: discRes.audio_pcm.length,
                timed_out: discRes.timed_out,
            };
            process.stdout.write(JSON.stringify({ disconnect_proof: report.disconnect_proof }) + '\n');
        }

        await sleep(800);
    }

    report.finished_at = new Date().toISOString();
    const transcriptPath = path.join(outDir, 'transcript.json');
    fs.writeFileSync(transcriptPath, JSON.stringify(report, null, 2));
    session.stop();
    process.stdout.write(JSON.stringify({ done: true, transcript: transcriptPath }) + '\n');
}

run().catch((err) => {
    process.stderr.write(String(err?.stack ?? err) + '\n');
    process.exit(1);
});
