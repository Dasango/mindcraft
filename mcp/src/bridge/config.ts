/** Runtime configuration of the MCP server, parsed from environment variables. */

export type EnvLike = Record<string, string | undefined>;

/** Values that switch a boolean env flag off (case-insensitive, trimmed). */
export const OFF_VALUES: readonly string[] = ['0', 'false', 'off', 'no'];
/** Values that switch a boolean env flag on (case-insensitive, trimmed). */
export const ON_VALUES: readonly string[] = ['1', 'true', 'on', 'yes'];

export interface McpRuntimeConfig {
    /** false when MINDCRAFT_BRAIN is 0/false/off/no; true otherwise (default). */
    brainEnabled: boolean;
    /** Raw MINDCRAFT_BRAIN value, when set. */
    brainFlag: string | null;
    /** MCP_KEEP_BOT_RUNNING=1: the spawned bot survives the MCP server closing. */
    keepBotRunning: boolean;
    /** Minecraft LAN host hint (MINDCRAFT_HOST, then MINECRAFT_HOST), or null. */
    minecraftHost: string | null;
    /** Minecraft LAN port hint (MINDCRAFT_PORT, then MINECRAFT_PORT), or null when unset/invalid. */
    minecraftPort: number | null;
    /** MindServer socket.io port (MINDSERVER_PORT, then MINDCRAFT_MINDSERVER_PORT; default 8080). */
    mindserverPort: number;
    /** Directory for MCP data (MINDCRAFT_DATA_DIR), or null for the default mcp/data. */
    dataDir: string | null;
    /** Per-bot store directory override (MINDCRAFT_BOT_STORE_DIR), or null. */
    botStoreDir: string | null;
}

const norm = (v: string | undefined): string | null => {
    if (typeof v !== 'string') return null;
    const t = v.trim();
    return t === '' ? null : t;
};

/** True when the value is one of OFF_VALUES. Unset/empty is not "off". */
export function isOffValue(value: string | undefined): boolean {
    const v = norm(value);
    return v !== null && OFF_VALUES.includes(v.toLowerCase());
}

function parsePort(value: string | undefined): number | null {
    const v = norm(value);
    if (v === null || !/^\d+$/.test(v)) return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/** Default: brain allowed. Only 0/false/off/no (any case) disable it. */
export function parseBrainEnabled(value: string | undefined): boolean {
    return !isOffValue(value);
}

export function loadMcpRuntimeConfig(env: EnvLike = process.env): McpRuntimeConfig {
    const brainFlag = norm(env.MINDCRAFT_BRAIN);
    return {
        brainEnabled: parseBrainEnabled(env.MINDCRAFT_BRAIN),
        brainFlag,
        keepBotRunning: norm(env.MCP_KEEP_BOT_RUNNING) === '1',
        minecraftHost: norm(env.MINDCRAFT_HOST) ?? norm(env.MINECRAFT_HOST),
        minecraftPort: parsePort(env.MINDCRAFT_PORT) ?? parsePort(env.MINECRAFT_PORT),
        mindserverPort: parsePort(env.MINDSERVER_PORT) ?? parsePort(env.MINDCRAFT_MINDSERVER_PORT) ?? 8080,
        dataDir: norm(env.MINDCRAFT_DATA_DIR),
        botStoreDir: norm(env.MINDCRAFT_BOT_STORE_DIR),
    };
}
