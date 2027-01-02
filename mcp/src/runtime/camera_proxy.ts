import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.MINDCRAFT_MCP_ROOT || path.resolve(here, '../../..');
const workerScript = path.join(here, 'camera_worker.js');
const req = createRequire(path.join(root, 'package.json'));

const { WorldView } = req('prismarine-viewer/viewer/lib/worldView.js');
const { Vec3 } = req('vec3');

type PendingRender = {
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
};

export class Camera extends EventEmitter {
    bot: any;
    fp: string;
    viewDistance: number;
    width: number;
    height: number;
    ready: boolean;
    closed: boolean;
    error: Error | null;
    worldView: any;
    private worker: ChildProcess | null;
    private pending: Map<number, PendingRender>;
    private nextId: number;
    private entityLastSent: Map<number, number>;

    constructor(bot: any, fp: string, viewDistance = 12) {
        super();
        this.bot = bot;
        this.fp = fp;
        const dashboardOnly = viewDistance <= 6;
        this.viewDistance = dashboardOnly ? Math.min(viewDistance, 4) : Math.min(viewDistance, 8);
        this.width = dashboardOnly ? 480 : 800;
        this.height = dashboardOnly ? 308 : 512;
        this.ready = false;
        this.closed = false;
        this.error = null;
        this.worldView = null;
        this.worker = null;
        this.pending = new Map();
        this.nextId = 1;
        this.entityLastSent = new Map();

        this._init().then(() => {
            if (this.closed) return;
            this.ready = true;
            this.emit('ready');
        }).catch((err: any) => {
            this.error = err instanceof Error ? err : new Error(String(err));
            console.warn('Camera failed to start:', err);
        });
    }

    private _sendWorker(msg: any): void {
        if (this.closed || !this.worker || !this.worker.connected) return;
        try {
            this.worker.send(msg);
        } catch {}
    }

    private _rejectAll(reason: string): void {
        const err = new Error(reason);
        for (const entry of this.pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(err);
        }
        this.pending.clear();
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.ready = false;
        try { this.worldView?.removeListenersFromBot(this.bot); } catch {}
        this._rejectAll('camera closed');
        const proc = this.worker;
        this.worker = null;
        if (proc) {
            try {
                if (proc.connected) proc.send({ type: 'close' });
            } catch {}
            const killTimer = setTimeout(() => {
                try { proc.kill(); } catch {}
            }, 1500);
            killTimer.unref?.();
        }
    }

