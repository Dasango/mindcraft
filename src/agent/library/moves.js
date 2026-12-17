// (mcp, Step 7: T08a dance, T08b wander) Visible body language for the bot.
// Lives in src/ because only the bot process owns the mineflayer body: sneak, jump, strafe, swing and look are
// control states no existing command exposed, so nothing in mcp/ can produce them.
// Every loop checks bot.interrupt_code, so !stop / a new order ends the move at once.
// Neither dance nor wander ever breaks or places a block: they only press movement keys, and wander's
// pathfinder runs with digging, towering, scaffolding and parkour off.
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import { log } from './skills.js';

export const DANCE_STYLES = ['mix', 'shift', 'jump', 'spin'];

function wait(bot, ms) {
    const until = Date.now() + ms;
    return new Promise(resolve => {
        const tick = () => (bot.interrupt_code || Date.now() >= until) ? resolve() : setTimeout(tick, Math.min(40, until - Date.now()));
        tick();
    });
}

function look(bot, yaw, pitch) {
    try { const p = bot.look(yaw, pitch, true); p?.catch?.(() => {}); } catch { /* ignore */ }
}

function swing(bot, hand = 'right') {
    try { bot.swingArm(hand, true); } catch { /* ignore */ }
}

/** Nearest real player (not this bot) within range, or null. */
function nearestPlayer(bot, range = 12) {
    let best = null, bestD = range;
    for (const e of Object.values(bot.entities ?? {})) {
        if (e?.type !== 'player' || e === bot.entity || !e.position) continue;
        const d = e.position.distanceTo(bot.entity.position);
        if (d < bestD) { best = e; bestD = d; }
    }
    return best;
}

function yawTo(bot, pos) {
    const dx = pos.x - bot.entity.position.x, dz = pos.z - bot.entity.position.z;
    return Math.atan2(-dx, -dz);
}

const solid = (b) => !!b && b.boundingBox === 'block';
const liquid = (b) => !!b && /water|lava/.test(b.name ?? '');

/** What is one step ahead in direction yaw: 'ok' | 'jump' (1-block step up) | 'blocked' | 'unsafe' (drop, water, lava). */
export function stepAhead(bot, yaw, dist = 0.9) {
    if (typeof bot.blockAt !== 'function') return 'ok';
    const p = bot.entity.position;
    const x = p.x - Math.sin(yaw) * dist, z = p.z - Math.cos(yaw) * dist, y = Math.floor(p.y);
    const at = (dy) => { try { return bot.blockAt(new Vec3(Math.floor(x), y + dy, Math.floor(z))); } catch { return null; } };
    const feet = at(0), head = at(1), above = at(2), floor = at(-1), below = at(-2);
    if (liquid(feet) || liquid(floor) || liquid(head)) return 'unsafe';
    if (solid(feet)) return (!solid(head) && !solid(above)) ? 'jump' : 'blocked';
    if (solid(head)) return 'blocked';
    if (!solid(floor) && !solid(below)) return 'unsafe';   // a drop of 2+ blocks
    return 'ok';
}

function release(bot) { try { bot.clearControlStates(); } catch { /* ignore */ } }

/** Hop in a direction if the landing is safe, otherwise hop on the spot. */
async function hop(bot, yaw, key) {
    const safe = stepAhead(bot, yaw, 1.2) === 'ok';
    bot.setControlState('jump', true);
    if (safe) bot.setControlState(key, true);
    await wait(bot, 260);
    bot.setControlState('jump', false);
    if (safe) bot.setControlState(key, false);
    await wait(bot, 160);
}

// direction of a movement key, relative to where the bot faces
const KEY_YAW = { forward: 0, back: Math.PI, left: Math.PI / 2, right: -Math.PI / 2 };

