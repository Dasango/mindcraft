import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface ScreenshotOptions {
    look_at?: [number, number, number] | { x: number; y: number; z: number };
    yaw?: number;
    pitch?: number;
    quality?: number;
}

export async function captureScreenshot(
    bridge: any,
    repoRoot: string,
    agentName: any,
    opts: ScreenshotOptions = {},
): Promise<any> {
    const agent = agentName ?? bridge.defaultAgentName();
    if (!agent) return { ok: false, error: 'No agent in game.' };
    try {
        if (!bridge.socket?.connected) await bridge.connect(2500);
    } catch (e: any) {
        return { ok: false, agent, error: e?.message ?? 'MindServer not reachable.' };
    }
    const quality = typeof opts?.quality === 'number' && opts.quality > 0 && opts.quality <= 1 ? opts.quality : 0.65;
    const payload: any = { quality };
    const la: any = opts?.look_at;
    if (Array.isArray(la) && la.length >= 3) {
        payload.look_at = la.slice(0, 3).map(Number);
    }
    else if (la && typeof la === 'object' && la.x !== undefined && la.y !== undefined && la.z !== undefined) {
        payload.look_at = [Number(la.x), Number(la.y), Number(la.z)];
    }
    if (typeof opts?.yaw === 'number' && typeof opts?.pitch === 'number') {
        payload.yaw = opts.yaw;
        payload.pitch = opts.pitch;
    }
    const view: any = await new Promise((resolve) => {
        try {
            bridge.socket.timeout(13000).emit('capture-view', agent, payload, (err: any, res: any) => {
                if (err) resolve({ status: 'view timeout' });
                else resolve(res ?? { status: 'empty view' });
            });
        } catch (e: any) {
            resolve({ status: e?.message ?? 'capture failed' });
        }
    });
    const state = bridge.states[agent] ?? null;
    const indoors = state?.surroundings ? Boolean(state.surroundings.indoors) : undefined;
    const pos = view?.pos ?? state?.gameplay?.position ?? null;
    const rawFrame = view?.frame;
    if (!rawFrame) {
        return {
            ok: false,
            agent,
            error: String(view?.status ?? 'camera returned no frame'),
            pos,
            indoors,
        };
    }
    const buf = Buffer.isBuffer(rawFrame)
        ? rawFrame
        : rawFrame instanceof ArrayBuffer
            ? Buffer.from(new Uint8Array(rawFrame))
            : ArrayBuffer.isView(rawFrame)
                ? Buffer.from(rawFrame.buffer, rawFrame.byteOffset, rawFrame.byteLength)
                : Buffer.from(rawFrame);
    const dir = path.join(repoRoot, 'mcp', 'data', 'screenshots');
    mkdirSync(dir, { recursive: true });
    const fileName = `${String(agent).replace(/[^a-zA-Z0-9_-]/g, '_')}-${Date.now()}.jpg`;
    const filePath = path.join(dir, fileName);
    writeFileSync(filePath, buf);
    return {
        ok: true,
        agent,
        pos,
        yaw: view?.yaw ?? null,
        pitch: view?.pitch ?? null,
        looking_at: view?.looking_at ?? null,
        indoors,
        image_path: filePath,
        image_bytes: buf.length,
        mime_type: 'image/jpeg',
        base64: buf.toString('base64'),
    };
}
