// Unit tests for the MCP bridge and schema generation. No game, no MindServer, no keys:
// the socket is faked, exactly like commands.test.js needs nothing but the command specs.
// Run with: npm --prefix mcp test   (or: node --test mcp/tests/unit/mcp.test.js)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { getCommandSpec, getCommand, buildCommand } from '../../../src/agent/commands/index.js';
import { useVersion } from '../../../src/utils/mcdata.js';
import { commandToolSchema, paramToZod, commandsToToolSchemas } from '../../dist/schemas/tools.js';
import { parseLanAddress, resolveStartInput, resolveBotNode, validateUsername, MindServerBridge } from '../../dist/bridge/index.js';

useVersion('1.21.1'); // block and item names are checked against the game data, as in commands.test.js

const specOf = (name) => getCommandSpec().find(c => c.name === name);
const schemaOf = (name) => commandToolSchema(specOf(name));

// ---- schema generation: mirrors commands.test.js validation cases ----

test('describes every non-operator command as a tool schema with its params', () => {
    const tools = commandsToToolSchemas(getCommandSpec());
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    for (const cmd of getCommandSpec()) {
        if (getCommand(cmd.name)?.operatorOnly) {
            assert.ok(!(cmd.name in byName), `${cmd.name} is operator-only and must not become a dynamic tool`);
        } else {
            assert.ok(byName[cmd.name], `${cmd.name} should have a tool schema`);
            assert.ok(byName[cmd.name].description.length > 0);
        }
    }
    // operator-only commands stay reachable through the generic tool only
    assert.ok(getCommand('restart')?.operatorOnly);
    assert.ok(!('restart' in byName));
});

test('required params are required and optional params keep their defaults out of the schema', () => {
    // mirrors commands.test.js "fills in optional params with their defaults":
    // goTo target is required, closeness defaults to 3 and search_range to 64 on the agent side.
    const shape = schemaOf('goTo').inputSchema;
    const obj = z.object(shape);
    assert.equal(obj.safeParse({}).success, false, 'missing target must fail');
    assert.equal(obj.safeParse({ target: { player: 'bob' } }).success, true, 'only the required param is enough');
    assert.equal(shape.closeness.isOptional(), true);
    assert.equal(shape.search_range.isOptional(), true);
    assert.equal(obj.safeParse({ target: { player: 'bob' }, closeness: 0 }).success, true);
});

test('params may be given in any order: the schema is an object, not a positional list', () => {
    // mirrors commands.test.js "puts params in the order the command takes them"
    const shape = schemaOf('setMode').inputSchema;
    assert.deepEqual(Object.keys(shape).sort(), ['mode_name', 'on']);
    assert.equal(z.object(shape).safeParse({ on: false, mode_name: 'hunting' }).success, true);
});

test('a command without params takes an empty object', () => {
    const shape = schemaOf('stats').inputSchema;
    assert.deepEqual(Object.keys(shape), []);
    assert.equal(z.object(shape).safeParse({}).success, true);
});

test('unknown commands and unknown params are rejected before they reach the bot', () => {
    // mirrors commands.test.js "reports bad commands clearly"
    assert.throws(() => schemaOf('flyToTheMoon'), /not a command/);
    const obj = z.object(schemaOf('moveAway').inputSchema).strict();
    assert.equal(obj.safeParse({ distance: 5, speed: 2 }).success, false, 'moveAway has no param speed');
});

test('domain limits from the command definition are in the schema', () => {
    // mirrors commands.test.js: digDown distance must be in [1, ...] and a whole number
    const obj = z.object(schemaOf('digDown').inputSchema);
    assert.equal(obj.safeParse({ distance: 0 }).success, false);
    assert.equal(obj.safeParse({ distance: 2.5 }).success, false);
    assert.equal(obj.safeParse({ distance: 3 }).success, true);
});

