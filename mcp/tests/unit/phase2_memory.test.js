// Phase 2: 3-layer memory system (working / episodic / semantic) + MemoryManager.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    WorkingMemory, EpisodicMemory, SemanticMemory, MemoryManager,
    DEFAULT_WORKING_TTL, formatAge, formatAgeFriendly, isEphemeralAction, normalizeText,
} from '../../dist/index.js';

function fakeClock(start = 1_000_000) {
    let t = start;
    const now = () => t;
    now.advance = (ms) => { t += ms; };
    return now;
}

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-phase2-'));
}

/* ---------------- Working memory ---------------- */

test('phase2 working: default TTLs match T44', () => {
    assert.deepEqual({ ...DEFAULT_WORKING_TTL }, { chat_ms: 240_000, event_ms: 120_000, ephemeral_ms: 75_000, action_ms: 180_000 });
    for (const a of ['dance', 'goTo', 'wander', 'look', 'stop']) assert.equal(isEphemeralAction(a), true, a);
    assert.equal(isEphemeralAction('collect'), false);
});

test('phase2 working: tiered TTL expiration with fake clock', () => {
    const now = fakeClock();
    const w = new WorkingMemory({ now });
    w.addAction('dance', {});
    w.addEvent('you were hurt');
    w.addAction('collect', { item: 'oak_log' });
    w.addConversation('Alejo (public): hola');
    assert.equal(w.size(), 4);
    now.advance(75_001);
    let live = w.list().map(e => e.text);
    assert.equal(live.some(x => x.startsWith('did dance')), false, 'ephemeral gone after 75s');
    assert.equal(live.length, 3);
    now.advance(120_000 - 75_001 + 1);
    live = w.list().map(e => e.text);
    assert.equal(live.some(x => x.startsWith('EVENT:')), false, 'event gone after 2 min');
    now.advance(60_000);
    live = w.list().map(e => e.text);
    assert.deepEqual(live, ['Alejo (public): hola'], 'other action gone after 3 min, chat remains');
    now.advance(60_001);
    assert.equal(w.size(), 0, 'chat gone after 4 min');
});

test('phase2 working: TTL boundary is inclusive like brain.js (age > ttl forgotten)', () => {
    const now = fakeClock();
    const w = new WorkingMemory({ now });
    w.addAction('goTo', { target: { player: 'x' } });
    now.advance(75_000);
    assert.equal(w.size(), 1);
    now.advance(1);
    assert.equal(w.size(), 0);
});

test('phase2 working: addLine infers tiers exactly like brain.js history lines', () => {
    const now = fakeClock();
    const w = new WorkingMemory({ now });
    w.addLine('did wander {}');
    w.addLine('me: finished plan');
    w.addLine('EVENT: died');
    w.addLine('Bob (whisper): ven');
    const tiers = Object.fromEntries(w.list().map(e => [e.text, e.tier]));
    assert.equal(tiers['did wander {}'], 'ephemeral');
    assert.equal(tiers['me: finished plan'], 'action');
    assert.equal(tiers['EVENT: died'], 'event');
    assert.equal(tiers['Bob (whisper): ven'], 'chat');
});

test('phase2 working: own last 3 utterances kept apart from action noise', () => {
    const now = fakeClock();
    const w = new WorkingMemory({ now, maxEntries: 8 });
    for (const s of ['uno', 'dos', 'tres', 'cuatro']) { w.addOwnUtterance(s); now.advance(1000); }
    for (let i = 0; i < 30; i++) { w.addAction('wander', {}); now.advance(100); }
    const own = w.ownUtterances().map(u => u.text);
    assert.deepEqual(own, ['dos', 'tres', 'cuatro']);
    const line = w.ownWordsLine();
    assert.match(line, /^What YOU yourself said in chat recently \(newest last\): "dos"/);
    assert.match(line, /"cuatro"/);
    // body noise (idle wander) is listed apart, not mixed into the conversation lines
    const recent = w.recentLines();
    assert.ok(recent.some(l => l.startsWith('(movement on your own:')));
    assert.equal(recent.filter(l => l.startsWith('did wander')).length, 0);
});

test('phase2 working: own utterances expire with the chat TTL', () => {
    const now = fakeClock();
    const w = new WorkingMemory({ now });
    w.addOwnUtterance('hola');
    now.advance(240_001);
    assert.deepEqual(w.ownUtterances(), []);
    assert.equal(w.ownWordsLine(), '');
});

