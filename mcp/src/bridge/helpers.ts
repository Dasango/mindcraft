import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export { parseScanBlocks, surfaceProfile } from '../live/index.js';

export const DEFAULT_USERNAME = 'andy';
export const REQUIRED_NODE_MAJOR = 20;
export const DEFAULT_COMMAND_TIMEOUT_MS = 55000;

export function resolveCommandTimeout(name: string, params: Record<string, unknown> = {}, explicitTimeout?: number): number {
    if (typeof explicitTimeout === 'number' && Number.isFinite(explicitTimeout) && explicitTimeout >= 0) {
        return explicitTimeout;
    }
    if (name === 'collectBlocks') {
        const num = typeof params?.num === 'number' && Number.isFinite(params.num) ? Math.max(1, params.num) : 1;
        return Math.min(600000, Math.max(120000, 60000 + num * 8000));
    }
    if (name === 'smeltItem') {
        const num = typeof params?.num === 'number' && Number.isFinite(params.num) ? Math.max(1, params.num) : 1;
        return Math.min(300000, Math.max(90000, 30000 + num * 12000));
    }
    if (name === 'stay' && Number(params?.seconds) === -1) {
        return 0;
    }
    if (name === 'goTo') {
        return 90000;
    }
    if (name === 'placeBlocks' || name === 'breakBlocks') {
        let count = 1;
        if (Array.isArray(params?.blocks)) {
            count = Math.max(1, params.blocks.length);
        } else if (typeof params?.blocks === 'string') {
            try {
                const parsed = JSON.parse(params.blocks);
                if (Array.isArray(parsed)) count = Math.max(1, parsed.length);
            } catch { }
        }
        return Math.min(600000, Math.max(60000, 30000 + count * 4000));
    }
    return DEFAULT_COMMAND_TIMEOUT_MS;
}

export function parseInventoryText(text: unknown): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const m of String(text ?? '').matchAll(/^- (\w+): (\d+)$/gm)) counts[m[1]!] = Number(m[2]);
    return counts;
}

function lev(a: string, b: string): number {
    const dp: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
        dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    return dp[a.length]![b.length]!;
}

export function nameFuzzyMatch(text: unknown, name: string): boolean {
    const words = String(text ?? '').toLowerCase().split(/[^a-z0-9_]+/i).filter(Boolean);
    const n = String(name).toLowerCase();
    return words.some(w => w === n || (w.length >= 4 && n.length >= 4 && lev(w, n) <= 1));
}

export function findBadParam(value: unknown, p = ''): string | null {
    if (value === null || value === undefined || (typeof value === 'number' && Number.isNaN(value))) return p || '(root)';
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const f = findBadParam(value[i], `${p}[${i}]`);
            if (f) return f;
        }
    } else if (typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
            const f = findBadParam(v, p ? `${p}.${k}` : k);
            if (f) return f;
        }
    }
    return null;
}

export function resolveBotNode(
    currentExecPath: string,
    nodeVersion: string,
    env: Record<string, string | undefined> = {},
    exists: (p: string) => boolean = existsSync,
): string {
    const major = Number.parseInt(String(nodeVersion).replace(/^v/, ''), 10);
    if (major === REQUIRED_NODE_MAJOR) return currentExecPath;
    const candidates = [
        env.MINDCRAFT_NODE_EXE,
        process.platform === 'win32' ? path.join(os.homedir(), '.local', 'node-v20.18.1-win-x64', 'node.exe') : undefined,
    ].filter((c): c is string => Boolean(c));
    for (const candidate of candidates) {
        try { if (exists(candidate)) return candidate; } catch {}
    }
    return currentExecPath;
}

const isValidPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535;

export function parseLanAddress(address: unknown): { host?: string; port?: number; error?: string } {
    if (typeof address !== 'string' || address.trim() === '')
        return { error: 'The LAN address is empty. Ask the user for the Minecraft LAN address.' };
    const text = address.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const colon = text.lastIndexOf(':');
    if (colon === -1)
        return { host: text, error: `The LAN address "${text}" has no port. Ask the user for the port shown with it (host:port).` };
    const host = text.slice(0, colon).trim();
    const port_text = text.slice(colon + 1).trim();
    if (!host)
        return { error: 'The LAN address has no host. Ask the user for the address shown on the "Open to LAN" screen.' };
    const port = Number(port_text);
    if (!isValidPort(port))
        return { host, error: `The LAN address "${address.trim()}" does not carry a usable port. Ask the user for the full host:port address from the "Open to LAN" screen.` };
    return { host, port };
}

