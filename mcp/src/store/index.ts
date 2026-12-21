import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface BotTaskStep {
    label: string;
    done: boolean;
    note: string | null;
}

export interface BotTask {
    title: string | null;
    goal: string | null;
    steps: BotTaskStep[];
    updatedAt: string;
}

export interface BotMemoryNote {
    text: string;
    at: string;
}

export interface BotLastCommand {
    name: string;
    params: Record<string, unknown>;
    at: string;
    ok: boolean;
}

export interface BotEventRecord {
    type: string;
    at: string;
    detail: unknown;
}

export interface BotRecord {
    schema: number;
    name: string;
    personality: string | null;
    currentTask: BotTask | null;
    memory: BotMemoryNote[];
    meta: Record<string, unknown>;
    lastCommand: BotLastCommand | null;
    lastKnownState: unknown;
    events: BotEventRecord[];
    createdAt: string;
    updatedAt: string;
}

const validName = (n: unknown): n is string => typeof n === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(n);
const nowISO = (): string => new Date().toISOString();
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function blank(name: string): BotRecord {
    return {
        schema: 1,
        name,
        personality: null,
        currentTask: null,
        memory: [],
        meta: {},
        lastCommand: null,
        lastKnownState: null,
        events: [],
        createdAt: nowISO(),
        updatedAt: nowISO(),
    };
}

export class BotStore {
    dir: string;

    constructor(dir: string) {
        if (!dir) throw new Error('BotStore needs a directory.');
        this.dir = dir;
    }

    _path(name: string): string {
        if (!validName(name)) throw new Error(`Invalid bot name "${name}".`);
        return path.join(this.dir, `${name}.json`);
    }

    _read(name: string): BotRecord {
        const file = this._path(name);
        if (!existsSync(file)) return blank(name);
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return blank(name);
            const rec: BotRecord = { ...blank(name), ...parsed, name };
            if (!Array.isArray(rec.memory)) rec.memory = [];
            if (!Array.isArray(rec.events)) rec.events = [];
            if (!rec.meta || typeof rec.meta !== 'object') rec.meta = {};
            return rec;
        } catch {
            try { renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
            return blank(name);
        }
    }

    _write(record: BotRecord): BotRecord {
        mkdirSync(this.dir, { recursive: true });
        record.updatedAt = nowISO();
        const file = this._path(record.name);
        const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
        writeFileSync(tmp, JSON.stringify(record, null, 2));
        let err: unknown = null;
        for (let i = 0; i < 6; i++) {
            try { renameSync(tmp, file); err = null; break; }
            catch (e) {
                err = e;
                const code = (e as NodeJS.ErrnoException)?.code;
                if (!code || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) break;
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
            }
        }
        if (err) {
            try { unlinkSync(tmp); } catch {}
            throw err;
        }
        return clone(record);
    }

    get(name: string): BotRecord {
        return clone(this._read(name));
    }

    ensure(name: string): BotRecord {
        return existsSync(this._path(name)) ? this.get(name) : this._write(this._read(name));
    }

    setProfile(name: string, { personality, note }: { personality?: string | null; note?: string } = {}): BotRecord {
        const rec = this._read(name);
        if (personality !== undefined) rec.personality = personality;
        if (note) rec.memory = [...rec.memory, { text: String(note), at: nowISO() }].slice(-200);
        return this._write(rec);
    }

    setMeta(name: string, key: string, value: unknown): BotRecord {
        const rec = this._read(name);
        rec.meta[key] = value;
        return this._write(rec);
    }

    setTask(name: string, task: { title?: string | null; goal?: string | null; steps?: unknown }): BotRecord {
        if (!task?.title && !task?.goal) throw new Error('A task needs a title or a goal.');
        if (task.steps !== undefined && !Array.isArray(task.steps)) throw new Error('Task steps must be an array.');
        const steps: BotTaskStep[] = ((task.steps as unknown[]) ?? []).map(s => {
            if (typeof s === 'string') return { label: s, done: false, note: null };
            if (s && typeof s === 'object' && typeof (s as { label?: unknown }).label === 'string') {
                const obj = s as { label: string; done?: unknown; note?: unknown };
                return { label: obj.label, done: !!obj.done, note: typeof obj.note === 'string' ? obj.note : null };
            }
            throw new Error(`Bad task step ${JSON.stringify(s)}.`);
        });
        const rec = this._read(name);
        rec.currentTask = { title: task.title ?? null, goal: task.goal ?? null, steps, updatedAt: nowISO() };
        return this._write(rec);
    }

    completeStep(name: string, step: number | string, note?: string): BotRecord {
        const rec = this._read(name);
        if (!rec.currentTask) throw new Error(`${name} has no current task.`);
        const idx = typeof step === 'number'
            ? (Number.isInteger(step) ? step : -1)
            : rec.currentTask.steps.findIndex(s => s.label === step);
        if (idx < 0 || idx >= rec.currentTask.steps.length) throw new Error(`No step ${JSON.stringify(step)} in ${name}'s task.`);
        const target = rec.currentTask.steps[idx]!;
        target.done = true;
        if (note) target.note = note;
        rec.currentTask.updatedAt = nowISO();
        return this._write(rec);
    }

    clearTask(name: string): BotRecord {
        const rec = this._read(name);
        rec.currentTask = null;
        return this._write(rec);
    }

    recordCommand(name: string, commandName: string, params: Record<string, unknown> | undefined, ok: boolean): BotRecord {
        const rec = this._read(name);
        rec.lastCommand = { name: commandName, params: params ?? {}, at: nowISO(), ok: !!ok };
        return this._write(rec);
    }

    recordState(name: string, state: unknown): BotRecord {
        const rec = this._read(name);
        rec.lastKnownState = state ?? null;
        return this._write(rec);
    }

    addEvent(name: string, type: string, detail?: unknown): BotRecord {
        const rec = this._read(name);
        rec.events = [...rec.events, { type, at: nowISO(), detail: detail ?? null }].slice(-200);
        return this._write(rec);
    }
}