test('phase2 working: answered player line is tagged (MM-9)', () => {
    const now = fakeClock();
    const w = new WorkingMemory({ now });
    w.addLine('Alejo (public): traeme madera');
    w.addOwnUtterance('voy');
    const r = w.recentLines();
    assert.ok(r[0].includes('[you answered this; it is NOT a new request now]'), r.join('|'));
});

test('phase2 working: active task summary and explicit clearing of ephemeral actions', () => {
    const now = fakeClock();
    const w = new WorkingMemory({ now });
    assert.equal(w.activeTaskLine(), 'Active goal: none.');
    w.setActiveTask({ summary: 'bring wood', order: 'traeme madera', remaining: ['collect', 'givePlayer'] });
    assert.equal(w.activeTaskLine(), 'Active goal: bring wood (order: "traeme madera") | remaining: collect, givePlayer');
    w.setActiveTask(null);
    assert.equal(w.getActiveTask(), null);
    const a = w.addAction('dance', {});
    w.addAction('craft', {});
    assert.equal(w.clearAction(a.id), true);
    w.addAction('look', {});
    assert.equal(w.clearEphemeralActions(), 1);
    assert.deepEqual(w.list().map(e => e.text), ['did craft {}']);
});

test('phase2 working: age formatting', () => {
    assert.equal(formatAge(0), '0s ago');
    assert.equal(formatAge(15_000), '15s ago');
    assert.equal(formatAge(89_000), '89s ago');
    assert.equal(formatAge(120_000), '2m ago');
    assert.equal(formatAge(-50), '0s ago');
    assert.equal(formatAgeFriendly(2_000), 'just now');
    assert.equal(formatAgeFriendly(15_000), '15s ago');
});

/* ---------------- Episodic memory ---------------- */

test('phase2 episodic: ring buffer evicts oldest on wraparound', () => {
    const now = fakeClock();
    const e = new EpisodicMemory({ now, capacity: 3 });
    for (let i = 1; i <= 5; i++) { e.record({ kind: 'chat', text: 'm' + i }); now.advance(10); }
    assert.deepEqual(e.all().map(x => x.text), ['m3', 'm4', 'm5']);
    assert.equal(e.evicted, 2);
    assert.equal(new EpisodicMemory().capacity, 60);
});

test('phase2 episodic: recent with filters, since, hasRecentEvent', () => {
    const now = fakeClock(0);
    const e = new EpisodicMemory({ now });
    e.record({ kind: 'player_order', text: 'traeme madera', t: 0, actor: 'Alejo', orderId: 'o1', tags: ['order'] });
    e.record({ kind: 'hurt', text: 'zombie', t: 1000 });
    e.record({ kind: 'action_outcome', text: 'collect oak_log', t: 2000, ok: true, orderId: 'o1' });
    e.record({ kind: 'delivery', text: 'gave 3 oak_log to Alejo', t: 3000, orderId: 'o1', tags: ['done'] });
    e.record({ kind: 'death', text: 'died', t: 4000 });
    assert.deepEqual(e.recent(2).map(x => x.kind), ['delivery', 'death']);
    assert.deepEqual(e.recent(10, { orderId: 'o1' }).map(x => x.kind), ['player_order', 'action_outcome', 'delivery']);
    assert.deepEqual(e.recent(10, { kind: ['hurt', 'death'] }).map(x => x.kind), ['hurt', 'death']);
    assert.deepEqual(e.recent(10, { tag: 'done' }).map(x => x.kind), ['delivery']);
    assert.deepEqual(e.recent(10, x => x.ok === true).map(x => x.text), ['collect oak_log']);
    assert.deepEqual(e.since(2000).map(x => x.t), [2000, 3000, 4000]);
    assert.equal(e.hasRecentEvent('death', 500, 4200), true);
    assert.equal(e.hasRecentEvent('death', 500, 5000), false);
    assert.equal(e.hasRecentEvent('respawn', 100000, 5000), false);
    assert.equal(e.recent(10)[0].tags.includes('order'), true);
});

/* ---------------- Semantic memory ---------------- */

