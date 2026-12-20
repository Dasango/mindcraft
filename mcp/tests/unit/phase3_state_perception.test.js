// Phase 3: task state machine + T45 honest errors + T46 surface/LOS perception + inventory-first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    TaskStateMachine, VALID_TRANSITIONS, isValidTransition,
    classifyActionFailure, detectToolIntentMismatch, verifyClaimAgainstResults, claimsSuccess,
    checkInventoryFirst, shouldSkipGathering, normalizeItemName,
    selectVisibleSurfaceBlocks, countExposedAirFaces, isUnderwaterBlock, isBuriedBlock,
} from '../../dist/index.js';

function fakeClock(start = 1_000_000) {
    let t = start;
    const now = () => t;
    now.advance = (ms) => { t += ms; };
    return now;
}

const OK = { ok: true, error: null, reason: null, retryable: false };
const failRes = (error, reason = 'error', retryable = true) => ({ ok: false, error, reason, retryable });
const step = (name, params = {}) => ({ action: { name, params } });

/* ---------------- Task state machine ---------------- */

test('phase3 fsm: happy path IDLE -> PLANNING -> EXECUTING -> VERIFYING -> DONE', () => {
    const now = fakeClock();
    const m = new TaskStateMachine({ bot: 'Mateo', now });
    assert.equal(m.state, 'IDLE');
    assert.equal(m.currentTask, null);
    let r = m.startPlanning('trae madera', { requestedBy: 'Alejo28mil' });
    assert.equal(r.ok, true);
    assert.equal(m.state, 'PLANNING');
    assert.equal(m.currentTask.goal, 'trae madera');
    assert.equal(m.currentTask.bot, 'Mateo');
    r = m.setPlan({ goal: 'trae madera', steps: [step('collectBlocks', { type: 'oak_log' }), step('goTo', { player: 'Alejo28mil' })], continue: false });
    assert.equal(r.ok, true);
    assert.equal(m.state, 'EXECUTING');
    assert.equal(m.beginStep().ok, true);
    r = m.recordStepResult(OK);
    assert.equal(r.ok, true);
    assert.equal(m.state, 'EXECUTING');
    assert.equal(m.stepIndex, 1);
    assert.equal(m.beginStep().ok, true);
    m.recordStepResult(OK);
    assert.equal(m.state, 'VERIFYING');
    r = m.complete('madera entregada');
    assert.equal(r.ok, true);
    assert.equal(m.state, 'DONE');
    assert.equal(m.lastFinishedTask.state, 'DONE');
    assert.match(m.getPromptSummary(), /DONE/);
});

test('phase3 fsm: illegal transitions are rejected cleanly without corrupting state', () => {
    const m = new TaskStateMachine();
    assert.equal(isValidTransition('IDLE', 'DONE'), false);
    assert.equal(isValidTransition('EXECUTING', 'DONE'), false);
    assert.equal(isValidTransition('VERIFYING', 'DONE'), true);
    assert.deepEqual([...VALID_TRANSITIONS.DONE], []);
    let r = m.complete();
    assert.equal(r.ok, false);
    assert.equal(m.state, 'IDLE');
    r = m.beginStep();
    assert.equal(r.ok, false);
    r = m.enterVerifying();
    assert.equal(r.ok, false);
    assert.equal(m.state, 'IDLE');
    m.startPlanning('x');
    // DONE only from VERIFYING
    r = m.complete();
    assert.equal(r.ok, false);
    assert.match(r.error, /VERIFYING/);
    assert.equal(m.state, 'PLANNING');
    // cannot start another task while active
    r = m.startPlanning('y');
    assert.equal(r.ok, false);
    assert.equal(m.currentTask.goal, 'x');
    m.setPlan({ goal: 'x', steps: [step('goTo')], continue: false });
    m.enterVerifying();
    m.complete();
    assert.equal(m.state, 'DONE');
    // terminal: nothing revives it except a new task
    for (const fn of [() => m.complete(), () => m.fail('timeout'), () => m.cancel(), () => m.beginStep(), () => m.recordStepResult(OK), () => m.interrupt('hurt')]) {
        const rr = fn();
        assert.equal(rr.ok, false);
        assert.equal(m.state, 'DONE');
    }
    // a new order opens a new task
    assert.equal(m.startPlanning('nuevo pedido').ok, true);
    assert.equal(m.state, 'PLANNING');
});