test('numbers written as strings are rejected: MCP tools are typed, unlike chat text', () => {
    // deliberate divergence from commands.test.js "accepts numbers and booleans written as strings":
    // the host model emits native tool calls, so the SDK/Zod layer enforces real types.
    const obj = z.object(schemaOf('moveAway').inputSchema);
    assert.equal(obj.safeParse({ distance: '5' }).success, false);
    const mode = z.object(schemaOf('setMode').inputSchema);
    assert.equal(mode.safeParse({ mode_name: 'hunting', on: 'false' }).success, false);
});

test('item counts are one object of item name to positive whole count', () => {
    // mirrors commands.test.js "takes several items and their counts as one object"
    const obj = z.object(schemaOf('putInChest').inputSchema);
    assert.equal(obj.safeParse({ items: { oak_log: 5, cobblestone: 32 } }).success, true);
    assert.equal(obj.safeParse({ items: { dirt: 0 } }).success, false);
    assert.equal(obj.safeParse({ items: { dirt: 2.5 } }).success, false);
    assert.equal(obj.safeParse({ items: {} }).success, false, 'empty counts carry no items');
    assert.equal(obj.safeParse({}).success, false, 'items is required');
    // the same object still passes the bot's own validation and normalizes names
    assert.deepEqual(buildCommand('putInChest', { items: { oak_plank: 2 } }).args, [{ oak_planks: 2 }, undefined]);
});

test('a target is an object with exactly one field its param accepts', () => {
    // mirrors commands.test.js "a target is an object with one of the fields its param accepts"
    const goTo = z.object(schemaOf('goTo').inputSchema).strict();
    assert.equal(goTo.safeParse({ target: { player: 'bob' } }).success, true);
    assert.equal(goTo.safeParse({ target: { entity_id: 4312 } }).success, true);
    assert.equal(goTo.safeParse({ target: { block_type: 'oak_log' } }).success, true);
    assert.equal(goTo.safeParse({ target: { block_loc: [1, 64, -3] } }).success, true);
    assert.equal(goTo.safeParse({ target: { player: 'bob', entity_id: 3 } }).success, false, 'two fields at once');
    assert.equal(goTo.safeParse({ target: {} }).success, false, 'no field at all');
    assert.equal(goTo.safeParse({ target: { block_loc: [1, 64] } }).success, false, 'a position is three whole numbers');
    // a param that only accepts some fields rejects the others in the schema itself
    const attack = z.object(schemaOf('attack').inputSchema).strict();
    assert.equal(attack.safeParse({ target: { entity_type: 'zombie' } }).success, true);
    assert.equal(attack.safeParse({ target: { block_loc: [1, 64, 1] } }).success, false, 'attack takes no block_loc target');
});

test('an unknown param type falls back to a string instead of breaking generation', () => {
    const s = paramToZod({ type: 'SomethingNew', description: 'a mystery param' });
    assert.equal(s.safeParse('anything').success, true);
});

// ---- start_bot input resolution: ask, never guess ----

test('parses a LAN address as host and port', () => {
    assert.deepEqual(parseLanAddress('192.168.1.42:55916'), { host: '192.168.1.42', port: 55916 });
    assert.deepEqual(parseLanAddress('localhost:55916'), { host: 'localhost', port: 55916 });
    assert.deepEqual(parseLanAddress('  play.example.com:25565 '), { host: 'play.example.com', port: 25565 });
});

test('a LAN address without a port is not guessed at', () => {
    const parsed = parseLanAddress('192.168.1.42');
    assert.equal(parsed.host, '192.168.1.42');
    assert.equal(parsed.port, undefined);
    assert.match(parsed.error, /port/i);
    assert.match(parseLanAddress('host:notaport').error, /port/i);
    assert.match(parseLanAddress('host:99999').error, /port/i);
    assert.match(parseLanAddress('').error, /empty|address/i);
});

test('start_bot with no address at all asks for the LAN address', () => {
    const res = resolveStartInput({}, {});
    assert.equal(res.ok, false);
    assert.deepEqual(res.needs_input.missing, ['lan_address']);
    assert.match(res.needs_input.question, /Open to LAN/);
    assert.match(res.needs_input.question, /55916|host:port|:\d+/);
});

