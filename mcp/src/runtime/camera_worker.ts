import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker_threads from 'node:worker_threads';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.MINDCRAFT_MCP_ROOT || path.resolve(here, '../../..');
const req = createRequire(path.join(root, 'package.json'));

const { Viewer } = req('prismarine-viewer/viewer/lib/viewer.js');
const { getBufferFromStream } = req('prismarine-viewer/viewer/lib/simpleUtils.js');
const { getVersion, supportedVersions } = req('prismarine-viewer/viewer/lib/version.js');
const THREE = req('three');
const { createCanvas } = req('node-canvas-webgl/lib/index.js');
const { Vec3 } = req('vec3');

(globalThis as any).Worker = worker_threads.Worker;
(globalThis as any).THREE = THREE;

let canvas: any = null;
let renderer: any = null;
let viewer: any = null;
let worldEmitter: EventEmitter | null = null;
let tweenTimer: ReturnType<typeof setInterval> | null = null;
let closed = false;

function send(msg: any) {
    if (typeof process.send === 'function' && process.connected) {
        try { process.send(msg); } catch {}
    }
}

function cleanup() {
    if (closed) return;
    closed = true;
    if (tweenTimer) {
        clearInterval(tweenTimer);
        tweenTimer = null;
    }
    try { viewer?.update(); } catch {}
    if (viewer?.world?.workers) {
        for (const w of viewer.world.workers) {
            try { w.terminate(); } catch {}
        }
    }
    try { renderer?.getContext?.()?.getExtension?.('STACKGL_destroy_context')?.destroy?.(); } catch {}
}

process.on('message', async (msg: any) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'init') {
        try {
            const width = typeof msg.width === 'number' && msg.width > 0 ? msg.width : 480;
            const height = typeof msg.height === 'number' && msg.height > 0 ? msg.height : 308;
            canvas = createCanvas(width, height);
            renderer = new THREE.WebGLRenderer({ canvas });
            viewer = new Viewer(renderer, 1);
            worldEmitter = new EventEmitter();
            tweenTimer = setInterval(() => {
                try { viewer?.update(); } catch {}
            }, 250);
            tweenTimer.unref?.();
            const botVersion = String(msg.version ?? '');
            const assetVersion = getVersion(botVersion) ?? supportedVersions[supportedVersions.length - 1];
            viewer.setVersion(assetVersion);
            if (assetVersion !== botVersion && viewer.world?.workers) {
                for (const w of viewer.world.workers) {
                    w.postMessage({ type: 'version', version: botVersion });
                }
            }
            viewer.listen(worldEmitter);
            send({ type: 'ready' });
        } catch (err: any) {
            send({ type: 'init_error', message: err?.message ?? String(err) });
        }
        return;
    }
    if (msg.type === 'world') {
        if (worldEmitter && typeof msg.event === 'string') {
            try { worldEmitter.emit(msg.event, msg.data); } catch {}
        }
        return;
    }
    if (msg.type === 'render') {
        const id = msg.id;
        if (closed || !viewer || !renderer || !canvas) {
            send({ type: 'frame_error', id, message: 'camera worker not ready' });
            return;
        }
        try {
            const p = msg.pos;
            const pos = new Vec3(p.x, p.y, p.z);
            const eyeY = typeof msg.eyeHeight === 'number' ? msg.eyeHeight : 1.62;
            viewer.camera.position.set(pos.x, pos.y + eyeY, pos.z);
            viewer.setFirstPersonCamera(pos, msg.yaw, msg.pitch);
            viewer.update();
            renderer.render(viewer.scene, viewer.camera);
            const quality = typeof msg.quality === 'number' && msg.quality > 0 && msg.quality <= 1 ? msg.quality : 0.7;
            const stream = canvas.createJPEGStream({ bufsize: 4096, quality, progressive: false });
            const buf = await getBufferFromStream(stream);
            send({ type: 'frame', id, base64: Buffer.from(buf).toString('base64') });
        } catch (err: any) {
            send({ type: 'frame_error', id, message: err?.message ?? String(err) });
        }
        return;
    }
    if (msg.type === 'close') {
        cleanup();
        process.exit(0);
    }
});

process.on('disconnect', () => {
    cleanup();
    process.exit(0);
});
