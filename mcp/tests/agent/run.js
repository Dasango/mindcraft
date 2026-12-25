
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { connect, buildSite, removeSite, makeContext, sleep, waitFor, SITE_SIZE } from '../../../tests/agent/site.js';
import { startAgent } from '../../../tests/agent/harness.js';
import settings from '../../../settings.js';
import { tests } from './mcp.tests.js';
import { McpTestClient } from './client.js';

const argv = yargs(hideBin(process.argv))
    .option('filter', { type: 'string', describe: 'Only run tests whose name contains this text' })
    .option('at', { type: 'string', describe: 'Build the test platform above x,z instead of above where the bot joins' })
    .option('y', { type: 'number', describe: 'Height of the test platform, 200 by default' })
    .option('host', { type: 'string', describe: 'Overrides the host in settings.js' })
    .option('port', { type: 'number', describe: 'Overrides the port in settings.js' })
    .option('mindserver', { type: 'number', default: 8099, describe: 'Port for the test MindServer' })
    .option('logs', { type: 'boolean', default: false, describe: 'Print the MCP server output of failed tests in full' })
    .parse();

const MCP_TEST_TIMEOUT = 120000;
const HOME = [2, 0, 2];

const selected = tests.filter(test =>
    (!argv.filter || test.name.toLowerCase().includes(argv.filter.toLowerCase())));
const failures = [];
let passed = 0;

async function runTest(test, run) {
    const start = Date.now();
    let timer;
    try {
        await Promise.race([
            run(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${MCP_TEST_TIMEOUT / 1000}s`)), MCP_TEST_TIMEOUT); }),
        ]);
        console.log(`  pass  ${test.name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
        passed++;
        return null;
    } catch (err) {
        failures.push(test.name);
        console.log(`  FAIL  ${test.name}`);
        console.log(`        ${err.message.split('\n').join('\n        ')}`);
        return err;
    } finally {
        clearTimeout(timer);
    }
}

const host = argv.host ?? settings.host;
const port = argv.port ?? settings.port;
const lanAddress = `${host}:${port}`;

let bot;
let site;
let session;
let mcp;
let exit_code = 1;
try {
    bot = await connect(argv);
    site = await buildSite(bot, argv);
    const world = makeContext(bot, site);
    const where = `a platform from (${site.x}, ${site.y}, ${site.z}) to (${site.x + SITE_SIZE - 1}, ${site.y}, ${site.z + SITE_SIZE - 1})`;
    console.log(`Testing on ${where}.`);
    bot.chat(`Running MCP tests on ${where}.`);

    const harness_tests = selected.filter(t => !t.lifecycle);
    const lifecycle_tests = selected.filter(t => t.lifecycle);

    if (harness_tests.length > 0) {
        await world.reset();
        session = await startAgent({ name: 'mcp_tester', port: argv.mindserver, host: argv.host, mc_port: argv.port });
        const agent = session.agent;
        mcp = await new McpTestClient({ mindserverPort: argv.mindserver }).connect();
        console.log(`\nAgent ${agent.name}, driven through MCP. Its output is logged to ${session.log_path}`);

        let modes_on = [];
        const resetAgent = async (gamemode, modes) => {
            agent.command('!stop');
            await sleep(300);
            for (const mode of modes_on) agent.command(`!setMode("${mode}", false)`);
            agent.outputs.length = 0;
            agent.command('!clearChat');
            await agent.expectOutput(/chat history was cleared/, 15000);
            await world.command(`/clear ${agent.name}`);
            await world.command(`/gamemode creative ${agent.name}`);
            await world.teleport(...HOME, agent.name);
            await sleep(500);
            await world.command(`/gamemode ${gamemode} ${agent.name}`);
            await world.command(`/effect give ${agent.name} instant_health 1 10 true`);
            await world.command(`/effect give ${agent.name} saturation 1 10 true`);
            for (const mode of modes) agent.command(`!setMode("${mode}", true)`);
            modes_on = modes;
            const home = world.at(...HOME);
            await waitFor(() => {
                const state = agent.state;
                if (!state?.gameplay || !state.action.isIdle || state.gameplay.gamemode !== gamemode) return false;
                const p = state.gameplay.position;
                return Math.abs(p.x - home.x - 0.5) < 1.5 && Math.abs(p.z - home.z - 0.5) < 1.5 && Math.abs(p.y - home.y) < 1.5;
            }, 15000, 'the agent to be idle at its starting position');
            agent.outputs.length = 0;
        };

        console.log('\nMCP, driving the harness agent:');
        for (const test of harness_tests) {
            const log_start = session.readLog().length;
            const err = await runTest(test, async () => {
                await world.reset();
                await world.teleport(SITE_SIZE - 2, 0, SITE_SIZE - 2);
                await resetAgent(test.gamemode ?? 'creative', test.modes ?? []);
                await test.run({
                    ...world,
                    agent,
                    mcp,
                    lanAddress,
                    mindserverPort: argv.mindserver,
                    readLog: () => `${session.readLog().substring(log_start)}\n--- MCP server ---\n${mcp.getLogText()}`,
                });
            });
            if (err) {
                const log = session.readLog().substring(log_start).trim().split('\n');
                const shown = argv.logs ? log : log.slice(-15);
                console.log(`        agent process output${argv.logs ? '' : ' (last lines, --logs for all)'}:`);
                for (const line of shown) console.log(`          ${line.substring(0, 300)}`);
                const mcp_log = mcp.getLogText().trim().split('\n').filter(Boolean);
                if (mcp_log.length) {
                    console.log('        MCP server output:');
                    for (const line of (argv.logs ? mcp_log : mcp_log.slice(-15))) console.log(`          ${line.substring(0, 300)}`);
                }
            }
        }
    }

    if (lifecycle_tests.length > 0) {
        console.log('\nMCP, managing its own bot (start_bot/stop_bot):');
        let i = 0;
        for (const test of lifecycle_tests) {
            const port = argv.mindserver + 100 + (i++);
            const client = await new McpTestClient({ mindserverPort: port }).connect();
            const err = await runTest(test, async () => {
                await world.reset();
                await test.run({ ...world, mcp: client, lanAddress, mindserverPort: port, readLog: () => client.getLogText() });
            });
            if (err) {
                const log = client.getLogText().trim().split('\n').filter(Boolean);
                console.log('        MCP server output:');
                for (const line of (argv.logs ? log : log.slice(-15))) console.log(`          ${line.substring(0, 300)}`);
            }
            await client.call('stop_bot').catch(() => {});
            await client.close().catch(() => {});
        }
    }

    console.log(`\n${passed} of ${selected.length} passed.`);
    if (failures.length > 0) console.log(`Failed:\n${failures.map(name => `  ${name}`).join('\n')}`);
    exit_code = failures.length > 0 || selected.length === 0 ? 1 : 0;
} catch (err) {
    console.error(err.message);
}
if (mcp) await mcp.close().catch(() => {});
if (session) {
    try { bot?.chat(`/gamemode creative ${session.agent.name}`); } catch { }
    await session.stop().catch(() => {});
}
if (bot && site) await removeSite(bot, site).catch(() => {});
if (bot) bot.quit();
await sleep(500);
process.exit(exit_code);
