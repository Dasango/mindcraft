// Phase 1: typed contracts + Zod schemas compiled from mcp/src to mcp/dist.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    TASK_STATES, GAME_EVENT_TYPES, SEMANTIC_CATEGORIES, isTerminalTaskState,
    reflexDecisionSchema, plannerReplySchema, actionResultSchema, gameEventSchema,
    taskStateSchema, semanticFactSchema, memoryEntrySchema, memoryOperationSchema,
    parseReflexDecision, parsePlannerReply, parseActionResult, parseGameEvent,
    parseMemoryOperation, extractJsonObject, taskRecordSchema,
} from '../../dist/index.js';

test('phase1: exported constants match the planned states, events and categories', () => {
    assert.deepEqual([...TASK_STATES], ['IDLE', 'PLANNING', 'EXECUTING', 'VERIFYING', 'DONE', 'FAILED', 'CANCELLED']);
    assert.deepEqual([...GAME_EVENT_TYPES], ['chat', 'game_hurt', 'game_died', 'game_respawn', 'bot_pickup', 'bot_disconnected']);
    assert.deepEqual([...SEMANTIC_CATEGORIES], ['player', 'place', 'completed_deed', 'rule', 'goal']);
    assert.equal(isTerminalTaskState('DONE'), true);
    assert.equal(isTerminalTaskState('EXECUTING'), false);
});

test('phase1: valid reflex decisions parse (object and raw LLM text with fences)', () => {
    const r = parseReflexDecision({ say: 'voy', action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, plan: false });
    assert.equal(r.ok, true);
    assert.equal(r.data.action.name, 'goTo');
    const raw = 'Sure!\n~~~json\n{"say": "claro", "action": null, "plan": true}\n~~~'.replace(/~~~/g, String.fromCharCode(96, 96, 96));
    const r2 = parseReflexDecision(raw);
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.data, { say: 'claro', action: null, plan: true });
    // defaults: missing optional fields
    const r3 = parseReflexDecision('{"say":"hola"}');
    assert.equal(r3.ok, true);
    assert.deepEqual(r3.data, { say: 'hola', action: null, plan: false });
    // action without params gets {}
    const r4 = parseReflexDecision({ say: '', action: { name: 'stop' }, plan: false });
    assert.equal(r4.ok, true);
    assert.deepEqual(r4.data.action.params, {});
    assert.equal(reflexDecisionSchema.safeParse({ say: 'x', action: null, plan: false }).success, true);
});

test('phase1: invalid reflex decisions are rejected with an error string', () => {
    for (const bad of [
        { say: 'x', action: { params: {} }, plan: false },          // action without name
        { say: 'x', action: { name: '' }, plan: false },            // empty name
        { say: 'x', action: 'goTo', plan: false },                  // action not object
        { say: 'x', action: null, plan: 'yes' },                    // plan not boolean
        { say: 5, action: null, plan: false },                      // say not string
        { say: 'x', action: { name: 'goTo', params: [1] }, plan: false }, // params array
    ]) {
        const r = parseReflexDecision(bad);
        assert.equal(r.ok, false, JSON.stringify(bad));
        assert.equal(r.data, null);
        assert.equal(typeof r.error, 'string');
        assert.ok(r.error.length > 0);
    }
});

test('phase1: malformed LLM JSON never throws and reports an error', () => {
    for (const raw of ['', 'no json here', '{"say": "unterminated', '{"say": oops}', null, undefined]) {
        const r = parseReflexDecision(raw);
        assert.equal(r.ok, false, String(raw));
        assert.equal(r.error, 'no valid JSON object in reply');
    }
    assert.equal(extractJsonObject('blah {"a": {"b": "}"}} tail').a.b, '}');
    for (const raw of [42, [1, 2], true]) { const r = parseReflexDecision(raw); assert.equal(r.ok, false); assert.equal(typeof r.error, 'string'); }
    const arr = parsePlannerReply('[1,2,3]');
    assert.equal(arr.ok, false);
});

test('phase1: planner replies and steps', () => {
    const ok = parsePlannerReply({
        goal: 'traer arena',
        steps: [
            { action: { name: 'collectBlocks', params: { block_type: 'sand', num: 1 } } },
            { action: { name: 'goTo', params: { target: { player: 'Alejo28mil' } } }, max_seconds: 60 },
            { action: { name: 'givePlayer', params: { item_name: 'sand', player_name: 'Alejo28mil' } }, say: 'aquí tienes' },
        ],
        continue: false,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.data.steps.length, 3);
    const dflt = parsePlannerReply('{"goal": "g", "steps": []}');
    assert.equal(dflt.ok, true);
    assert.equal(dflt.data.continue, false);

    const seven = Array.from({ length: 7 }, () => ({ action: { name: 'look' } }));
    assert.equal(parsePlannerReply({ goal: 'g', steps: seven, continue: false }).ok, false);
    assert.equal(parsePlannerReply({ goal: 'g', steps: [{ say: 'no action' }], continue: false }).ok, false);
    assert.equal(parsePlannerReply({ goal: 'g', steps: [{ action: { name: 'look' }, max_seconds: -1 }] }).ok, false);
    assert.equal(parsePlannerReply({ steps: [], continue: false }).ok, false); // no goal
    assert.equal(plannerReplySchema.safeParse({ goal: 'g', steps: 'x' }).success, false);
});

test('phase1: action results enforce honest success/failure shape (T45)', () => {
    const ok = parseActionResult({ ok: true });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.data, { ok: true, error: null, reason: null, retryable: false });
    const fail = parseActionResult({ ok: false, error: 'no diamond ore visible', reason: 'not_found', retryable: false });
    assert.equal(fail.ok, true);
    assert.equal(fail.data.reason, 'not_found');
    assert.equal(parseActionResult({ ok: false, error: '', reason: 'not_found', retryable: false }).ok, false);
    assert.equal(parseActionResult({ ok: false, reason: 'not_found', retryable: false }).ok, false);
    assert.equal(parseActionResult({ ok: false, error: 'x', reason: 'made_up', retryable: false }).ok, false);
    assert.equal(parseActionResult({ ok: false, error: 'x', reason: 'timeout' }).ok, false); // retryable required
    assert.equal(parseActionResult({ ok: true, error: 'still broken' }).ok, false);
    assert.equal(actionResultSchema.safeParse({ ok: 'yes' }).success, false);
});

