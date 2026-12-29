import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import { safeStandAt, safeLine, findSafeStrollTarget, safeDirection } from '../../../src/agent/library/safe_ground.js';
import { wander } from '../../../src/agent/library/moves.js';
import { moveAway } from '../../../src/agent/library/skills.js';

function islandBot(opts = {}) {
    const minX = opts.minX ?? -3, maxX = opts.maxX ?? 3, minZ = opts.minZ ?? -3, maxZ = opts.maxZ ?? 3;
    const top = 68;
    const bot = {
        output: '', interrupt_code: false, controls: {}, log: [], looks: 0, goals: [],
        entity: { position: new Vec3(opts.x ?? 0.5, 69, opts.z ?? 0.5), yaw: 0, type: 'player', height: 1.8, onGround: true },
        entities: {}, players: {}, inventory: { items: () => [] },
        game: { gameMode: 'survival' },
        modes: { isOn: () => false, pause() {}, unpause() {} },
        setControlState(k, v) { this.controls[k] = v; },
        clearControlStates() { for (const k of Object.keys(this.controls)) this.controls[k] = false; },
        look() { this.looks++; return Promise.resolve(); },
        lookAt() { this.looks++; return Promise.resolve(); },
        swingArm() {},
        onIsland(x, z) { return x >= minX && x <= maxX && z >= minZ && z <= maxZ; },
        blockAt(p) {
            const on = this.onIsland(Math.floor(p.x), Math.floor(p.z));
            const name = on && Math.floor(p.y) <= top ? 'grass_block' : 'air';
            return { name, position: p, boundingBox: name === 'air' ? 'empty' : 'block' };
        },
    };
    bot.pathfinder = {
        stop() {}, setGoal() {}, setMovements() {},
        goto: async (goal) => { bot.goals.push(goal); await new Promise(r => setTimeout(r, 5)); },
        getPathTo: () => ({ path: [], status: 'noPath' }),
    };
    return bot;
}

test('safe ground: island interior is safe, edge cells and void are not', () => {
    const bot = islandBot();
    assert.equal(safeStandAt(bot, 0, 0, 69), 69);
    assert.equal(safeStandAt(bot, 3, 0, 69), null, 'east edge cell');
    assert.equal(safeStandAt(bot, 3, 3, 69), null, 'corner cell');
    assert.equal(safeStandAt(bot, 2, 2, 69), 69, 'one block in from the corner');
    assert.equal(safeStandAt(bot, 6, 0, 69), null, 'void');
    assert.equal(safeLine(bot, new Vec3(0.5, 69, 0.5), { x: 0.5, y: 69, z: -1.5 }), true);
    assert.equal(safeLine(bot, new Vec3(0.5, 69, 0.5), { x: 5.5, y: 69, z: 0.5 }), false);
});

test('safe stroll targets on a small island are always interior cells reachable over safe ground', () => {
    const bot = islandBot();
    let seed = 1;
    const rng = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    let found = 0;
    for (let i = 0; i < 200; i++) {
        const spot = findSafeStrollTarget(bot, bot.entity.position.clone(), 7, rng);
        if (!spot) continue;
        found++;
        assert.ok(Math.abs(spot.x) <= 2 && Math.abs(spot.z) <= 2, 'off-interior target ' + JSON.stringify(spot));
    }
    assert.ok(found > 0, 'interior targets exist');
});

test('safe direction refuses steps toward the island edge', () => {
    const bot = islandBot({ x: 1.5, z: 0.5 });
    assert.equal(safeDirection(bot, -Math.PI / 2, 1.0), false, 'east toward edge');
    assert.equal(safeDirection(bot, Math.PI / 2, 1.0), true, 'west toward center');
});

test('wander on a tiny island never paths or walks outside the interior', async () => {
    const bot = islandBot({ minX: -2, maxX: 2, minZ: -2, maxZ: 2 });
    setTimeout(() => { bot.interrupt_code = true; }, 2500);
    await wander(bot, 5, 7);
    for (const g of bot.goals) {
        assert.ok(Math.abs(g.x - 0.5) <= 1 && Math.abs(g.z - 0.5) <= 1, 'wander goal off interior ' + JSON.stringify({ x: g.x, z: g.z }));
    }
});

test('wander on a one-block pillar finds no safe stroll target', () => {
    const bot = islandBot({ minX: 0, maxX: 0, minZ: 0, maxZ: 0 });
    assert.equal(findSafeStrollTarget(bot, bot.entity.position.clone(), 7), null);
});
