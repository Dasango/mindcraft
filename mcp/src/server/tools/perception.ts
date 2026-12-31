import { z } from 'zod';
import { agentParam, err, ok, text, type ToolContext } from './context.js';

export function registerPerceptionTools(ctx: ToolContext): void {
    const { bridge, scenarios, register } = ctx;

    register('get_state', {
        description: 'Bot position, health, hunger, inventory, nearby entities/blocks, nearest_place, and current action.',
        inputSchema: {
            agent: agentParam,
            include_modes: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ agent, include_modes }: any) => {
        const state = await bridge.getState(agent, 2500, { include_modes: Boolean(include_modes) });
        return state?.error ? err(state.error) : ok(state);
    }, 'core');

    register('get_events', {
        description: 'Read recent lifecycle and game events without consuming the chat listener queue.',
        inputSchema: {
            since: z.number().int().nonnegative().optional(),
            agent: agentParam,
        },
        annotations: { readOnlyHint: true },
    }, async ({ since, agent }: any) => {
        return ok(bridge.getRecentEvents(since ?? 0, agent));
    }, 'core');

    register('get_history', {
        description: 'Bot recent turns and history (debug).',
        inputSchema: { agent: agentParam },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ agent }: any) => {
        const res = await bridge.getHistory(agent);
        return res?.error ? err(res.error) : ok(res);
    }, 'exploration');

    register('send_chat', {
        description: 'Send a chat message (speaks publicly in Minecraft chat via !say).',
        inputSchema: {
            agent: agentParam,
            message: z.string().min(1),
        },
        annotations: { openWorldHint: true },
    }, async ({ agent, message }: any) => {
        const res = await bridge.sendChat(agent, message);
        return res.error ? err(res.error) : ok(res);
    }, 'core');

    register('get_bot_memory', {
        description: 'Bot persistent profile, task, notes, and events (compact by default; full:true for complete dump).',
        inputSchema: {
            agent: agentParam,
            full: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, full }: any) => {
        const res = bridge.getBotMemory(agent, { full: Boolean(full) });
        return res.error ? err(res.error) : ok(res);
    }, 'exploration');

    register('wait_for_chat', {
        description: 'Wait for player chat or urgent lifecycle/combat/watchdog event (wakes immediately on hurt, death, action_finished, or stalled_idle).',
        inputSchema: {
            agent: agentParam,
            timeout_ms: z.number().int().nonnegative().max(55000).optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, timeout_ms }: any) => {
        const res = await bridge.waitForChat(agent, timeout_ms ?? 50000);
        return ok(res);
    }, 'core');

    register('take_screenshot', {
        description: 'On-demand compact first-person JPEG screenshot (vision-capable harnesses; disabled when MCP_VISION=0 or during combat).',
        inputSchema: {
            agent: agentParam,
            look_at: z.union([z.tuple([z.number(), z.number(), z.number()]), z.object({ x: z.number(), y: z.number(), z: z.number() })]).optional(),
            yaw: z.number().optional(),
            pitch: z.number().optional(),
            quality: z.number().min(0.2).max(0.95).optional(),
            include_image: z.boolean().optional(),
        },
        annotations: { readOnlyHint: true },
    }, async ({ agent, look_at, yaw, pitch, quality, include_image }: any) => {
        const res = await bridge.takeScreenshot(agent, { look_at, yaw, pitch, quality });
        const attachImage = scenarios.visionEnabled() && include_image !== false && Boolean(res?.ok && res?.base64);
        const meta: any = {
            ok: Boolean(res?.ok),
            agent: res?.agent ?? agent ?? null,
            pos: res?.pos ?? null,
            yaw: res?.yaw ?? null,
            pitch: res?.pitch ?? null,
            looking_at: res?.looking_at ?? null,
            indoors: res?.indoors,
            image_path: res?.image_path ?? null,
            image_bytes: res?.image_bytes ?? 0,
            vision_included: attachImage,
        };
        if (res?.error) meta.error = res.error;
        const content: any[] = [text(meta)];
        if (attachImage) {
            content.push({ type: 'image', data: res.base64, mimeType: res.mime_type ?? 'image/jpeg' });
        }
        return { content, structuredContent: meta };
    }, 'vision');
}