const MOVES = {
    // what players do to dance: spam sneak while clicking at the air and bobbing the head
    async shift(bot, face) {
        for (let i = 0; i < 14 && !bot.interrupt_code; i++) {
            bot.setControlState('sneak', i % 2 === 0);
            if (i % 2 === 0) swing(bot, i % 4 ? 'left' : 'right');
            look(bot, face + (i % 4 < 2 ? 0.2 : -0.2), i % 2 === 0 ? 0.5 : -0.15);
            await wait(bot, 120);
        }
        bot.setControlState('sneak', false);
    },
    // jumping around: hops in random directions (only where it is safe to land), swinging, sneaking mid-air
    async jump(bot, face) {
        const keys = Object.keys(KEY_YAW);
        for (let i = 0; i < 4 && !bot.interrupt_code; i++) {
            const key = keys[Math.floor(Math.random() * keys.length)];
            look(bot, face + (Math.random() - 0.5) * 0.6, -0.2);
            swing(bot, i % 2 ? 'left' : 'right');
            await hop(bot, face + KEY_YAW[key], key);
            if (i % 2) { bot.setControlState('sneak', true); await wait(bot, 120); bot.setControlState('sneak', false); }
        }
    },
    // a quick full turn swinging, then a crouch on the beat
    async spin(bot, face) {
        for (let i = 1; i <= 8 && !bot.interrupt_code; i++) {
            look(bot, face + i * Math.PI / 4, 0);
            swing(bot);
            await wait(bot, 100);
        }
        bot.setControlState('sneak', true);
        await wait(bot, 200);
        bot.setControlState('sneak', false);
    },
};

/** Dance on the spot like a player: sneak spam + clicks, hops around, spins, facing the nearest player. */
export async function dance(bot, seconds = 15, style = 'mix') {
    seconds = Math.min(Math.max(Number(seconds) || 15, 2), 120);
    style = String(style ?? 'mix').toLowerCase();
    if (style === 'sway' || style === 'hop') style = 'jump';
    if (!DANCE_STYLES.includes(style)) style = 'mix';
    try { bot.pathfinder?.stop(); bot.pathfinder?.setGoal(null); } catch { /* ignore */ }
    // dancing on the spot is not being stuck (the unstuck mode would fire "I'm stuck!" after 20 s); unpaused when the action ends
    try { bot.modes?.pause?.('unstuck'); } catch { /* ignore */ }
    const until = Date.now() + seconds * 1000;
    const order = ['shift', 'jump', 'shift', 'spin', 'shift', 'jump'];
    const done = [];
    try {
        while (Date.now() < until && !bot.interrupt_code) {
            const p = nearestPlayer(bot);
            const face = p ? yawTo(bot, p.position) : bot.entity.yaw;
            const move = style === 'mix' ? order[done.length % order.length] : style;
            await MOVES[move](bot, face);
            done.push(move);
        }
    } finally {
        release(bot);
    }
    log(bot, 'Danced (' + style + ') for ' + seconds + 's: ' + done.length + ' moves' + (bot.interrupt_code ? ' (interrupted)' : '') + '.');
    return done;
}

/** Walk freely (keys only, never digs) in a curve for a few seconds; turns away from walls, drops, water and lava. */
async function freeWalk(bot, ms, turn) {
    let yaw = bot.entity.yaw;
    const until = Date.now() + ms;
    bot.setControlState('forward', true);
    let blocked = 0;
    while (Date.now() < until && !bot.interrupt_code) {
        const s = stepAhead(bot, yaw);
        if (s === 'jump') { bot.setControlState('jump', true); }
        else bot.setControlState('jump', false);
        if (s === 'blocked' || s === 'unsafe') {
            bot.setControlState('forward', false);
            yaw += Math.PI / 2 + Math.random() * Math.PI;   // turn away and go on
            look(bot, yaw, 0);
            await wait(bot, 200);
            if (++blocked > 6) break;
            bot.setControlState('forward', true);
            continue;
        }
        if (Math.random() < 0.02) { bot.setControlState('jump', true); }          // a random little jump
        yaw += turn;
        look(bot, yaw, 0);
        await wait(bot, 150);
    }
    bot.setControlState('forward', false);
    bot.setControlState('jump', false);
}

