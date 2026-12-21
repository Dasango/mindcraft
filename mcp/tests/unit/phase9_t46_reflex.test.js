// T46 shoreline / dig-under fix + zero-LLM idle wander and anti-drowning reflexes (MINDCRAFT_BRAIN=0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { filterSurfaceBlocks, isUnderwater, touchesFluid } from '../../../src/agent/library/surface_filter.js';
import {
    IdleReflexLoop, resolveReflexConfig, isPassiveTool, isHeadUnderwater, isBotIdle,
} from '../../dist/index.js';

// fake world: map "x,y,z" -> block name (default stone = solid)
function fakeBot(blocks, botPos = { x: 0, y: 64, z: 0 }) {
    const key = (x, y, z) => x + ',' + y + ',' + z;
    const mk = (x, y, z) => ({ x, y, z, offset(dx, dy, dz) { return mk(x + dx, y + dy, z + dz); } });
    const bot = {
        entity: { position: { ...botPos } },
        blockAt(p) { return { name: blocks[key(p.x, p.y, p.z)] ?? 'stone', position: p }; },
    };
    const block = (name, x, y, z) => ({ name, position: mk(x, y, z) });
    return { bot, block };
}

/* ---------------- T46 surface filter ---------------- */

test('T46 shoreline: sand with water on one side (air above) is rejected', () => {
    // beach sand at y=63, water touching its east side at the same level, air above the sand
    const { bot, block } = fakeBot({ '4,64,0': 'air', '5,63,0': 'water', '9,64,0': 'air' });
    const shore = block('sand', 4, 63, 0);
    const dry = block('sand', 9, 63, 0);
    assert.equal(touchesFluid(bot, shore.position), true);
    assert.equal(isUnderwater(bot, shore.position), true);
    const r = filterSurfaceBlocks(bot, [shore, dry]);
    assert.deepEqual(r.selected, [dry]);
    assert.equal(r.rejected.underwater, 1);
});

test('T46 shoreline: sand touching flowing water or a waterlogged block on a side is rejected', () => {
    const wl = { name: 'oak_stairs', position: null, getProperties: () => ({ waterlogged: true }) };
    const { bot, block } = fakeBot({ '4,64,0': 'air', '4,63,1': 'flowing_water' });
    assert.equal(isUnderwater(bot, block('sand', 4, 63, 0).position), true);
    const bot2 = fakeBot({ '4,64,0': 'air' }).bot;
    const orig = bot2.blockAt;
    bot2.blockAt = (p) => (p.x === 4 && p.y === 62 && p.z === 0 ? { ...wl, position: p } : orig(p));
    assert.equal(isUnderwater(bot2, block('sand', 4, 63, 0).position), true);
});

test('T46 submerged: riverbed sand with water above is rejected', () => {
    const { bot, block } = fakeBot({ '4,64,0': 'water', '4,65,0': 'water' });
    const bed = block('sand', 4, 63, 0);
    assert.equal(isUnderwater(bot, bed.position), true);
    assert.equal(filterSurfaceBlocks(bot, [bed]).selected.length, 0);
});

test('T46 shoreline: open neighbour with water above it (bot would stand in water beside) is rejected', () => {
    // sand at y=62; its north neighbour (4,62,1) is air, and (4,63,1) above that air is water
    const { bot, block } = fakeBot({ '4,63,0': 'air', '4,62,1': 'air', '4,63,1': 'water', '8,63,0': 'air' });
    const near = block('sand', 4, 62, 0);
    const dry = block('sand', 8, 62, 0);
    assert.equal(isUnderwater(bot, near.position), true);
    assert.deepEqual(filterSurfaceBlocks(bot, [near, dry]).selected, [dry]);
});