test('start_bot with a host but no port asks only for the port', () => {
    const res = resolveStartInput({ host: '192.168.1.42' }, {});
    assert.equal(res.ok, false);
    assert.deepEqual(res.needs_input.missing, ['port']);
    assert.match(res.needs_input.question, /port/i);
});

test('an address given in the MCP config env is provided, not guessed', () => {
    const res = resolveStartInput({}, { MINECRAFT_HOST: '10.0.0.2', MINECRAFT_PORT: '55916' });
    assert.equal(res.ok, true);
    assert.equal(res.host, '10.0.0.2');
    assert.equal(res.port, 55916);
});

test('explicit params beat lan_address, which beats the env', () => {
    assert.equal(resolveStartInput({ host: 'h1', port: 1, lan_address: 'h2:2' }, {}).host, 'h1');
    assert.equal(resolveStartInput({ lan_address: 'h2:2' }, { MINECRAFT_HOST: 'h3', MINECRAFT_PORT: '3' }).host, 'h2');
});

test('the username defaults to andy, explicit and env values win, junk is rejected', () => {
    assert.equal(validateUsername('andy'), true);
    assert.equal(validateUsername('ab'), false, 'too short for a Minecraft name');
    assert.equal(validateUsername('has space'), false);
    assert.equal(validateUsername('way_too_long_name'), false);
    assert.equal(resolveStartInput({ lan_address: 'h:1' }, {}).username, 'andy');
    assert.equal(resolveStartInput({ lan_address: 'h:1' }, { MINDCRAFT_USERNAME: 'env_bot' }).username, 'env_bot');
    assert.equal(resolveStartInput({ lan_address: 'h:1', username: 'given_bot' }, { MINDCRAFT_USERNAME: 'env_bot' }).username, 'given_bot');
    const bad = resolveStartInput({ lan_address: 'h:1', username: 'no spaces' }, {});
    assert.equal(bad.ok, false);
    assert.match(bad.error, /username/i);
});

test('a Microsoft-auth bot must be given its exact account name: it is asked, not guessed', () => {
    const res = resolveStartInput({ lan_address: 'h:1', auth: 'microsoft' }, {});
    assert.equal(res.ok, false);
    assert.deepEqual(res.needs_input.missing, ['username']);
    const named = resolveStartInput({ lan_address: 'h:1', auth: 'microsoft', username: 'RealName' }, {});
    assert.equal(named.ok, true);
    assert.equal(named.auth, 'microsoft');
});

// ---- bridge over a fake socket: structured in, structured out ----

class FakeSocket {
    constructor() {
        this.handlers = {};
        this.sent = [];
        this.responders = {};   // event -> (...args) => ack value
        this.connected = false;
    }
    on(event, cb) { (this.handlers[event] ??= []).push(cb); return this; }
    fire(event, ...args) { for (const cb of this.handlers[event] ?? []) cb(...args); }
    timeout() { return this; }
    emit(event, ...args) {
        this.sent.push({ event, args: args.filter(a => typeof a !== 'function') });
        const ack = args.find(a => typeof a === 'function');
        if (!ack) return true;
        const respond = this.responders[event];
        if (respond) {
            const value = respond(...args.filter(a => typeof a !== 'function'));
            // socket.io ack with timeout reports (err, res); plain emit reports (res).
            if (this.grandchild) ack(null, value); else ack(value);
        }
        return true;
    }
}

function fakeBridge(responders = {}) {
    const socket = new FakeSocket();
    socket.responders = responders;
    const bridge = new MindServerBridge({
        mindserverPort: 8099,
        socketFactory: () => socket,
    });
    return { bridge, socket };
}

test('run_command forwards name and params as structured data and returns the result', async () => {
    const { bridge, socket } = fakeBridge({
        'run-command': (agent, command) => ({ result: 'STATS\n- Health: 20 / 20', error: null }),
    });
    socket.connected = true;
    const res = await bridge.runCommand('andy', 'stats', {});
    assert.match(res.result, /STATS/);
    assert.equal(res.error, null);
    const sent = socket.sent.find(s => s.event === 'run-command');
    assert.equal(sent.args[0], 'andy');
    assert.deepEqual(sent.args[1], { from: 'MCP', name: 'stats', params: {} });
});

