/** Server mode selection (T47): built-in brain (autonomous) vs. external agent (agent-agnostic). */
import { loadMcpRuntimeConfig, type EnvLike } from '../bridge/config.js';

export type ServerModeName = 'autonomous' | 'agent-agnostic';

export interface ServerMode {
    brainEnabled: boolean;
    mode: ServerModeName;
    reason: string;
}

export function resolveServerMode(env: EnvLike = process.env): ServerMode {
    const cfg = loadMcpRuntimeConfig(env);
    if (!cfg.brainEnabled) {
        return {
            brainEnabled: false,
            mode: 'agent-agnostic',
            reason: `MINDCRAFT_BRAIN=${cfg.brainFlag ?? ''} disables the built-in brain; the MCP host agent drives the bots`,
        };
    }
    return {
        brainEnabled: true,
        mode: 'autonomous',
        reason: cfg.brainFlag === null
            ? 'MINDCRAFT_BRAIN unset: built-in brain allowed (on when an API key is reachable)'
            : `MINDCRAFT_BRAIN=${cfg.brainFlag}: built-in brain allowed (on when an API key is reachable)`,
    };
}

export function describeServerCapabilities(mode: ServerMode): string {
    if (mode.mode === 'agent-agnostic') {
        return 'agent-agnostic: built-in brain not instantiated (no reflex/planner, no brain lease, no autonomous chat); all MCP tools available to the host agent';
    }
    return 'autonomous: built-in brain available (reflex + planner when an API key is reachable); MCP tools available to the host agent';
}