test('T46 dig-under: sand below the ground the bot stands on is dropped when ground-level sand exists', () => {
    // bot feet at y=64, ground at y=63. Sand at y=61 is under the surface (digging it = sinking down).
    const { bot, block } = fakeBot({ '3,64,0': 'air', '3,63,0': 'air', '3,62,0': 'air', '7,64,0': 'air' });
    const deep = block('sand', 3, 61, 0);
    const ground = block('sand', 7, 63, 0);
    const r = filterSurfaceBlocks(bot, [deep, ground]);
    assert.deepEqual(r.selected, [ground]);
    assert.equal(r.rejected.below, 1);
});

test('T46 dig-under: if only deeper sand exists it is still returned (ranked, not lost)', () => {
    const { bot, block } = fakeBot({ '3,62,0': 'air', '6,62,0': 'air' });
    const a = block('sand', 3, 61, 0);
    const b = block('sand', 6, 61, 0);
    const r = filterSurfaceBlocks(bot, [a, b]);
    assert.equal(r.selected.length, 2);
    assert.equal(r.rejected.below, 0);
});

test('T46: dry exposed sand on flat ground is still selected', () => {
    const { bot, block } = fakeBot({ '3,64,0': 'air' });
    const sand = block('sand', 3, 63, 0);
    assert.equal(isUnderwater(bot, sand.position), false);
    assert.deepEqual(filterSurfaceBlocks(bot, [sand]).selected, [sand]);
});

/* ---------------- zero-LLM reflexes ---------------- */

function fakeBridge(state) {
    const calls = [];
    return {
        calls,
        states: { Mateo: state },
        agents: [{ name: 'Mateo', in_game: true }],
        jobs: new Map(),
        async runCommand(agent, name, params) { calls.push({ agent, name, params }); return { result: 'ok' }; },
    };
}
const idleState = (extra = {}) => ({
    gameplay: { position: { x: 0, y: 64, z: 0 }, health: 20 },
    action: { current: 'Idle', kind: 'idle', isIdle: true },
    surroundings: { below: 'grass_block', legs: 'air', head: 'air' },
    ...extra,
});
const flush = () => new Promise(r => setTimeout(r, 5));

test('reflex config: on only in agent-agnostic mode; MCP_IDLE_WANDER=0 disables wander only', () => {
    assert.deepEqual(resolveReflexConfig({}, true), { enabled: false, wanderEnabled: false, drownEnabled: false });
    assert.deepEqual(resolveReflexConfig({ MINDCRAFT_BRAIN: '0' }, false), { enabled: true, wanderEnabled: true, drownEnabled: true });
    assert.deepEqual(resolveReflexConfig({ MCP_IDLE_WANDER: '0' }, false), { enabled: true, wanderEnabled: false, drownEnabled: true });
    assert.deepEqual(resolveReflexConfig({ MCP_ANTI_DROWN: 'off' }, false), { enabled: true, wanderEnabled: true, drownEnabled: false });
    assert.equal(resolveReflexConfig({ MCP_IDLE_REFLEX: '1' }, true).enabled, true);
    assert.equal(isPassiveTool('wait_for_chat'), true);
    assert.equal(isPassiveTool('collectBlocks'), false);
    assert.equal(isBotIdle(idleState()), true);
    assert.equal(isHeadUnderwater(idleState({ surroundings: { legs: 'water', head: 'water' } })), true);
});

test('idle wander triggers only after the idle threshold', async () => {
    let t = 100000;
    const bridge = fakeBridge(idleState());
    const loop = new IdleReflexLoop(bridge, { idleMs: 20000, now: () => t, log: () => {} });
    loop.onToolEnd('start_bot', { username: 'Mateo' });
    t += 10000;
    await loop.tick();
    assert.equal(bridge.calls.length, 0, 'no wander before 20 s');
    // listening does not reset the idle clock
    loop.onToolStart('wait_for_chat', { agent: 'Mateo' });
    loop.onToolEnd('wait_for_chat', { agent: 'Mateo' });
    t += 11000;
    await loop.tick();
    await flush();
    assert.equal(bridge.calls.length, 1);
    assert.equal(bridge.calls[0].name, 'wander');
    assert.ok(bridge.calls[0].params.radius >= 6 && bridge.calls[0].params.radius <= 8);
    loop.stop();
});