export function validateUsername(name: unknown): name is string {
    return typeof name === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(name);
}

const needsInput = (missing: string[], question: string) => ({ ok: false as const, needs_input: { missing, question } });

export interface StartBotInput {
    auth?: string;
    host?: string;
    port?: number | string | null;
    lan_address?: string | null;
    username?: string;
    agent?: string;
    minecraft_version?: string;
}

export type ResolvedStartInput =
    | { ok: true; host: string; port: number; username: string; auth: 'offline' | 'microsoft'; minecraft_version: string }
    | { ok: false; error: string }
    | { ok: false; needs_input: { missing: string[]; question: string } };

export function resolveStartInput(input: StartBotInput = {}, env: Record<string, string | undefined> = {}): ResolvedStartInput {
    const auth = input.auth ?? 'offline';
    if (auth !== 'offline' && auth !== 'microsoft')
        return { ok: false, error: `Unknown auth "${auth}". Use "offline" (default, LAN worlds) or "microsoft".` };

    let host = typeof input.host === 'string' && input.host.trim() ? input.host.trim() : undefined;
    let port: number | string | null | undefined = input.port;

    if (input.lan_address !== undefined && input.lan_address !== null && String(input.lan_address).trim() !== '') {
        const parsed = parseLanAddress(String(input.lan_address));
        if (parsed.error) {
            if (parsed.host && /port/i.test(parsed.error) && port === undefined)
                return needsInput(['port'], `The LAN address "${input.lan_address}" has a host but no port. Ask the user for the port shown on the Minecraft "Open to LAN" screen (the address looks like host:port, for example 192.168.1.42:55916), then call start_bot again with it as lan_address.`);
            return needsInput(['lan_address'], `That is not a usable LAN address. Ask the user for the address shown on the Minecraft "Open to LAN" screen, in host:port form (for example 192.168.1.42:55916), then call start_bot again with it as lan_address. Do not guess an address.`);
        }
        host ??= parsed.host;
        port ??= parsed.port;
    }

    if (!host && env.MINECRAFT_HOST) host = String(env.MINECRAFT_HOST).trim();
    if (port === undefined && env.MINECRAFT_PORT !== undefined && env.MINECRAFT_PORT !== '')
        port = Number(env.MINECRAFT_PORT);

    if (!host && (port === undefined || port === null))
        return needsInput(['lan_address'], 'No Minecraft LAN address was provided. Ask the user for the address shown on the Minecraft "Open to LAN" screen, in host:port form (for example 192.168.1.42:55916), then call start_bot again with it as lan_address. Do not guess an address or a port.');
    if (!host)
        return needsInput(['lan_address'], 'No Minecraft host was provided. Ask the user for the address shown on the Minecraft "Open to LAN" screen (host:port, for example 192.168.1.42:55916), then call start_bot again with it as lan_address.');
    if (port === undefined || port === null || !isValidPort(Number(port)))
        return needsInput(['port'], `No usable port was provided for host ${host}. Ask the user for the port shown on the Minecraft "Open to LAN" screen (the address looks like host:port, for example 192.168.1.42:55916), then call start_bot again with lan_address "${host}:<port>". Do not guess a port.`);
    const numericPort = Number(port);

    if (input.username && input.agent && String(input.username).trim() !== String(input.agent).trim())
        return { ok: false, error: 'Conflicting username "' + input.username + '" and agent "' + input.agent + '". Pass only one.' };
    let username = input.username ?? input.agent ?? undefined;
    if (username === undefined && auth === 'microsoft') {
        if (env.MINDCRAFT_USERNAME) username = String(env.MINDCRAFT_USERNAME);
        else
            return needsInput(['username'], 'With Microsoft auth the bot name must exactly match the Minecraft account name, so it cannot be chosen for you. Ask the user for the exact Minecraft username of the account the bot should join with, then call start_bot again with it as username.');
    }
    username ??= env.MINDCRAFT_USERNAME ?? DEFAULT_USERNAME;
    username = String(username).trim();
    if (!validateUsername(username))
        return { ok: false, error: `Invalid username "${username}". Minecraft names are 3-16 characters of letters, digits and underscores.` };

    return {
        ok: true,
        host,
        port: numericPort,
        username,
        auth,
        minecraft_version: input.minecraft_version ?? 'auto',
    };
}

const INVALID_GENERIC_ITEMS = new Set(['planks', 'blanks', 'wood', 'log', 'logs', 'stone_brick', 'door', 'pickaxe', 'axe', 'shovel', 'sword']);