test('run_command surfaces the bot-side validation error as an error, not a throw', async () => {
    // buildCommand already produced this text for the model; the MCP caller gets it verbatim.
    const { bridge, socket } = fakeBridge({
        'run-command': () => ({ result: null, error: "blockAt is missing param 'z'. The params of blockAt are: x (integer), y (integer), z (integer)." }),
    });
    socket.connected = true;
    const res = await bridge.runCommand('andy', 'blockAt', { x: 1, y: 2 });
    assert.match(res.error, /missing param 'z'/);
});

test('run_command to a bot that is not in game says so', async () => {
    const { bridge, socket } = fakeBridge({
        'run-command': () => ({ error: 'andy is not in game.' }),
    });
    socket.connected = true;
    const res = await bridge.runCommand('andy', 'stats', {});
    assert.match(res.error, /not in game/);
});

test('get_commands returns the spec the dynamic tools are generated from', async () => {
    const spec = getCommandSpec();
    const { bridge, socket } = fakeBridge({ 'get-commands': () => spec });
    socket.connected = true;
    const commands = await bridge.getCommands('andy');
    assert.equal(commands[0].name, spec[0].name);
    const sent = socket.sent.find(s => s.event === 'get-commands');
    assert.equal(sent.args[0], 'andy');
});

test('connect asks the MindServer to listen to agents, so state keeps flowing', async () => {
    const { bridge, socket } = fakeBridge();
    const pending = bridge.connect();
    socket.fire('connect');
    await pending;
    assert.ok(socket.sent.some(s => s.event === 'listen-to-agents'));
});

// ---- fast start: Node 20 selection and fail-fast on a dead spawn ----

test('resolveBotNode keeps a Node 20 execPath and prefers a Node 20 override over Node 24', () => {
    assert.equal(resolveBotNode('C:\\node20\\node.exe', 'v20.18.1', {}, () => false), 'C:\\node20\\node.exe');
    assert.equal(resolveBotNode('C:\\node24\\node.exe', 'v24.14.0', { MINDCRAFT_NODE_EXE: 'C:\\node20\\node.exe' }, () => true), 'C:\\node20\\node.exe');
    assert.equal(resolveBotNode('C:\\node24\\node.exe', 'v24.14.0', { MINDCRAFT_NODE_EXE: 'C:\\missing\\node.exe' }, () => false), 'C:\\node24\\node.exe');
});

test('bot-output from in-game chat is captured and surfaced in status', async () => {
    const { bridge, socket } = fakeBridge();
    bridge.log = () => {};
    await bridge._readySocket(10).catch(() => {});
    socket.fire('bot-output', 'andy', 'Alejo28mil: hola');
    assert.equal(bridge.status().recent_bot_output.length, 1);
    assert.equal(bridge.status().recent_bot_output[0].message, 'Alejo28mil: hola');
});

test('run_command turns a socket timeout ack into a named error, not a hang or a host timeout', async () => {
    const { bridge, socket } = fakeBridge({ 'run-command': () => new Error('command timed out') });
    socket.connected = true;
    const res = await bridge.runCommand('andy', 'collectBlocks', { type: 'oak_log' });
    assert.match(res.error, /timed out/);
});

test('_fatalSpawnError fails fast on ECONNREFUSED and names the Node version on ERR_INTERNAL_ASSERTION', () => {
    const { bridge } = fakeBridge();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-test-'));
    const log_path = path.join(dir, 'main.log');
    bridge.child_info = { log_path };
    assert.equal(bridge._fatalSpawnError('127.0.0.1', 1024), null);
    writeFileSync(log_path, 'Error: connect ECONNREFUSED 127.0.0.1:1024\nAgent process exited too quickly and will not be restarted.\n');
    assert.match(bridge._fatalSpawnError('127.0.0.1', 1024), /could not reach Minecraft at 127\.0\.0\.1:1024/);
    writeFileSync(log_path, 'Error [ERR_INTERNAL_ASSERTION]: bug in Node.js\n');
    assert.match(bridge._fatalSpawnError('127.0.0.1', 1024), /built for Node 20/);
});
