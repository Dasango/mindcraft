import { type EnvLike } from '../bridge/config.js';

export type ServerModeName = 'agent-agnostic';

export interface ServerMode {
    brainEnabled: boolean;
    mode: ServerModeName;
    reason: string;
}

export function resolveServerMode(_env: EnvLike = process.env): ServerMode {
    return {
        brainEnabled: false,
        mode: 'agent-agnostic',
        reason: 'the external MCP host agent drives the bots',
    };
}

export function describeServerCapabilities(_mode: ServerMode): string {
    return 'agent-agnostic: all MCP tools available to the host agent';
}