/**
 * Pass time walking around like a player: strolls to nearby spots, walks in circles and curves, stops to look
 * around, now and then jumps or crouches. Stays within radius of where it started. Never breaks or places blocks.
 */
export async function wander(bot, seconds = 60, radius = 10) {
    seconds = Math.min(Math.max(Number(seconds) || 60, 5), 600);
    radius = Math.min(Math.max(Number(radius) || 10, 3), 32);
    const start = bot.entity.position.clone();
    const until = Date.now() + seconds * 1000;
    const done = { stroll: 0, circle: 0, pause: 0 };
    try {
        const mv = new pf.Movements(bot);
        mv.canDig = false; mv.allow1by1towers = false; mv.scafoldingBlocks = []; mv.allowParkour = false;
        bot.pathfinder.setMovements(mv);
    } catch { /* ignore: fake bot in tests */ }
    try {
        while (Date.now() < until && !bot.interrupt_code) {
            const far = bot.entity.position.distanceTo(start) > radius;
            const roll = Math.random();
            const kind = far || roll < 0.45 ? 'stroll' : roll < 0.75 ? 'circle' : 'pause';
            const left = until - Date.now();
            if (kind === 'stroll') {
                // to a random spot around the start (back toward it when too far), no long stop at the end
                const a = Math.random() * Math.PI * 2, d = far ? 2 : 3 + Math.random() * (radius - 3);
                const goal = new pf.goals.GoalNearXZ(start.x + Math.cos(a) * d, start.z + Math.sin(a) * d, 1);
                let timer = null;
                try {
                    await Promise.race([
                        bot.pathfinder.goto(goal),
                        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('slow')), Math.min(9000, left)); }),
                    ]);
                } catch { try { bot.pathfinder.stop(); } catch { /* ignore */ } }
                finally { clearTimeout(timer); }
            } else if (kind === 'circle') {
                const dir = Math.random() < 0.5 ? 1 : -1;
                const tight = Math.random() < 0.5;     // a small circle or a lazy curve
                await freeWalk(bot, Math.min(2500 + Math.random() * 3500, left), dir * (tight ? 0.35 : 0.12));
            } else {
                // stand and look around, sometimes at a player, maybe a crouch or a jump
                const p = Math.random() < 0.5 ? nearestPlayer(bot) : null;
                if (p) { try { await bot.lookAt(p.position.offset(0, p.height ?? 1.6, 0)); } catch { /* ignore */ } }
                else look(bot, bot.entity.yaw + (Math.random() - 0.5) * 2.5, (Math.random() - 0.5) * 0.6);
                await wait(bot, Math.min(500 + Math.random() * 1200, left));
            }
            done[kind]++;
            // now and then, between segments, a little jump or a crouch, like a bored player
            const extra = Math.random();
            if (!bot.interrupt_code && extra < 0.2) { bot.setControlState('jump', true); await wait(bot, 250); bot.setControlState('jump', false); }
            else if (!bot.interrupt_code && extra < 0.35) {
                for (let i = 0; i < 2 + Math.floor(Math.random() * 3); i++) { bot.setControlState('sneak', i % 2 === 0); await wait(bot, 180); }
                bot.setControlState('sneak', false);
            }
        }
    } finally {
        try { bot.pathfinder.stop(); } catch { /* ignore */ }
        release(bot);
    }
    log(bot, 'Wandered for ' + seconds + 's within ' + radius + ' blocks: ' + done.stroll + ' strolls, ' + done.circle + ' circles/curves, ' + done.pause + ' look-arounds' + (bot.interrupt_code ? ' (interrupted)' : '') + '.');
    return done;
}

/** Turn the head to a player without touching any action (attention while the brain thinks). */
export function glance(bot, player_name) {
    const e = bot.players?.[player_name]?.entity;
    if (!e?.position) return false;
    try { const p = bot.lookAt(e.position.offset(0, e.height ?? 1.6, 0)); p?.catch?.(() => {}); } catch { return false; }
    return true;
}
