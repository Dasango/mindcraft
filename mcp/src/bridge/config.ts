
export type EnvLike = Record<string, string | undefined>;

export const OFF_VALUES: readonly string[] = ['0', 'false', 'off', 'no'];
export const ON_VALUES: readonly string[] = ['1', 'true', 'on', 'yes'];

export interface McpRuntimeConfig {
    keepBotRunning: boolean;
    minecraftHost: string | null;
    minecraftPort: number | null;
    mindserverPort: number;
    dataDir: string | null;
    botStoreDir: string | null;
}

const norm = (v: string | undefined): string | null => {
    if (typeof v !== 'string') return null;
    const t = v.trim();
    return t === '' ? null : t;
};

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

export function loadMcpRuntimeConfig(env: EnvLike = process.env): McpRuntimeConfig {
    return {
        keepBotRunning: norm(env.MCP_KEEP_BOT_RUNNING) === '1',
        minecraftHost: norm(env.MINDCRAFT_HOST) ?? norm(env.MINECRAFT_HOST),
        minecraftPort: parsePort(env.MINDCRAFT_PORT) ?? parsePort(env.MINECRAFT_PORT),
        mindserverPort: parsePort(env.MINDSERVER_PORT) ?? parsePort(env.MINDCRAFT_MINDSERVER_PORT) ?? 8080,
        dataDir: norm(env.MINDCRAFT_DATA_DIR),
        botStoreDir: norm(env.MINDCRAFT_BOT_STORE_DIR),
    };
}