test('phase2 semantic: persistence across reload, atomic write leaves no temp file', () => {
    const dir = tmpDir();
    try {
        const file = path.join(dir, 'bots', 'Mateo.memory.json');
        const now = fakeClock();
        const s = new SemanticMemory({ filePath: file, bot: 'Mateo', now });
        assert.equal(s.size(), 0);
        s.write('player', 'alejo', 'Alejo28mil es el jugador principal', { importance: 'core' });
        s.write('place', 'casa', 'casa de madera en (10, 64, -3)');
        assert.equal(fs.existsSync(file), true);
        assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(f => f.endsWith('.tmp') || f.endsWith('.bak')), []);
        s.write('rule', 'r1', 'updated later');
        const s2 = new SemanticMemory({ filePath: file, bot: 'Mateo', now });
        assert.equal(s2.size(), 3);
        assert.deepEqual(s2.all().map(f => f.key).sort(), ['alejo', 'casa', 'r1']);
        const json = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.equal(json.version, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('phase2 semantic: write dedupes by key/normalized text, update, forget', () => {
    const now = fakeClock();
    const s = new SemanticMemory({ now });
    const a = s.write('player', 'Alejo', 'Alejo es mi amigo');
    assert.equal(a.ok && a.created, true);
    now.advance(1000);
    const b = s.write('player', 'alejo ', 'Alejo es mi mejor amigo');
    assert.equal(b.ok && b.deduped, true);
    const c = s.write('player', 'other-key', 'alejo es mi MEJOR amigo!');
    assert.equal(c.ok && c.deduped, true, 'same normalized text dedupes');
    assert.equal(s.size(), 1);
    assert.equal(s.all()[0].text, 'alejo es mi MEJOR amigo!');
    const id = s.all()[0].id;
    const u = s.apply({ op: 'update', id, text: 'Alejo juega en creativo' });
    assert.equal(u.ok, true);
    assert.equal(s.get(id).text, 'Alejo juega en creativo');
    const u2 = s.apply({ op: 'update', key: 'alejo', category: 'player', text: 'Alejo vive cerca' });
    assert.equal(u2.ok, true);
    assert.equal(s.apply({ op: 'update', key: 'nadie', text: 'x' }).ok, false);
    s.write('goal', 'g1', 'construir torre');
    assert.equal(s.apply({ op: 'update', text: 'no target' }).ok, false, 'invalid op rejected');
    assert.equal(s.apply({ op: 'forget' }).ok, false);
    assert.equal(s.apply('garbage').ok, false);
    const f = s.apply({ op: 'forget', key: 'ALEJO' });
    assert.equal(f.ok && f.removed, 1);
    s.write('rule', 'r1', 'a'); s.write('rule', 'r2', 'b');
    const fc = s.apply({ op: 'forget', category: 'rule' });
    assert.equal(fc.ok && fc.removed, 2);
    assert.deepEqual(s.all().map(x => x.key), ['g1']);
});

test('phase2 semantic: completed_deed cap keeps the latest N', () => {
    const now = fakeClock();
    const s = new SemanticMemory({ now, maxCompletedDeeds: 3 });
    for (let i = 1; i <= 5; i++) { s.write('completed_deed', 'd' + i, 'entrego item ' + i); now.advance(1000); }
    assert.deepEqual(s.byCategory('completed_deed').map(f => f.key), ['d3', 'd4', 'd5']);
    assert.equal(new SemanticMemory().byCategory('completed_deed').length, 0);
});

test('phase2 semantic: top-K relevance ranking, category filter, deterministic', () => {
    const now = fakeClock();
    const s = new SemanticMemory({ now });
    s.write('player', 'alejo', 'Alejo28mil es el jugador principal');
    s.write('place', 'mina', 'mina de diamantes al norte');
    s.write('completed_deed', 'diamante', 'entrego 1 diamante a Alejo28mil');
    s.write('rule', 'saludo', 'saludar siempre');
    const top = s.retrieveTopK('donde esta el diamante?', { k: 2 });
    assert.equal(top.length, 2);
    assert.ok(top.every(f => /diamante/.test(f.text)), JSON.stringify(top));
    assert.equal(top[0].category, 'completed_deed', 'completed deeds weigh slightly more');
    const onlyPlaces = s.retrieveTopK('diamante mina', { k: 5, categories: ['place'] });
    assert.deepEqual(onlyPlaces.map(f => f.key), ['mina']);
    assert.deepEqual(s.retrieveTopK('xyzzy', { k: 5 }), []);
    const again = s.retrieveTopK('donde esta el diamante?', { k: 2 });
    assert.deepEqual(again.map(f => f.id), top.map(f => f.id));
    assert.equal(s.retrieveTopK('', { k: 3 }).length, 3);
    assert.equal(normalizeText('Diamanté,  OK!'), 'diamante ok');
});

test('phase2 semantic: corrupt or missing JSON recovers gracefully', () => {
    const dir = tmpDir();
    try {
        const file = path.join(dir, 'Mateo.memory.json');
        fs.writeFileSync(file, '{ this is not json');
        const s = new SemanticMemory({ filePath: file });
        assert.equal(s.size(), 0);
        assert.ok(s.loadError);
        assert.equal(fs.existsSync(file + '.corrupt'), true);
        s.write('player', 'p', 'hola');
        const s2 = new SemanticMemory({ filePath: file });
        assert.equal(s2.size(), 1);
        assert.equal(s2.loadError, null);
        // wrong shape and invalid entries
        fs.writeFileSync(file, JSON.stringify({ facts: [{ nope: true }, 'x'] }));
        assert.equal(new SemanticMemory({ filePath: file }).size(), 0);
        fs.writeFileSync(file, '"just a string"');
        const s3 = new SemanticMemory({ filePath: file });
        assert.equal(s3.size(), 0);
        assert.ok(s3.loadError);
        assert.equal(new SemanticMemory({ filePath: path.join(dir, 'missing.json') }).size(), 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- MemoryManager ---------------- */

test('phase2 manager: buildPromptContext is compact, labels deeds as done, shows own words', () => {
    const dir = tmpDir();
    try {
        const now = fakeClock();
        const m = new MemoryManager({ bot: 'Mateo', now, dataDir: dir });
        assert.equal(m.semantic.path, SemanticMemory.defaultPath('Mateo', dir));
        m.working.setActiveTask('bring wood');
        m.noteChat('Alejo28mil', 'traeme madera');
        m.noteAction('goTo', { target: { player: 'Alejo28mil' } }, true);
        m.noteOwnUtterance('aqui tienes la madera');
        m.episodic.record({ kind: 'delivery', text: 'gave 3 oak_log to Alejo28mil', orderId: 'o1' });
        m.noteCompletedDeed('wood-o1', 'entrego 3 oak_log a Alejo28mil');
        m.semantic.write('place', 'bosque', 'bosque de robles al este');
        now.advance(15_000);
        const ctx = m.buildPromptContext({ query: 'madera bosque' });
        assert.match(ctx.text, /Active goal: bring wood/);
        assert.match(ctx.text, /Past completed facts \(already done, do NOT repeat unless asked again\): entrego 3 oak_log/);
        assert.match(ctx.text, /What YOU yourself said in chat recently \(newest last\): "aqui tienes la madera" \(15s ago\)/);
        assert.match(ctx.text, /Alejo28mil \(public\): traeme madera \(15s ago\)/);
        assert.match(ctx.text, /Episode log:/);
        assert.equal(ctx.completedDeeds.length, 1);
        assert.ok(ctx.text.length < 2400);
        assert.ok(ctx.text.split('\n').length <= 16, 'compact: ' + ctx.text);
        const small = m.buildPromptContext({ query: 'madera', maxChars: 80 });
        assert.ok(small.text.length <= 80);
        // persisted
        const m2 = new MemoryManager({ bot: 'Mateo', now, dataDir: dir });
        assert.equal(m2.semantic.byCategory('completed_deed').length, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('phase2 manager: game events route to working + episodic layers', () => {
    const now = fakeClock(10_000);
    const m = new MemoryManager({ bot: 'Mateo', now });
    m.noteGameEvent({ type: 'game_died', agent: 'Mateo', t: 10_000, message: 'Mateo died' });
    assert.equal(m.episodic.hasRecentEvent('death', 1000), true);
    assert.ok(m.working.list().some(e => e.tier === 'event'));
    m.noteGameEvent({ type: 'chat', agent: 'Mateo', t: 10_000, from: 'Mateo', message: 'hola' });
    assert.deepEqual(m.working.ownUtterances().map(u => u.text), ['hola']);
    const empty = new MemoryManager({ now }).buildPromptContext();
    assert.match(empty.text, /^Active goal: none\.\nRecent: nothing recent\.$/);
});
