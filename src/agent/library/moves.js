// (mcp, Step 7: T08) Visible body language for the bot: dance (incl. sneak "shifting") and natural wander.
// Lives in src/ because only the bot process owns the mineflayer body: sneak, jump, strafe and look are
// control states that no existing command exposes, so nothing in mcp/ can produce them.
// Every loop checks bot.interrupt_code, so !stop / a new order ends the move at once.
import pf from 'mineflayer-pathfinder';
import { log } from './skills.js';

export const DANCE_STYLES = ['mix', 'shift', 'jump', 'spin', 'sway'];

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

const MOVES = {
    // sneak toggled fast while bobbing the head: the "shifteo" / perreo
    async shift(bot, face) {
        for (let i = 0; i < 12 && !bot.interrupt_code; i++) {
            bot.setControlState('sneak', i % 2 === 0);
            look(bot, face + (i % 4 < 2 ? 0.25 : -0.25), i % 2 === 0 ? 0.6 : -0.2);
            await wait(bot, 140);
        }
        bot.setControlState('sneak', false);
    },
    // three jumps, turning a bit and swinging both arms
    async jump(bot, face) {
        for (let i = 0; i < 3 && !bot.interrupt_code; i++) {
            bot.setControlState('jump', true);
            look(bot, face + (i - 1) * 0.6, -0.4);
            swing(bot, i % 2 ? 'left' : 'right');
            await wait(bot, 280);
            bot.setControlState('jump', false);
            await wait(bot, 300);
        }
    },
    // a full turn on the spot, arms swinging, ending crouched for a beat
    async spin(bot, face) {
        for (let i = 1; i <= 8 && !bot.interrupt_code; i++) {
            look(bot, face + i * Math.PI / 4, 0);
            if (i % 2) swing(bot);
            await wait(bot, 110);
        }
        bot.setControlState('sneak', true);
        await wait(bot, 250);
        bot.setControlState('sneak', false);
    },
    // step left / right on the beat (less than a block each way), looking along
    async sway(bot, face) {
        for (let i = 0; i < 4 && !bot.interrupt_code; i++) {
            const dir = i % 2 ? 'right' : 'left';
            look(bot, face + (i % 2 ? -0.35 : 0.35), 0.1);
            bot.setControlState(dir, true);
            swing(bot, dir === 'left' ? 'left' : 'right');
            await wait(bot, 220);
            bot.setControlState(dir, false);
            await wait(bot, 120);
        }
    },
};

/** Dance in place for a while, facing the nearest player. Returns the moves done. */
export async function dance(bot, seconds = 15, style = 'mix') {
    seconds = Math.min(Math.max(Number(seconds) || 15, 2), 120);
    style = DANCE_STYLES.includes(String(style).toLowerCase()) ? String(style).toLowerCase() : 'mix';
    try { bot.pathfinder?.stop(); bot.pathfinder?.setGoal(null); } catch { /* ignore */ }
    // dancing on the spot is not being stuck (the unstuck mode would fire "I'm stuck!" after 20 s); unpaused when the action ends
    try { bot.modes?.pause?.('unstuck'); } catch { /* ignore */ }
    const until = Date.now() + seconds * 1000;
    const order = ['shift', 'jump', 'spin', 'shift', 'sway'];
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
        bot.clearControlStates();
    }
    log(bot, 'Danced (' + style + ') for ' + seconds + 's: ' + done.length + ' moves' + (bot.interrupt_code ? ' (interrupted)' : '') + '.');
    return done;
}

/** Walk to random spots around where it started, pausing to look around like a player would. */
export async function wander(bot, seconds = 60, radius = 10) {
    seconds = Math.min(Math.max(Number(seconds) || 60, 5), 600);
    radius = Math.min(Math.max(Number(radius) || 10, 3), 32);
    const start = bot.entity.position.clone();
    const until = Date.now() + seconds * 1000;
    let walks = 0;
    try {
        while (Date.now() < until && !bot.interrupt_code) {
            const a = Math.random() * Math.PI * 2, d = 3 + Math.random() * (radius - 3);
            const goal = new pf.goals.GoalNearXZ(start.x + Math.cos(a) * d, start.z + Math.sin(a) * d, 1);
            const left = until - Date.now();
            let timer = null;
            try {
                await Promise.race([
                    bot.pathfinder.goto(goal),
                    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('slow')), Math.min(12000, left)); }),
                ]);
                walks++;
            } catch { try { bot.pathfinder.stop(); } catch { /* ignore */ } }
            finally { clearTimeout(timer); }
            // pause and look around (sometimes at a nearby player) before the next stroll
            const pauses = 1 + Math.floor(Math.random() * 3);
            for (let i = 0; i < pauses && !bot.interrupt_code && Date.now() < until; i++) {
                const p = Math.random() < 0.5 ? nearestPlayer(bot) : null;
                if (p) { try { await bot.lookAt(p.position.offset(0, p.height ?? 1.6, 0)); } catch { /* ignore */ } }
                else look(bot, bot.entity.yaw + (Math.random() - 0.5) * 2.5, (Math.random() - 0.5) * 0.6);
                await wait(bot, 700 + Math.random() * 1300);
            }
        }
    } finally {
        try { bot.pathfinder.stop(); } catch { /* ignore */ }
        bot.clearControlStates();
    }
    log(bot, 'Wandered for ' + seconds + 's within ' + radius + ' blocks: ' + walks + ' walks' + (bot.interrupt_code ? ' (interrupted)' : '') + '.');
    return walks;
}

/** Turn the head to a player without touching any action (attention while the brain thinks). */
export function glance(bot, player_name) {
    const e = bot.players?.[player_name]?.entity;
    if (!e?.position) return false;
    try { const p = bot.lookAt(e.position.offset(0, e.height ?? 1.6, 0)); p?.catch?.(() => {}); } catch { return false; }
    return true;
}
