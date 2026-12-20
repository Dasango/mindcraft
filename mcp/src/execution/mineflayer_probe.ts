/**
 * Phase 4B — Mineflayer adapter for T46 surface/line-of-sight block selection.
 * Turns a Mineflayer-like bot into a WorldProbe. Missing / unloaded chunks never throw:
 * an unknown cell counts as solid (so it cannot make a buried block look exposed).
 */
import { selectVisibleSurfaceBlocks } from '../perception/block_visibility.js';
import type { BlockCandidate, SurfaceSelection, Vec3, VisibilityOptions, WorldProbe } from '../perception/block_visibility.js';

export interface MineflayerBlockLike {
    name?: string;
    position?: Vec3;
    boundingBox?: string;
}

export interface MineflayerLikeBot {
    blockAt(pos: unknown, extraInfos?: boolean): MineflayerBlockLike | null | undefined;
    entity?: { position?: Vec3 | null } | null;
    canSeeBlock?(block: MineflayerBlockLike): boolean;
}

export interface MineflayerProbeOptions {
    /** Constructor used to build position objects for blockAt (e.g. vec3). Default: plain {x,y,z}. */
    makePos?: (p: Vec3) => unknown;
}

const AIR = new Set(['air', 'cave_air', 'void_air']);
const FLUID = new Set(['water', 'lava', 'flowing_water', 'flowing_lava', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);

function safeBlock(bot: MineflayerLikeBot, pos: Vec3, makePos: (p: Vec3) => unknown): MineflayerBlockLike | null | undefined {
    try {
        return bot.blockAt(makePos({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }));
    } catch {
        return undefined;
    }
}

export function createMineflayerWorldProbe(bot: MineflayerLikeBot, options: MineflayerProbeOptions = {}): WorldProbe {
    const makePos = options.makePos ?? ((p: Vec3) => ({ x: p.x, y: p.y, z: p.z }));
    const probe: WorldProbe = {
        isAir(pos: Vec3): boolean {
            const b = safeBlock(bot, pos, makePos);
            if (!b || typeof b.name !== 'string') return false;
            return AIR.has(b.name);
        },
        isFluid(pos: Vec3): boolean {
            const b = safeBlock(bot, pos, makePos);
            if (!b || typeof b.name !== 'string') return false;
            return FLUID.has(b.name);
        },
    };
    if (typeof bot.canSeeBlock === 'function') {
        probe.hasLineOfSight = (_from: Vec3, to: Vec3): boolean => {
            const b = safeBlock(bot, to, makePos);
            if (!b) return false;
            try { return !!bot.canSeeBlock!(b); } catch { return false; }
        };
    }
    return probe;
}

export interface RankBotSurfaceOptions extends VisibilityOptions {
    observerPos?: Vec3;
    makePos?: (p: Vec3) => unknown;
}

/** Rank candidate blocks of a Mineflayer bot, keeping only visible surface blocks (T46). */
export function rankBotSurfaceBlocks(
    bot: MineflayerLikeBot,
    candidates: readonly BlockCandidate[] | null | undefined,
    options: RankBotSurfaceOptions = {},
): SurfaceSelection {
    const probe = createMineflayerWorldProbe(bot, options.makePos ? { makePos: options.makePos } : {});
    const p = options.observerPos ?? bot.entity?.position ?? { x: 0, y: 0, z: 0 };
    const observer: Vec3 = { x: Number(p.x) || 0, y: Number(p.y) || 0, z: Number(p.z) || 0 };
    const { observerPos: _o, makePos: _m, ...vis } = options;
    return selectVisibleSurfaceBlocks(candidates ?? [], observer, probe, vis);
}