test('phase3 fsm: step retry cap -> FAILED with honest reason', () => {
    const m = new TaskStateMachine({ maxStepRetries: 2 });
    m.startPlanning('pica el bloque de diamante');
    m.setPlan({ goal: 'pica', steps: [step('breakBlockAt')], continue: false });
    m.beginStep();
    let r = m.recordStepResult(failRes('no llegó', 'unreachable'));
    assert.equal(r.failure.exhausted, false);
    assert.equal(m.state, 'EXECUTING');
    m.beginStep();
    r = m.recordStepResult(failRes('no llegó', 'unreachable'));
    assert.equal(r.failure.exhausted, false);
    assert.equal(m.currentStepRetries, 2);
    m.beginStep();
    r = m.recordStepResult(failRes('no llegó', 'unreachable'));
    assert.equal(r.failure.exhausted, true);
    assert.equal(m.state, 'FAILED');
    assert.deepEqual(m.lastFinishedTask.failure, { reason: 'unreachable', error: 'no llegó' });
    assert.match(m.getPromptSummary(), /FAILED.*unreachable/);
});

test('phase3 fsm: duplicate givePlayer prevented in VERIFYING', () => {
    const m = new TaskStateMachine();
    m.startPlanning('dame un diamante');
    m.setPlan({ goal: 'dame', steps: [step('goTo', { player: 'Alejo28mil' }), step('givePlayer', { player: 'Alejo28mil', item: 'diamond' })], continue: false });
    m.beginStep(); m.recordStepResult(OK);
    assert.equal(m.checkActionAllowed({ name: 'givePlayer', params: { player: 'Alejo28mil', item: 'diamond' } }).allowed, true);
    m.beginStep(); m.recordStepResult(OK);
    assert.equal(m.state, 'VERIFYING');
    const chk = m.checkActionAllowed({ name: 'givePlayer', params: { item: 'diamond', player: 'Alejo28mil' } });
    assert.equal(chk.allowed, false);
    assert.equal(chk.duplicate, true);
    assert.match(chk.reason, /already executed/);
    assert.equal(m.recordActionExecution('givePlayer').duplicate, true);
    // non-terminal actions are not blocked
    assert.equal(m.checkActionAllowed('lookAt').allowed, true);
    m.complete();
    // still a duplicate after DONE
    assert.equal(m.checkActionAllowed('givePlayer').duplicate, true);
});

test('phase3 fsm: interrupt + 2-minute TTL expiry with fake clock; resume and abandon', () => {
    const now = fakeClock();
    const m = new TaskStateMachine({ now });
    assert.equal(m.interruptedTtlMs, 120_000);
    m.startPlanning('construye casa');
    m.setPlan({ goal: 'casa', steps: [step('collectBlocks'), step('placeHere'), step('placeHere')], continue: false });
    m.beginStep(); m.recordStepResult(OK);
    let r = m.interrupt('hurt by zombie');
    assert.equal(r.ok, true);
    assert.equal(m.state, 'IDLE');
    assert.equal(m.currentTask, null);
    let snap = m.getInterrupted();
    assert.equal(snap.state, 'EXECUTING');
    assert.equal(snap.stepIndex, 1);
    assert.match(m.getPromptSummary(), /interrupted: "construye casa"/);
    now.advance(60_000);
    r = m.resume();
    assert.equal(r.ok, true);
    assert.equal(m.state, 'EXECUTING');
    assert.equal(m.stepIndex, 1);
    assert.equal(m.currentTask.goal, 'construye casa');
    assert.equal(m.getInterrupted(), null);

    // expire after 2 minutes
    m.interrupt('hurt again');
    now.advance(120_001);
    assert.equal(m.getInterrupted(), null);
    r = m.resume();
    assert.equal(r.ok, false);
    assert.equal(m.state, 'IDLE');

    // abandon
    m.startPlanning('otra');
    m.interrupt('combat');
    assert.ok(m.getInterrupted());
    assert.equal(m.abandon().ok, true);
    assert.equal(m.getInterrupted(), null);
});

