import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import mcdata from 'minecraft-data';
import { getNearbyNotableBlocks } from '../../../src/agent/library/full_state.js';

const RE = /(_log|_ore|^stone$|^cobblestone$|^deepslate$|^crafting_table$|^furnace$|^chest$|^coal_block$)/;
const md = mcdata('1.21.4');

// fake world: columns of 24 sections, each section a flat array of state ids with a palette
function makeBot(fill) {
    const minY = -64;
    const columns = new Map();
    const stateAt = (x, y, z) => md.blocksByName[fill(x, y, z) ?? 'air'].minStateId;
    const getColumn = (cx, cz) => {
        const key = cx + ',' + cz;
        const sections = [];
        for (let sy = 0; sy < 24; sy++) {
            const data = new Uint16Array(4096);
            const pal = new Set();
            for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
                const sid = stateAt(cx * 16 + x, minY + sy * 16 + y, cz * 16 + z);
                data[(y << 8) | (z << 4) | x] = sid;
                pal.add(sid);
            }
            sections.push({ data: { get: (i) => data[i] }, palette: [...pal] });
        }
        const col = { sections };
        columns.set(key, col);
        return col;
    };
    const pos = { x: 0.5, y: 64, z: 0.5, clone() { return { ...this, clone: this.clone, distanceTo: this.distanceTo }; }, distanceTo(o) { return Math.hypot(this.x - o.x, this.y - o.y, this.z - o.z); } };
    return {
        registry: md,
        game: { minY },
        world: { getColumn },
        entity: { position: pos },
        blockAt(p) { const n = fill(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) ?? 'air'; return { name: n }; },
    };
}

function brute(bot, radius) {
    const o = bot.entity.position;
    const ox = Math.floor(o.x), oy = Math.floor(o.y), oz = Math.floor(o.z);
    const found = new Set();
    for (let x = -radius; x <= radius; x++) for (let y = -radius; y <= radius; y++) for (let z = -radius; z <= radius; z++) {
        if (x * x + y * y + z * z > radius * radius) continue;
        const n = bot.blockAt({ x: ox + x, y: oy + y, z: oz + z }).name;
        if (RE.test(n)) found.add(n);
    }
    return [...found].sort();
}

const terrain = (x, y, z) => {
    if (y < 50) return 'stone';
    if (y < 60) return 'dirt';
    if (y === 60) return 'grass_block';
    if (x === 5 && z === 5 && y >= 61 && y <= 64) return 'oak_log';
    if (x === -9 && z === 3 && y === 61) return 'crafting_table';
    if (x === 14 && z === -14 && y === 61) return 'furnace'; // outside radius 16? 14^2+14^2=392 > 256, outside
    if (x === 3 && z === -12 && y === 61) return 'iron_ore';
    if (x === 0 && z === 15 && y === 61) return 'chest';
    return 'air';
};

test('T41 notable blocks scan matches a brute-force scan and respects the radius', () => {
    const bot = makeBot(terrain);
    const got = [...getNearbyNotableBlocks(bot, 16)].sort();
    assert.deepEqual(got, brute(bot, 16));
    for (const n of ['stone', 'oak_log', 'crafting_table', 'iron_ore', 'chest']) assert.ok(got.includes(n), n);
    assert.ok(!got.includes('furnace'), 'furnace at ~19.8 blocks is outside radius 16');
});

test('T41 notable blocks scan is fast (well under one physics tick)', () => {
    const bot = makeBot(terrain);
    getNearbyNotableBlocks(bot, 16, 0);
    const t = performance.now();
    for (let i = 1; i <= 20; i++) getNearbyNotableBlocks(bot, 16, i * 10000); // force recompute
    const avg = (performance.now() - t) / 20;
    assert.ok(avg < 25, 'avg scan ms ' + avg.toFixed(2));
});

test('T41 notable blocks are cached briefly and refreshed after moving or after the TTL', () => {
    let logs = false;
    const bot = makeBot((x, y, z) => (logs && x === 2 && z === 2 && y === 61 ? 'birch_log' : terrain(x, y, z)));
    const a = getNearbyNotableBlocks(bot, 16, 1000);
    logs = true;
    assert.equal(getNearbyNotableBlocks(bot, 16, 2000), a, 'cached within TTL');
    assert.ok(!getNearbyNotableBlocks(bot, 16, 2000).includes('birch_log'));
    assert.ok(getNearbyNotableBlocks(bot, 16, 1000 + 5001).includes('birch_log'), 'refreshed after TTL');
    logs = false;
    const b = getNearbyNotableBlocks(bot, 16, 20000);
    logs = true;
    bot.entity.position.x += 6;
    assert.ok(getNearbyNotableBlocks(bot, 16, 20100).includes('birch_log'), 'refreshed after moving > 4 blocks');
    assert.ok(b);
});

test('T41 falls back to findBlocks when the world has no readable sections', () => {
    const bot = makeBot(terrain);
    bot.world = {};
    bot.findBlocks = () => [{ x: 5, y: 61, z: 5 }, { x: 0, y: 40, z: 0 }];
    const got = getNearbyNotableBlocks(bot, 16);
    assert.deepEqual(got, ['oak_log', 'stone']);
});

