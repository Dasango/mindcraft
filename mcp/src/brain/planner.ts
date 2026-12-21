import type { ActionResult, BotAction, Plan, PlanStep } from '../types/index.js';
import type { TaskStateMachine } from '../state/task_machine.js';
import { parsePlannerReply } from '../schemas/brain.js';
import { shouldSkipGathering } from '../perception/inventory_first.js';
import type { InventoryInput } from '../perception/inventory_first.js';
import { checkDuplicateTerminalAction } from './guardrails.js';

export interface PlannerContext {
    goal?: string;
    inventory?: InventoryInput;
    machine?: TaskStateMachine | null;
    loadIntoMachine?: boolean;
}

export interface SkippedStep {
    index: number;
    action: BotAction;
    reason: string;
}

export interface PlannerResult {
    ok: boolean;
    parseError: string | null;
    plan: Plan | null;
    skipped: SkippedStep[];
    warnings: string[];
    loaded: boolean;
    loadError: string | null;
}

const GATHER_ACTIONS = new Set(['collectblocks', 'collectblock']);

export function gatheringTarget(action: BotAction | null | undefined): { type: string; num: number } | null {
    if (!action || !GATHER_ACTIONS.has(String(action.name ?? '').toLowerCase())) return null;
    const p = action.params ?? {};
    const raw = p['type'] ?? p['block_type'] ?? p['blockType'] ?? p['block'] ?? (p['target'] && typeof p['target'] === 'object' ? (p['target'] as Record<string, unknown>)['block_type'] : undefined);
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const n = Number(p['num'] ?? p['count'] ?? 1);
    return { type: raw, num: Number.isFinite(n) && n > 0 ? Math.round(n) : 1 };
}

export function inventoryFirstSkip(action: BotAction | null | undefined, inventory: InventoryInput): { skip: boolean; reason: string } {
    const t = gatheringTarget(action);
    if (!t) return { skip: false, reason: 'not a gathering action' };
    const d = shouldSkipGathering(inventory, t.type, t.num);
    return { skip: d.skip, reason: d.reason };
}

export class PlannerEngine {
    constructor(private readonly defaults: PlannerContext = {}) {}

    plan(raw: unknown, ctx: PlannerContext = {}): PlannerResult {
        const c = { ...this.defaults, ...ctx };
        const parsed = parsePlannerReply(raw);
        if (!parsed.ok) return { ok: false, parseError: parsed.error, plan: null, skipped: [], warnings: [], loaded: false, loadError: null };
        const src = parsed.data;
        const skipped: SkippedStep[] = [];
        const warnings: string[] = [];
        const steps: PlanStep[] = [];
        src.steps.forEach((step, index) => {
            const action = step.action;
            if (c.inventory !== undefined) {
                const s = inventoryFirstSkip(action, c.inventory);
                if (s.skip) { skipped.push({ index, action, reason: s.reason }); return; }
            }
            if (c.machine) {
                const dup = checkDuplicateTerminalAction(c.machine, action);
                if (!dup.allowed) { skipped.push({ index, action, reason: 'T44 duplicate: ' + (dup.reason ?? 'already done') }); return; }
            }
            steps.push(step);
        });
        const plan: Plan = { goal: src.goal, steps, continue: src.continue };
        let loaded = false;
        let loadError: string | null = null;
        if (c.machine && (c.loadIntoMachine ?? true)) {
            const r = c.machine.setPlan(plan);
            loaded = r.ok;
            if (!r.ok) loadError = r.error;
        }
        return { ok: true, parseError: null, plan, skipped, warnings, loaded, loadError };
    }
}

export type { ActionResult };