test('phase3 fsm: cancel() and reset()', () => {
    const m = new TaskStateMachine();
    assert.equal(m.cancel().ok, false);
    m.startPlanning('baila');
    const r = m.cancel('player said stop');
    assert.equal(r.ok, true);
    assert.equal(m.state, 'CANCELLED');
    assert.match(m.getPromptSummary(), /CANCELLED.*player said stop/);
    m.reset();
    assert.equal(m.state, 'IDLE');
    assert.equal(m.currentTask, null);
    m.startPlanning('a');
    m.interrupt('hurt');
    m.reset();
    assert.equal(m.getInterrupted(), null);
    assert.equal(m.state, 'IDLE');
});

/* ---------------- T45 honest errors ---------------- */

test('phase3 t45: classifyActionFailure across categories', () => {
    const cases = [
        [failRes('Need a pickaxe to mine this block', 'missing_tool'), 'wrong_tool'],
        [failRes('diamond not in the inventory', 'missing_item'), 'missing_item'],
        [failRes('Could not reach the target', 'unreachable'), 'unreachable_target'],
        [failRes('path is blocked by obsidian'), 'blocked_path'],
        [failRes('no surface blocks visible: candidates are buried'), 'no_surface_blocks'],
        [failRes('action timed out', 'timeout'), 'timeout'],
        [failRes('bot disconnected from server'), 'disconnected'],
        [failRes('invalid params for goTo', 'invalid_params'), 'invalid_args'],
        [failRes('something odd happened', 'no_effect'), 'unknown'],
    ];
    for (const [res, cat] of cases) {
        const rep = classifyActionFailure('collectBlocks', res);
        assert.equal(rep.category, cat, res.error);
        assert.equal(rep.forbidClaimingSuccess, true);
        assert.ok(rep.factualSummary.includes('failed'));
        assert.ok(rep.suggestedFix.length > 0);
    }
    assert.equal(classifyActionFailure('x', failRes('diamond not in the inventory', 'missing_item')).retryable, false);
});

test('phase3 t45: detectToolIntentMismatch catches useOn for mining diamond_block', () => {
    let r = detectToolIntentMismatch('pica el bloque de diamante', { name: 'useOn', params: { target: 'diamond_block' } });
    assert.equal(r.mismatch, true);
    assert.equal(r.intent, 'mine');
    assert.match(r.hint, /breakBlockAt|collectBlocks/);
    r = detectToolIntentMismatch('break the diamond block', 'activateBlock');
    assert.equal(r.mismatch, true);
    assert.equal(detectToolIntentMismatch('mine diamond_block', 'collectBlocks').mismatch, false);
    r = detectToolIntentMismatch('coloca el bloque de diamante', 'collectBlocks');
    assert.equal(r.mismatch, true);
    assert.equal(r.intent, 'place');
    assert.equal(detectToolIntentMismatch('craftea una mesa', 'collectBlocks').mismatch, true);
    assert.equal(detectToolIntentMismatch('dame un diamante', 'givePlayer').mismatch, false);
    // classification includes the mismatch hint when the goal is given
    const rep = classifyActionFailure('useOn', failRes('nothing happened', 'no_effect'), { goal: 'rompe el bloque de diamante' });
    assert.match(rep.suggestedFix, /never breaks blocks/);
});

test('phase3 t45: verifyClaimAgainstResults catches phantom success after a failed action', () => {
    let c = verifyClaimAgainstResults('¡Bloque picado, Alejo!', [failRes('useOn did not break anything', 'no_effect')]);
    assert.equal(c.phantomSuccess, true);
    assert.equal(c.claimsSuccess, true);
    assert.match(c.reason, /latest action failed/);
    c = verifyClaimAgainstResults('Done! Here you go.', [OK, failRes('timed out', 'timeout')]);
    assert.equal(c.phantomSuccess, true);
    // success after success is fine
    assert.equal(verifyClaimAgainstResults('¡Listo!', [OK]).phantomSuccess, false);
    // honest failure reply is fine
    assert.equal(verifyClaimAgainstResults('No pude picarlo: no tengo pico.', [failRes('x')]).phantomSuccess, false);
    assert.equal(claimsSuccess('todavía no está listo, no lo he terminado'), false);
    assert.equal(claimsSuccess('Voy hacia el bloque'), false);
});

