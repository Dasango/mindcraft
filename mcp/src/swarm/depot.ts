import type { BotRole, Vec3 } from './blackboard.js';

export interface DepotLocation {
    x: number;
    y: number;
    z: number;
    label: string;
}

export interface ItemDemand {
    bot: string;
    items: Record<string, number>;
    priority: number;
    requestedAt: number;
}

export interface LogisticsAssignment {
    action: 'deposit' | 'withdraw' | 'gather' | 'none';
    depot: DepotLocation | null;
    items: Record<string, number>;
    reason: string;
}

export class DepotCoordinator {
    private readonly now: () => number;
    private depot: DepotLocation | null = null;
    private stock: Record<string, number> = {};
    private readonly demands = new Map<string, ItemDemand>();

    constructor(now: () => number = () => Date.now()) {
        this.now = now;
    }

    setDepot(loc: { x: number; y: number; z: number; label?: string }): DepotLocation {
        this.depot = {
            x: Math.floor(loc.x),
            y: Math.floor(loc.y),
            z: Math.floor(loc.z),
            label: loc.label ?? 'shared_depot',
        };
        return this.depot;
    }

    getDepot(): DepotLocation | null {
        return this.depot;
    }

    reportStock(items: Record<string, number>): Record<string, number> {
        const next: Record<string, number> = {};
        for (const [k, v] of Object.entries(items ?? {})) {
            if (typeof v === 'number' && v > 0) next[k.toLowerCase()] = Math.floor(v);
        }
        this.stock = next;
        return { ...this.stock };
    }

    adjustStock(item: string, delta: number): number {
        const key = item.toLowerCase();
        const next = Math.max(0, (this.stock[key] ?? 0) + Math.floor(delta));
        if (next === 0) delete this.stock[key];
        else this.stock[key] = next;
        return next;
    }

    requestItems(bot: string, items: Record<string, number>, priority = 1): ItemDemand {
        const clean: Record<string, number> = {};
        for (const [k, v] of Object.entries(items ?? {})) {
            if (typeof v === 'number' && v > 0) clean[k.toLowerCase()] = Math.floor(v);
        }
        const demand: ItemDemand = {
            bot,
            items: clean,
            priority: Math.max(1, Math.floor(priority)),
            requestedAt: this.now(),
        };
        if (Object.keys(clean).length === 0) {
            this.demands.delete(bot);
        } else {
            this.demands.set(bot, demand);
        }
        return demand;
    }

    clearDemand(bot: string): boolean {
        return this.demands.delete(bot);
    }

    totalDeficits(): Record<string, number> {
        const needed: Record<string, number> = {};
        for (const d of this.demands.values()) {
            for (const [item, qty] of Object.entries(d.items)) {
                needed[item] = (needed[item] ?? 0) + qty;
            }
        }
        const deficits: Record<string, number> = {};
        for (const [item, qty] of Object.entries(needed)) {
            const have = this.stock[item] ?? 0;
            if (qty > have) deficits[item] = qty - have;
        }
        return deficits;
    }

    nextLogistics(
        bot: string,
        role: BotRole,
        carriedInventory: Record<string, number> = {},
    ): LogisticsAssignment {
        const carried: Record<string, number> = {};
        for (const [k, v] of Object.entries(carriedInventory)) {
            if (typeof v === 'number' && v > 0) carried[k.toLowerCase()] = Math.floor(v);
        }

        const myDemand = this.demands.get(bot);
        if (myDemand && this.depot) {
            const withdrawable: Record<string, number> = {};
            for (const [item, need] of Object.entries(myDemand.items)) {
                const have = carried[item] ?? 0;
                const stillNeed = Math.max(0, need - have);
                const avail = this.stock[item] ?? 0;
                if (stillNeed > 0 && avail > 0) {
                    withdrawable[item] = Math.min(stillNeed, avail);
                }
            }
            if (Object.keys(withdrawable).length > 0) {
                return { action: 'withdraw', depot: this.depot, items: withdrawable, reason: 'fulfill_bot_demand' };
            }
        }

        const deficits = this.totalDeficits();
        if (this.depot && (role === 'gatherer' || role === 'crafter')) {
            const depositable: Record<string, number> = {};
            for (const [item, deficit] of Object.entries(deficits)) {
                const carry = carried[item] ?? 0;
                if (carry > 0) depositable[item] = Math.min(carry, deficit);
            }
            if (Object.keys(depositable).length > 0) {
                return { action: 'deposit', depot: this.depot, items: depositable, reason: 'supply_depot_deficits' };
            }
        }

        if (Object.keys(deficits).length > 0 && (role === 'gatherer' || role === 'general')) {
            return { action: 'gather', depot: this.depot, items: deficits, reason: 'gather_missing_team_materials' };
        }

        return { action: 'none', depot: this.depot, items: {}, reason: 'no_logistics_needed' };
    }

    summary() {
        return {
            depot: this.depot,
            stock: { ...this.stock },
            demands: [...this.demands.values()],
            deficits: this.totalDeficits(),
        };
    }
}

export type DepotCoords = Vec3;
