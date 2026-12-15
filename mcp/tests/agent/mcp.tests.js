// In-world MCP tests. Same shape, site and assertions as tests/agent/agent.tests.js —
// the bot is started the same way (harness, mock model, platform at y=200) and checked
// the same way (agent.state, agent.inventory, expectBlock), but every action is driven
// through MCP tool calls instead of chat commands typed through the mock model.
// Tests are prefixed "mcp:"; a test with `lifecycle: true` gets its own MCP-managed bot
// (its own MindServer port, started by start_bot) instead of the harness agent.
// Run with: node mcp/tests/agent/run.js [--filter text] [--at x,z] [--y 200] [--port 55916] [--mindserver 8099]

import assert from 'node:assert/strict';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import { sleep, waitFor } from '../../../tests/agent/site.js';
import { McpTestClient } from './client.js';

const server_path = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../server.js');
const saidBy = (agent, res) => [res?.text ?? '', ...agent.outputs].join('\n');

export const tests = [
    {
        name: 'mcp: runs a direct command without the model',
        run: async ({ agent, mcp }) => {
            const res = await mcp.cmd('stats');
            assert.match(res.text, /STATS/);
            assert.match(res.text, /Gamemode: creative/);
            await agent.expectOutput(/STATS/);
        }
    },
    {
        name: 'mcp: fills blocks by hand with the fillBlocks command',
        run: async ({ mcp, at, expectBlock }) => {
            const a = at(4, 0, 2), b = at(5, 0, 3);
            const res = await mcp.cmd('fillBlocks', { type: 'oak_planks', x1: a.x, y1: a.y, z1: a.z, x2: b.x, y2: b.y, z2: b.z });
            assert.match(res.text, /Filled 4 of 4 blocks/);
            for (const [x, z] of [[4, 2], [4, 3], [5, 2], [5, 3]])
                await expectBlock(x, 0, z, 'oak_planks');
        }
    },
    {
        name: 'mcp: scans a region with the scanBlocks command',
        run: async ({ mcp, at, fill }) => {
            await fill(4, 0, 2, 4, 1, 2, 'gold_block');
            const a = at(3, 0, 2), b = at(5, 1, 2);
            const res = await mcp.cmd('scanBlocks', { x1: a.x, y1: a.y, z1: a.z, x2: b.x, y2: b.y, z2: b.z });
            assert.match(res.text, /gold_block: 2/);
            assert.match(res.text, /\.A\./);
        }
    },
    {
        name: 'mcp: collects blocks and crafts in survival',
        gamemode: 'survival',
        run: async ({ agent, mcp, fill }) => {
            await fill(5, 0, 2, 5, 1, 2, 'oak_log');
            const collected = await mcp.cmd('collectBlocks', { type: 'oak_log', num: 2 });
            assert.match(collected.text, /Collected \d oak_log\. Gained 2 oak_log/);
            const crafted = await mcp.cmd('craftRecipe', { recipe_name: 'oak_planks', num: 2 });
            assert.match(crafted.text, /crafted/i);
            await agent.untilIdle();
            assert.equal(agent.inventory.oak_planks, 8);
        }
    },
    {
        name: 'mcp: smelts without restarting, and can craft with what it smelted',
        gamemode: 'survival',
        run: async ({ agent, mcp, command, readLog }) => {
            await command(`/give ${agent.name} furnace 1`);
            await command(`/give ${agent.name} raw_iron 2`);
            await command(`/give ${agent.name} coal 1`);
            const smelted = await mcp.cmd('smeltItem', { item_name: 'raw_iron', num: 2 });
            assert.match(smelted.text, /Successfully smelted raw_iron, got 2 iron_ingot/);
            const crafted = await mcp.cmd('craftRecipe', { recipe_name: 'shears', num: 1 });
            assert.match(crafted.text, /Successfully crafted shears/);
            assert.ok(!/Restarting agent|exited with code/.test(readLog()), 'the agent process restarted');
        }
    },
    {
        name: 'mcp: smelts in the furnace it is given, not the nearest',
        gamemode: 'survival',
        run: async ({ agent, mcp, command, at }) => {
            const near = at(4, 0, 2), far = at(11, 0, 11);
            try {
                await command(`/setblock ${near.x} ${near.y} ${near.z} furnace`);
                await command(`/setblock ${far.x} ${far.y} ${far.z} furnace`);
                await command(`/give ${agent.name} raw_iron 1`);
                await command(`/give ${agent.name} coal 1`);
                const res = await mcp.cmd('smeltItem', { item_name: 'raw_iron', num: 1, furnace: { block_loc: [far.x, far.y, far.z] } });
                assert.match(res.text, /Successfully smelted raw_iron, got 1 iron_ingot/);
                const p = agent.state.gameplay.position;
                const to = (block) => Math.hypot(p.x - block.x - 0.5, p.y - block.y, p.z - block.z - 0.5);
                assert.ok(to(far) < 5 && to(near) > 5, `it is ${to(far).toFixed(1)} from the furnace it was given and ${to(near).toFixed(1)} from the nearest`);
            } finally {
                await command(`/setblock ${near.x} ${near.y} ${near.z} air`);
                await command(`/setblock ${far.x} ${far.y} ${far.z} air`);
            }
        }
    },
    {
        name: 'mcp: places a block from its inventory in survival',
        gamemode: 'survival',
        run: async ({ agent, mcp, command, at, expectBlock }) => {
            await command(`/give ${agent.name} cobblestone 4`);
            const a = at(4, 0, 2), b = at(4, 0, 3);
            const res = await mcp.cmd('fillBlocks', { type: 'cobblestone', x1: a.x, y1: a.y, z1: a.z, x2: b.x, y2: b.y, z2: b.z });
            assert.match(res.text, /Filled 2 of 2 blocks/);
            await expectBlock(4, 0, 3, 'cobblestone');
            await agent.untilIdle();
            assert.equal(agent.inventory.cobblestone, 2);
        }
    },
    {
        name: 'mcp: puts several items in a chest with one command, and takes some back',
        gamemode: 'survival',
        run: async ({ agent, mcp, command, fill }) => {
            await fill(4, 0, 2, 4, 0, 2, 'chest');
            await command(`/give ${agent.name} cobblestone 12`);
            await command(`/give ${agent.name} coal 3`);
            const stored = await mcp.cmd('putInChest', { items: { cobblestone: 10, coal: 3 } });
            assert.match(saidBy(agent, stored), /put 10 cobblestone in the chest[\s\S]*put 3 coal in the chest/);
            await agent.untilIdle();
            assert.equal(agent.inventory.cobblestone, 2);
            assert.equal(agent.inventory.coal, undefined);
            const taken = await mcp.cmd('takeFromChest', { items: { coal: 2, cobblestone: 4 } });
            assert.match(saidBy(agent, taken), /took 2 coal from the chest[\s\S]*took 4 cobblestone from the chest/);
            await agent.untilIdle();
            assert.equal(agent.inventory.cobblestone, 6);
            assert.equal(agent.inventory.coal, 2);
        }
    },
    {
        name: 'mcp: gives up on a goal it can not reach instead of hanging',
        run: async ({ agent, mcp, fill, at }) => {
            await fill(6, 0, 6, 10, 4, 10, 'bedrock hollow');
            const t = at(8, 1, 8);
            const res = await mcp.cmd('goTo', { target: { block_loc: [t.x, t.y, t.z] }, closeness: 0 });
            assert.match(saidBy(agent, res), /Pathfinding stopped|Unable to reach|Path not found/);
            await agent.untilIdle(60000);
        }
    },
    {
        name: 'mcp: follows an entity for a number of seconds, and a player until it is stopped',
        modes: ['item_collecting'],
        run: async ({ agent, mcp, command, at, bot }) => {
            const spot = at(7, 1, 7);
            await command(`/summon cow ${spot.x} ${spot.y} ${spot.z} {NoAI:1b,Tags:["follow_test"]}`);
            try {
                const drop = at(2, 1, 8);
                await command(`/summon item ${drop.x} ${drop.y} ${drop.z} {Item:{id:"minecraft:emerald",count:1}}`);
                const followed = await mcp.cmd('follow', { target: { entity_type: 'cow' }, seconds: 12 });
                assert.match(saidBy(agent, followed), /actively following cow \(entity \d+\) for 12 seconds/);
                assert.match(saidBy(agent, followed), /Followed cow \(entity \d+\) for 1[23] seconds/);
                await agent.untilIdle(10000);
                const long = mcp.startCmd('follow', { target: { player: bot.username }, seconds: -1 });
                await agent.untilAction('action:follow');
                await mcp.cmd('stop');
                await long.done;
                await agent.untilIdle(10000);
                agent.outputs.length = 0;
                const missing = await mcp.cmd('follow', { target: { entity_type: 'warden' }, seconds: 5 });
                assert.match(saidBy(agent, missing), /warden/i);
                await agent.untilIdle(10000);
            } finally {
                await command('/kill @e[tag=follow_test]');
            }
        }
    },
    {
        name: 'mcp: switches a mode through MCP',
        run: async ({ mcp }) => {
            const on = await mcp.cmd('setMode', { mode_name: 'hunting', on: true });
            assert.match(on.text, /Mode hunting is now on/);
            const off = await mcp.callOk('set_mode', { mode_name: 'hunting', on: false });
            const modes = off.structured?.modes ?? [];
            const hunting = modes.find(m => m.name === 'hunting');
            assert.ok(!hunting || hunting.on === false, 'hunting should be off after set_mode');
            assert.match(off.text, /hunting/);
        }
    },
    {
        name: 'mcp: a command that does not exist and one with bad arguments come back as errors',
        run: async ({ mcp }) => {
            const unknown = await mcp.run('doAFlip', {});
            assert.equal(unknown.isError, true);
            assert.match(unknown.text, /doAFlip is not a command/);
            // through the typed tool the schema itself rejects the missing param before the bot is asked
            const typed = await mcp.cmd('blockAt', { x: 1, y: 2 }).catch(e => ({ text: e.message, isError: true }));
            assert.equal(typed.isError, true);
            assert.match(typed.text, /z/);
            // through the generic tool the bot's own validation answers, with its usual wording
            const generic = await mcp.run('blockAt', { x: 1, y: 2 });
            assert.equal(generic.isError, true);
            assert.match(generic.text, /missing param 'z'/);
        }
    },
    {
        name: 'mcp: stops a long-running command and keeps working',
        run: async ({ agent, mcp, command, at }) => {
            const spot = at(7, 1, 7);
            await command(`/summon cow ${spot.x} ${spot.y} ${spot.z} {NoAI:1b,Tags:["stop_test"]}`);
            try {
                const long = mcp.startCmd('follow', { target: { entity_type: 'cow' }, seconds: -1 });
                await agent.untilAction('action:follow');
                await mcp.cmd('stop');
                await long.done;
                await agent.untilIdle(15000);
                const stats = await mcp.cmd('stats');
                assert.match(stats.text, /STATS/);
            } finally {
                await command('/kill @e[tag=stop_test]');
            }
        }
    },
    {
        name: 'mcp: start_bot reuses a running MindServer instead of spawning another',
        run: async ({ agent, mcp, lanAddress }) => {
            const before = await mcp.callOk('bot_status');
            assert.equal(before.structured?.spawned_by_mcp, false);
            const started = await mcp.callOk('start_bot', { lan_address: lanAddress, username: agent.name });
            assert.equal(started.structured?.status, 'running');
            assert.equal(started.structured?.reused, true);
            const after = await mcp.callOk('bot_status');
            assert.equal(after.structured?.spawned_by_mcp, false);
            const stats = await mcp.cmd('stats');
            assert.match(stats.text, /STATS/);
        }
    },
    {
        // `lifecycle: true`: the runner gives this test its own MCP client on its own
        // MindServer port, and the bot is started by start_bot itself — the real user path.
        name: 'mcp: start_bot spawns its own bot, offers its commands, and stop_bot stops it',
        lifecycle: true,
        run: async ({ mcp, lanAddress }) => {
            const started = await mcp.callOk('start_bot', { lan_address: lanAddress, username: 'mcp_lifecycle' });
            assert.equal(started.structured?.status, 'running');
            assert.equal(started.structured?.reused, false);
            assert.equal(started.structured?.username, 'mcp_lifecycle');

            const names = await mcp.toolNames();
            for (const tool of ['stats', 'inventory', 'collectBlocks', 'fillBlocks', 'stop'])
                assert.ok(names.includes(tool), `dynamic tool ${tool} should be listed once the bot is in game`);

            const stats = await mcp.cmd('stats');
            assert.match(stats.text, /STATS/);

            // the MCP-spawned bot has no insecure coding: newAction refuses, in words
            const coded = await mcp.run('newAction', { prompt: 'Build something.' });
            assert.match(coded.text, /newAction not allowed|disabled/i);

            const stopped = await mcp.callOk('stop_bot');
            assert.equal(stopped.structured?.status, 'stopped');
            assert.equal(stopped.structured?.mode, 'spawned');
        }
    },
    {
        name: 'mcp: a bot spawned by an MCP server dies with that server',
        lifecycle: true,
        run: async ({ lanAddress, mindserverPort }) => {
            // a second server (own port) whose whole lifetime this test manages by hand
            const probe_port = mindserverPort + 200;
            const other = new McpTestClient({ mindserverPort: probe_port, serverPath: server_path });
            await other.connect();
            try {
                const started = await other.callOk('start_bot', { lan_address: lanAddress, username: 'mcp_exit' });
                assert.equal(started.structured?.status, 'running');
                // closing the client ends the server's stdin; its bridge must stop the bot it spawned
                await other.close();
                const port_open = () => new Promise((resolve) => {
                    const sock = net.connect(probe_port, '127.0.0.1');
                    sock.once('connect', () => { sock.destroy(); resolve(true); });
                    sock.once('error', () => resolve(false));
                    sock.setTimeout(1000, () => { sock.destroy(); resolve(true); });
                });
                await waitFor(async () => !(await port_open()), 20000, 'the spawned bot\'s MindServer to go away with the MCP server');
            } finally {
                await other.close().catch(() => {});
            }
        }
    },
];
