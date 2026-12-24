export * from './blackboard.js';
export * from './dag.js';
export * from './depot.js';

import { Blackboard } from './blackboard.js';
import { SwarmDagScheduler } from './dag.js';
import { DepotCoordinator } from './depot.js';

export class SwarmCoordinator {
    readonly blackboard: Blackboard;
    readonly dag: SwarmDagScheduler;
    readonly depot: DepotCoordinator;

    constructor(now: () => number = () => Date.now()) {
        this.blackboard = new Blackboard(now);
        this.dag = new SwarmDagScheduler(now);
        this.depot = new DepotCoordinator(now);
    }

    state(stallMs = 90000) {
        return {
            blackboard: this.blackboard.summary(),
            dag: this.dag.summary(stallMs),
            depot: this.depot.summary(),
        };
    }
}