/* ---------------- Inventory first ---------------- */

test('phase3 inventory: exact match, prefix stripping, partial count, families, skip gathering', () => {
    let c = checkInventoryFirst({ sand: 5, dirt: 2 }, 'sand', 3);
    assert.equal(c.satisfied, true);
    assert.equal(c.have, 5);
    assert.equal(c.missing, 0);

    c = checkInventoryFirst([{ name: 'minecraft:Sand', count: 2 }, { name: 'dirt', count: 9 }], ' MINECRAFT:sand ', 1);
    assert.equal(c.satisfied, true);
    assert.equal(c.have, 2);
    assert.equal(normalizeItemName('minecraft:Oak_Log'), 'oak_log');

    c = checkInventoryFirst({ cobblestone: 2 }, 'cobblestone', 10);
    assert.equal(c.satisfied, false);
    assert.equal(c.have, 2);
    assert.equal(c.missing, 8);

    c = checkInventoryFirst([{ name: 'oak_log', count: 2 }, { name: 'birch_log', count: 3 }, { name: 'oak_planks', count: 4 }], 'log', 5);
    assert.equal(c.have, 5);
    assert.equal(c.satisfied, true);
    assert.deepEqual(c.matched.map(x => x.name).sort(), ['birch_log', 'oak_log']);
    assert.equal(checkInventoryFirst({ oak_log: 1, spruce_log: 1 }, 'wood', 2).satisfied, true);
    assert.equal(checkInventoryFirst({ oak_planks: 4, birch_planks: 1 }, 'planks', 5).satisfied, true);
    assert.equal(checkInventoryFirst({ coal: 3, coal_ore: 5 }, 'coal', 3).have, 3);
    assert.equal(checkInventoryFirst({ oak_log: 2 }, 'log', 1, { families: false }).satisfied, false);

    let s = shouldSkipGathering({ sand: 4 }, 'sand', 2);
    assert.equal(s.skip, true);
    assert.match(s.reason, /already have 4 sand/);
    s = shouldSkipGathering({ sand: 1 }, 'sand', 2);
    assert.equal(s.skip, false);
    assert.equal(s.check.missing, 1);
    assert.equal(checkInventoryFirst(null, 'sand').satisfied, false);
});

/* ---------------- Surface / LOS perception ---------------- */

const key = (p) => Math.floor(p.x) + ',' + Math.floor(p.y) + ',' + Math.floor(p.z);

/** Fake world: everything not listed is solid stone. */
function makeProbe({ air = [], fluid = [], los = null } = {}) {
    const A = new Set(air.map(key));
    const F = new Set(fluid.map(key));
    const probe = {
        isAir: (p) => A.has(key(p)),
        isFluid: (p) => F.has(key(p)),
    };
    if (los) probe.hasLineOfSight = (from, to) => los(to);
    return probe;
}

const P = (x, y, z) => ({ x, y, z });

test('phase3 perception: buried sand is rejected', () => {
    // sand at (5, 60, 5) surrounded by stone; surface sand at (2, 63, 2) with air above
    const probe = makeProbe({ air: [P(2, 64, 2)] });
    assert.equal(isBuriedBlock(P(5, 60, 5), probe), true);
    assert.equal(countExposedAirFaces(P(5, 60, 5), probe), 0);
    assert.equal(countExposedAirFaces(P(2, 63, 2), probe), 1);
    const r = selectVisibleSurfaceBlocks([{ pos: P(5, 60, 5), name: 'sand' }, { pos: P(2, 63, 2), name: 'sand' }], P(0, 64, 0), probe);
    assert.deepEqual(r.selected.map(b => key(b.pos)), ['2,63,2']);
    assert.equal(r.rejectedCounts.buried, 1);
    assert.equal(r.selected[0].topExposedToAir, true);
    assert.equal(r.diagnostic, null);
});