test('idle wander yields when an acting MCP tool call runs, and the clock restarts after it', async () => {
    let t = 100000;
    const bridge = fakeBridge(idleState());
    const loop = new IdleReflexLoop(bridge, { idleMs: 20000, now: () => t, log: () => {} });
    loop.onToolEnd('start_bot', { username: 'Mateo' });
    t += 25000;
    await loop.tick();
    await flush();
    assert.equal(bridge.calls.filter(c => c.name === 'wander').length, 1);
    loop.onToolStart('collectBlocks', { agent: 'Mateo', type: 'sand' });
    const b = loop.bots.get('Mateo');
    assert.equal(b.wanderRunning, false, 'idle wander yields to the tool call');
    assert.equal(b.acting, 1);
    t += 30000; // long tool call
    bridge.states.Mateo = idleState();
    await loop.tick();
    assert.equal(bridge.calls.filter(c => c.name === 'wander').length, 1, 'no wander while a tool call is running');
    loop.onToolEnd('collectBlocks', { agent: 'Mateo' });
    t += 5000;
    await loop.tick();
    assert.equal(bridge.calls.filter(c => c.name === 'wander').length, 1, 'idle clock restarted when the tool ended');
    assert.equal(bridge.calls.filter(c => c.name === 'stop').length, 0, 'no stop sent that could cancel the agent command');
    loop.stop();
});

test('idle wander does not run while the bot is busy', async () => {
    let t = 100000;
    const bridge = fakeBridge(idleState({ action: { current: 'Collecting', kind: 'action', isIdle: false } }));
    const loop = new IdleReflexLoop(bridge, { idleMs: 20000, now: () => t, log: () => {} });
    t += 60000;
    await loop.tick();
    assert.equal(bridge.calls.length, 0);
    loop.stop();
});

test('MCP_IDLE_WANDER=0 disables the idle wander cleanly', async () => {
    let t = 100000;
    const cfg = resolveReflexConfig({ MCP_IDLE_WANDER: '0' }, false);
    const bridge = fakeBridge(idleState());
    const loop = new IdleReflexLoop(bridge, { ...cfg, idleMs: 20000, now: () => t, log: () => {} });
    t += 120000;
    await loop.tick();
    assert.equal(bridge.calls.length, 0);
    const off = new IdleReflexLoop(bridge, { ...resolveReflexConfig({}, true), log: () => {} });
    assert.equal(off.start(), false, 'brain mode: loop not started');
    loop.stop();
});

test('anti-drowning: head underwater while idle -> stop + goToSurface, no LLM', async () => {
    let t = 100000;
    const bridge = fakeBridge(idleState({ surroundings: { below: 'sand', legs: 'water', head: 'water' } }));
    const loop = new IdleReflexLoop(bridge, { idleMs: 20000, now: () => t, log: () => {} });
    await loop.tick();
    assert.equal(bridge.calls.length, 0, 'one wet tick is not enough (transient splash)');
    t += 2000;
    await loop.tick();
    await flush();
    assert.deepEqual(bridge.calls.map(c => c.name), ['stop', 'goToSurface']);
    loop.stop();
});

test('anti-drowning leaves the agent\'s own busy action alone, and never wanders while submerged', async () => {
    let t = 100000;
    const bridge = fakeBridge(idleState({
        action: { current: 'Collecting', kind: 'action', isIdle: false },
        surroundings: { below: 'sand', legs: 'water', head: 'water' },
    }));
    const loop = new IdleReflexLoop(bridge, { idleMs: 20000, now: () => t, log: () => {} });
    for (let i = 0; i < 5; i++) { t += 2000; await loop.tick(); }
    assert.equal(bridge.calls.length, 0);
    loop.stop();
});

test('reflex loop start/stop manages its timer', () => {
    const loop = new IdleReflexLoop(fakeBridge(idleState()), { log: () => {} });
    assert.equal(loop.start(), true);
    assert.ok(loop.timer);
    loop.stop();
    assert.equal(loop.timer, null);
});