export function sanitizeCommandParams(name: string, params: Record<string, unknown> = {}): { params: Record<string, unknown>; error?: undefined } | { error: string; params?: undefined } {
    const clean: Record<string, unknown> = { ...(params ?? {}) };
    if (typeof clean.closeness === 'number' && Number.isFinite(clean.closeness)) clean.closeness = Math.max(0, clean.closeness);
    if (typeof clean.search_range === 'number' && Number.isFinite(clean.search_range)) clean.search_range = Math.max(0, clean.search_range);
    if (typeof clean.distance === 'number' && Number.isFinite(clean.distance)) clean.distance = Math.max(0, clean.distance);
    if (name === 'wander') {
        if (typeof clean.radius === 'number' && Number.isFinite(clean.radius)) clean.radius = Math.max(3, Math.min(32, Math.round(clean.radius)));
        if (typeof clean.seconds === 'number' && Number.isFinite(clean.seconds)) clean.seconds = Math.max(5, Math.min(600, Math.round(clean.seconds)));
    } else if (name === 'dance') {
        if (typeof clean.seconds === 'number' && Number.isFinite(clean.seconds)) clean.seconds = Math.max(2, Math.min(120, Math.round(clean.seconds)));
    } else if (name === 'collectBlocks') {
        if (typeof clean.num === 'number' && Number.isFinite(clean.num)) clean.num = Math.max(1, Math.min(256, Math.round(clean.num)));
    } else if (name === 'craftRecipe') {
        if (typeof clean.num === 'number' && Number.isFinite(clean.num)) {
            if (clean.num <= 0) return { error: 'Refusing craftRecipe with num <= 0.' };
            clean.num = Math.min(64, Math.round(clean.num));
        }
        if (typeof clean.recipe_name === 'string') {
            const rn = clean.recipe_name.trim().toLowerCase();
            if (!rn || INVALID_GENERIC_ITEMS.has(rn) || !/^[a-z0-9_]+$/.test(rn))
                return { error: 'Invalid recipe_name ' + JSON.stringify(clean.recipe_name) + ': use a specific Minecraft item name (e.g. oak_planks, furnace).' };
            clean.recipe_name = rn;
        }
    }
    if (name === 'goTo' && clean.precise === true) {
        if (clean.closeness == null) clean.closeness = 0;
        if (typeof clean.closeness !== 'number' || clean.closeness > 1) return { error: 'precise goTo requires closeness between 0 and 1.' };
        clean.no_dig = true;
    }
    if (name === 'goTo' || name === 'follow' || name === 'locate') {
        if (typeof clean.target === 'string' && clean.target.trim()) {
            clean.target = { player: clean.target.trim() };
        } else if (Array.isArray(clean.target) && clean.target.length === 3 && clean.target.every((v) => typeof v === 'number' && Number.isFinite(v))) {
            clean.target = { block_loc: clean.target.map((v) => Math.floor(v as number)) };
        } else if (!clean.target && typeof clean.player === 'string' && clean.player.trim()) {
            clean.target = { player: clean.player.trim() };
            delete clean.player;
        } else if (!clean.target && typeof clean.x === 'number' && typeof clean.y === 'number' && typeof clean.z === 'number') {
            clean.target = { block_loc: [Math.floor(clean.x), Math.floor(clean.y), Math.floor(clean.z)] };
            delete clean.x;
            delete clean.y;
            delete clean.z;
        }
    }
    if (name === 'givePlayer') {
        if (!clean.player_name && typeof clean.player === 'string' && clean.player.trim()) {
            clean.player_name = clean.player.trim();
            delete clean.player;
        }
    }
    if (name === 'givePlayer' || name === 'putInChest' || name === 'takeFromChest' || name === 'discard') {
        if (!clean.items || typeof clean.items !== 'object' || Array.isArray(clean.items)) {
            const itemName = typeof clean.item_name === 'string' ? clean.item_name.trim()
                : typeof clean.item === 'string' ? clean.item.trim() : '';
            const rawCount = clean.num ?? clean.count ?? 1;
            const count = typeof rawCount === 'number' && Number.isFinite(rawCount) ? Math.max(1, Math.round(rawCount)) : 1;
            if (itemName) {
                clean.items = { [itemName]: count };
                delete clean.item_name;
                delete clean.item;
                delete clean.num;
                delete clean.count;
            }
        }
    }
    return { params: clean };
}