test('phase3 perception: underwater dirt rejected by default, allowed with allowUnderwater', () => {
    // river: dirt at (3, 60, 3); water above and water to the sides, solid below
    const probe = makeProbe({ fluid: [P(3, 61, 3), P(4, 60, 3), P(2, 60, 3)] });
    assert.equal(isUnderwaterBlock(P(3, 60, 3), probe), true);
    assert.equal(isBuriedBlock(P(3, 60, 3), probe), false);
    let r = selectVisibleSurfaceBlocks([{ pos: P(3, 60, 3), name: 'dirt' }], P(3, 64, 3), probe);
    assert.equal(r.selected.length, 0);
    assert.equal(r.rejectedCounts.underwater, 1);
    assert.equal(r.diagnostic, 'no_surface_blocks_visible');
    r = selectVisibleSurfaceBlocks([{ pos: P(3, 60, 3), name: 'dirt' }], P(3, 64, 3), probe, { allowUnderwater: true });
    assert.equal(r.selected.length, 1);
    assert.equal(r.selected[0].underwater, true);
});

test('phase3 perception: surface blocks ranked by LOS + distance + elevation', () => {
    const cands = [
        { pos: P(10, 63, 0), name: 'sand' },  // far, LOS
        { pos: P(3, 63, 0), name: 'sand' },   // near, no LOS
        { pos: P(5, 63, 0), name: 'sand' },   // mid, LOS
        { pos: P(5, 62, 2), name: 'sand' },   // side-exposed only (air on +x), LOS
    ];
    const probe = makeProbe({
        air: [P(10, 64, 0), P(3, 64, 0), P(5, 64, 0), P(6, 62, 2)],
        los: (to) => Math.floor(to.x) !== 3,
    });
    const r = selectVisibleSurfaceBlocks(cands, P(0.5, 64, 0.5), probe);
    assert.deepEqual(r.selected.map(b => key(b.pos)), ['5,63,0', '10,63,0', '5,62,2', '3,63,0']);
    assert.equal(r.selected[0].lineOfSight, true);
    assert.equal(r.selected[3].lineOfSight, false);
    // requireLineOfSight filters the hidden one
    const r2 = selectVisibleSurfaceBlocks(cands, P(0.5, 64, 0.5), probe, { requireLineOfSight: true });
    assert.equal(r2.selected.length, 3);
    assert.equal(r2.rejectedCounts.noLos, 1);
    // without LOS info: top-exposed first, then nearer
    const r3 = selectVisibleSurfaceBlocks(cands, P(0.5, 64, 0.5), makeProbe({ air: [P(10, 64, 0), P(3, 64, 0), P(5, 64, 0), P(6, 62, 2)] }));
    assert.deepEqual(r3.selected.map(b => key(b.pos)), ['3,63,0', '5,63,0', '10,63,0', '5,62,2']);
    // distance / vertical limits
    const r4 = selectVisibleSurfaceBlocks(cands, P(0.5, 64, 0.5), probe, { maxDistance: 6 });
    assert.equal(r4.rejectedCounts.outOfRange, 1);
    const r5 = selectVisibleSurfaceBlocks([{ pos: P(1, 40, 0), name: 'sand' }], P(0.5, 64, 0.5), makeProbe({ air: [P(1, 41, 0)] }));
    assert.equal(r5.rejectedCounts.outOfRange, 1);
});

test('phase3 perception: no_surface_blocks_visible when only buried/underwater blocks exist', () => {
    const probe = makeProbe({ fluid: [P(8, 60, 8)] });
    const r = selectVisibleSurfaceBlocks([{ pos: P(4, 55, 4), name: 'sand' }, { pos: P(8, 59, 8), name: 'dirt' }], P(0, 64, 0), probe);
    assert.equal(r.selected.length, 0);
    assert.equal(r.rejectedCounts.buried, 1);
    assert.equal(r.rejectedCounts.underwater, 1);
    assert.equal(r.diagnostic, 'no_surface_blocks_visible');
    // no candidates at all -> no diagnostic
    assert.equal(selectVisibleSurfaceBlocks([], P(0, 64, 0), probe).diagnostic, null);
});