    async _init(): Promise<void> {
        const env: Record<string, string | undefined> = { ...process.env, MINDCRAFT_MCP_ROOT: root };
        delete env.NODE_OPTIONS;
        const proc = spawn(process.execPath, [workerScript], {
            windowsHide: true,
            env,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        this.worker = proc;
        proc.stdout?.on('data', (d: Buffer) => {
            const line = d.toString('utf8').trim();
            if (line) console.log('[mcp-camera]', line);
        });
        proc.stderr?.on('data', (d: Buffer) => {
            const line = d.toString('utf8').trim();
            if (line) console.warn('[mcp-camera]', line);
        });

        const workerReady = new Promise<void>((resolve, reject) => {
            const initTimer = setTimeout(() => reject(new Error('camera worker init timed out')), 15000);
            const onMsg = (msg: any) => {
                if (!msg || typeof msg !== 'object') return;
                if (msg.type === 'ready') {
                    clearTimeout(initTimer);
                    resolve();
                } else if (msg.type === 'init_error') {
                    clearTimeout(initTimer);
                    reject(new Error(String(msg.message ?? 'camera worker init failed')));
                } else if (msg.type === 'frame') {
                    const entry = this.pending.get(msg.id);
                    if (entry) {
                        clearTimeout(entry.timer);
                        this.pending.delete(msg.id);
                        entry.resolve(Buffer.from(String(msg.base64 ?? ''), 'base64'));
                    }
                } else if (msg.type === 'frame_error') {
                    const entry = this.pending.get(msg.id);
                    if (entry) {
                        clearTimeout(entry.timer);
                        this.pending.delete(msg.id);
                        entry.reject(new Error(String(msg.message ?? 'camera render failed')));
                    }
                }
            };
            proc.on('message', onMsg);
            proc.on('exit', (code, signal) => {
                clearTimeout(initTimer);
                if (!this.closed) {
                    const detail = 'camera worker exited (' + String(code ?? signal ?? 'unknown') + ')';
                    this.ready = false;
                    this.error = new Error(detail);
                    this._rejectAll(detail);
                    reject(this.error);
                }
            });
            proc.on('error', (err) => {
                clearTimeout(initTimer);
                if (!this.closed) {
                    this.ready = false;
                    this.error = err;
                    this._rejectAll(err.message);
                    reject(err);
                }
            });
        });

        this._sendWorker({
            type: 'init',
            version: this.bot.version,
            width: this.width,
            height: this.height,
        });

        await workerReady;
        if (this.closed) return;

        const botPos = this.bot.entity.position;
        const center = new Vec3(botPos.x, botPos.y + this.bot.entity.height, botPos.z);

        const ipcEmitter = new EventEmitter();
        const forwardEvents = ['loadChunk', 'unloadChunk', 'blockUpdate', 'entity'];
        for (const evName of forwardEvents) {
            ipcEmitter.on(evName, (data: any) => {
                if (this.closed) return;
                if (evName === 'entity' && data && typeof data.id === 'number' && !data.delete && !data.name) {
                    const now = Date.now();
                    const prev = this.entityLastSent.get(data.id) ?? 0;
                    if (now - prev < 150) return;
                    this.entityLastSent.set(data.id, now);
                }
                if (evName === 'entity' && data?.delete && typeof data.id === 'number') {
                    this.entityLastSent.delete(data.id);
                }
                this._sendWorker({ type: 'world', event: evName, data });
            });
        }

        const worldView = new WorldView(this.bot.world, this.viewDistance, center, ipcEmitter);
        worldView._loadChunks = async function (positions: any[]) {
            for (let i = 0; i < positions.length; i += 2) {
                await new Promise((r) => setTimeout(r, 15));
                await Promise.all(positions.slice(i, i + 2).map((p: any) => worldView.loadChunk(p)));
            }
        };
        this.worldView = worldView;
        worldView.listenToBot(this.bot);
        await worldView.init(center);
    }

    async render(quality = 1, aim: any = null): Promise<Buffer> {
        if (this.closed || !this.worker || !this.worker.connected) {
            throw new Error('camera not running');
        }
        const ent = this.bot.entity;
        const center = new Vec3(ent.position.x, ent.position.y + ent.height, ent.position.z);
        if (this.worldView) {
            await this.worldView.updatePosition(center);
        }
        const aimed = aim && typeof aim.yaw === 'number' && typeof aim.pitch === 'number';
        if (aimed) {
            ent.yaw = aim.yaw;
            ent.pitch = aim.pitch;
        }
        const id = this.nextId++;
        return new Promise<Buffer>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('camera worker render timed out'));
            }, 4500);
            this.pending.set(id, { resolve, reject, timer });
            this._sendWorker({
                type: 'render',
                id,
                pos: { x: ent.position.x, y: ent.position.y, z: ent.position.z },
                eyeHeight: ent.height ?? 1.62,
                yaw: ent.yaw,
                pitch: ent.pitch,
                quality,
            });
        });
    }

    async capture(): Promise<string> {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = 'screenshot_' + timestamp;
        const buf = await this.render();
        await this._ensureScreenshotDirectory();
        await fs.writeFile(this.fp + '/' + filename + '.jpg', buf);
        console.log('saved', filename);
        return filename;
    }

    async _ensureScreenshotDirectory(): Promise<void> {
        try {
            const stats = await fs.stat(this.fp);
            if (!stats.isDirectory()) await fs.mkdir(this.fp, { recursive: true });
        } catch {
            await fs.mkdir(this.fp, { recursive: true });
        }
    }
}