test('phase1: game events', () => {
    for (const type of GAME_EVENT_TYPES) {
        assert.equal(parseGameEvent({ type, agent: 'Mateo', t: 1 }).ok, true, type);
    }
    const chat = parseGameEvent({ type: 'chat', agent: 'Mateo', t: 10, from: 'Alejo28mil', message: 'ven' });
    assert.equal(chat.ok, true);
    assert.equal(parseGameEvent({ type: 'game_exploded', agent: 'Mateo', t: 1 }).ok, false);
    assert.equal(parseGameEvent({ type: 'game_hurt', t: 1 }).ok, false);
    assert.equal(parseGameEvent({ type: 'game_hurt', agent: 'Mateo', t: -5 }).ok, false);
    assert.equal(gameEventSchema.safeParse({ type: 'bot_pickup', agent: 'Mateo', t: 1.5 }).success, false);
});

test('phase1: task states', () => {
    for (const s of TASK_STATES) assert.equal(taskStateSchema.safeParse(s).success, true, s);
    assert.equal(taskStateSchema.safeParse('done').success, false);
    assert.equal(taskStateSchema.safeParse('RUNNING').success, false);
});

test('phase1: task record validation', () => {
    const good = taskRecordSchema.safeParse({ id: 't1', bot: 'Mateo', goal: 'ven', state: 'EXECUTING', createdAt: 1, updatedAt: 2 });
    assert.equal(good.success, true);
    assert.equal(good.data.stepIndex, 0);
    assert.equal(taskRecordSchema.safeParse({ id: 't1', bot: 'Mateo', goal: 'ven', state: 'NOPE', createdAt: 1, updatedAt: 2 }).success, false);
    assert.equal(taskRecordSchema.safeParse({ id: 't1', bot: 'Mateo', goal: 'ven', state: 'FAILED', createdAt: 1, updatedAt: 2, failure: { reason: 'unreachable', error: 'blocked by water' } }).success, true);
});

test('phase1: memory entries and semantic facts', () => {
    const fact = { layer: 'semantic', id: 'f1', category: 'completed_deed', key: 'gave:sand:Alejo28mil', text: 'gave 1 sand to Alejo28mil', createdAt: 1, updatedAt: 1 };
    const f = semanticFactSchema.safeParse(fact);
    assert.equal(f.success, true);
    assert.equal(f.data.importance, 'minor');
    assert.equal(semanticFactSchema.safeParse({ ...fact, category: 'players' }).success, false);
    assert.equal(semanticFactSchema.safeParse({ ...fact, text: '' }).success, false);
    assert.equal(memoryEntrySchema.safeParse({ layer: 'working', id: 'w1', kind: 'ephemeral_action', text: 'dance', createdAt: 1, expiresAt: null }).success, true);
    assert.equal(memoryEntrySchema.safeParse({ layer: 'episodic', id: 'e1', kind: 'chat', text: 'hola', t: 1 }).success, true);
    assert.equal(memoryEntrySchema.safeParse({ layer: 'episodic', id: 'e1', kind: 'chat', text: 'hola' }).success, false);
    assert.equal(memoryEntrySchema.safeParse({ layer: 'other', id: 'x' }).success, false);
});

test('phase1: memory write / update / forget operations', () => {
    assert.equal(parseMemoryOperation({ op: 'write', category: 'place', key: 'home', text: 'casa de madera en (1, 64, 2)' }).ok, true);
    assert.equal(parseMemoryOperation('{"op":"forget","key":"dance"}').ok, true);
    assert.equal(parseMemoryOperation({ op: 'forget', category: 'goal' }).ok, true);
    assert.equal(parseMemoryOperation({ op: 'update', id: 'f1', text: 'nuevo' }).ok, true);
    assert.equal(parseMemoryOperation({ op: 'update', text: 'sin objetivo' }).ok, false);
    assert.equal(parseMemoryOperation({ op: 'forget' }).ok, false);
    assert.equal(parseMemoryOperation({ op: 'write', category: 'place', key: 'home' }).ok, false);
    assert.equal(parseMemoryOperation({ op: 'delete', key: 'x' }).ok, false);
    assert.equal(memoryOperationSchema.safeParse({ op: 'write', category: 'nope', key: 'k', text: 't' }).success, false);
});
