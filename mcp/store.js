// Per-bot persistent memory, rewritten from scratch. One JSON per username in
// mcp/data/bots/ (or MINDCRAFT_BOT_STORE_DIR), atomic tmp+rename writes, no in-memory
// cache: a restarted server another day reads the same files back.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import path from 'path';

const validName = (n) => typeof n === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(n);
const nowISO = () => new Date().toISOString();
const clone = (v) => JSON.parse(JSON.stringify(v));

function blank(name) {
    return { schema: 1, name, personality: null, currentTask: null, memory: [], meta: {}, lastCommand: null, lastKnownState: null, events: [], createdAt: nowISO(), updatedAt: nowISO() };
}

export class BotStore {
    constructor(dir) { if (!dir) throw new Error('BotStore needs a directory.'); this.dir = dir; }
    _path(name) {
        if (!validName(name)) throw new Error(`Invalid bot name "${name}".`);
        return path.join(this.dir, `${name}.json`);
    }
    _read(name) {
        const file = this._path(name);
        if (!existsSync(file)) return blank(name);
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8'));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return blank(name);
            const rec = { ...blank(name), ...parsed, name };
            if (!Array.isArray(rec.memory)) rec.memory = [];
            if (!Array.isArray(rec.events)) rec.events = [];
            if (!rec.meta || typeof rec.meta !== 'object') rec.meta = {};
            return rec;
        } catch {
            try { renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
            return blank(name);
        }
    }
    _write(record) {
        mkdirSync(this.dir, { recursive: true });
        record.updatedAt = nowISO();
        const file = this._path(record.name);
        const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
        writeFileSync(tmp, JSON.stringify(record, null, 2));
        let err = null;
        for (let i = 0; i < 6; i++) {
            try { renameSync(tmp, file); err = null; break; }
            catch (e) {
                err = e;
                if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) break;
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
            }
        }
        if (err) { try { unlinkSync(tmp); } catch { /* ignore */ } throw err; }
        return clone(record);
    }
    get(name) { return clone(this._read(name)); }
    ensure(name) { return existsSync(this._path(name)) ? this.get(name) : this._write(this._read(name)); }
    setProfile(name, { personality, note } = {}) {
        const rec = this._read(name);
        if (personality !== undefined) rec.personality = personality;
        if (note) rec.memory = [...rec.memory, { text: String(note), at: nowISO() }].slice(-200);
        return this._write(rec);
    }
    setMeta(name, key, value) {
        const rec = this._read(name);
        rec.meta[key] = value;
        return this._write(rec);
    }
    setTask(name, task) {
        if (!task?.title && !task?.goal) throw new Error('A task needs a title or a goal.');
        if (task.steps !== undefined && !Array.isArray(task.steps)) throw new Error('Task steps must be an array.');
        const steps = (task.steps ?? []).map(s => {
            if (typeof s === 'string') return { label: s, done: false, note: null };
            if (s && typeof s === 'object' && typeof s.label === 'string') return { label: s.label, done: !!s.done, note: s.note ?? null };
            throw new Error(`Bad task step ${JSON.stringify(s)}.`);
        });
        const rec = this._read(name);
        rec.currentTask = { title: task.title ?? null, goal: task.goal ?? null, steps, updatedAt: nowISO() };
        return this._write(rec);
    }
    completeStep(name, step, note) {
        const rec = this._read(name);
        if (!rec.currentTask) throw new Error(`${name} has no current task.`);
        const idx = typeof step === 'number' ? (Number.isInteger(step) ? step : -1) : rec.currentTask.steps.findIndex(s => s.label === step);
        if (idx < 0 || idx >= rec.currentTask.steps.length) throw new Error(`No step ${JSON.stringify(step)} in ${name}'s task.`);
        rec.currentTask.steps[idx].done = true;
        if (note) rec.currentTask.steps[idx].note = note;
        rec.currentTask.updatedAt = nowISO();
        return this._write(rec);
    }
    clearTask(name) { const rec = this._read(name); rec.currentTask = null; return this._write(rec); }
    recordCommand(name, commandName, params, ok) {
        const rec = this._read(name);
        rec.lastCommand = { name: commandName, params: params ?? {}, at: nowISO(), ok: !!ok };
        return this._write(rec);
    }
    recordState(name, state) { const rec = this._read(name); rec.lastKnownState = state ?? null; return this._write(rec); }
    addEvent(name, type, detail) {
        const rec = this._read(name);
        rec.events = [...rec.events, { type, at: nowISO(), detail: detail ?? null }].slice(-200);
        return this._write(rec);
    }
}
