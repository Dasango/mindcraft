export function orderedSeen(list: any): any[] | null {
    if (!Array.isArray(list) || typeof (list as any).offset !== 'number' || typeof (list as any).capacity !== 'number') return null;
    const seen = list as any;
    const out: any[] = [];
    for (let i = 0; i < seen.capacity; i++) {
        const message = seen[(seen.offset + i) % seen.capacity];
        if (message) out.push(message);
    }
    return out;
}

export function checksumOf(messages: any[]): number {
    if (!messages.length) return 1;
    let checksum = 1;
    for (const message of messages) {
        const signature = message?.signature;
        if (!signature) continue;
        let hash = 1;
        for (let i = 0; i < signature.length; i++) hash = (31 * hash + signature[i]) & 0xffffffff;
        checksum = (31 * checksum + hash) & 0xffffffff;
    }
    const result = checksum & 0xff;
    return result === 0 ? 1 : result;
}

export function sanitizeChat(message: unknown): string[] {
    const cleaned = Array.from(String(message ?? ''), ch => {
        const c = ch.codePointAt(0)!;
        if (c === 10 || c === 13 || c === 9) return ' ';
        if (c < 32 || c === 127 || c === 0xa7) return '';
        return ch;
    }).join('').trim();
    if (!cleaned) return [];
    if (cleaned.startsWith('/')) return [cleaned];
    const parts: string[] = [];
    let part = '';
    for (const ch of cleaned) {
        if (part.length + ch.length > 256) {
            parts.push(part);
            part = '';
        }
        part += ch;
    }
    if (part) parts.push(part);
    return parts;
}

const installed = Symbol.for('mindcraft.mcp.chat');

export function installChatGuard(client: any, signedCommandChecksum: (version: string) => boolean = () => false): void {
    if (!client || typeof client._signedChat !== 'function' || client[installed]?.original === client._signedChat) return;
    const original = client._signedChat;
    const queue: Array<{ message: string; options: any }> = [];
    const sent: number[] = [];
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastTimestamp = 0n;

    const available = () => !closed && !client.ended && (client.state === undefined || client.state === 'play') && !client.socket?.destroyed;
    const close = (kind: string, detail?: any) => {
        if (!closed && detail !== undefined) {
            let text: string;
            if (typeof detail === 'string') text = detail;
            else { try { text = JSON.stringify(detail); } catch { text = String(detail); } }
            console.log(`[mcp-diag] mc ${kind}: ${text}`);
        }
        closed = true;
        queue.length = 0;
        if (timer) clearTimeout(timer);
        timer = null;
    };
    client.on('end', (reason: any) => close('end', reason ?? 'no reason'));
    client.on('kick_disconnect', (packet: any) => close('kick', packet?.reason ?? packet));

    const transmit = (message: string, options: any) => {
        const write = client.write;
        client.write = function (this: any, name: string, data: any, ...rest: any[]) {
            if ((name === 'chat_message' || name === 'chat_command' || name === 'chat_command_signed') && data && data.checksum !== undefined) {
                const seen = orderedSeen(client._lastSeenMessages);
                if (seen) {
                    let checksum = checksumOf(seen);
                    if (name === 'chat_command_signed' && checksum > 127 && signedCommandChecksum(client.version)) checksum -= 256;
                    data = { ...data, checksum };
                }
            }
            return write.call(client, name, data, ...rest);
        };
        try {
            let timestamp = options?.timestamp ? BigInt(options.timestamp) : BigInt(Date.now());
            if (timestamp < lastTimestamp) timestamp = lastTimestamp;
            lastTimestamp = timestamp;
            original.call(client, message, { ...options, timestamp });
            sent.push(Date.now());
        } finally {
            client.write = write;
        }
    };

    const flush = () => {
        timer = null;
        while (queue.length) {
            if (!available()) {
                queue.length = 0;
                console.warn('[mindcraft-mcp] chat dropped: not connected to the world');
                return;
            }
            const now = Date.now();
            while (sent.length && now - sent[0]! >= 5000) sent.shift();
            if (sent.length >= 6) {
                timer = setTimeout(flush, Math.max(1, 5000 - (now - sent[0]!)));
                timer.unref?.();
                return;
            }
            const next = queue.shift()!;
            try {
                transmit(next.message, next.options);
            } catch (e) {
                console.warn('[mindcraft-mcp] chat dropped:', e instanceof Error ? e.message : String(e));
            }
        }
    };

    const guarded = (message: unknown, options: any = {}) => {
        if (!available()) {
            console.warn('[mindcraft-mcp] chat dropped: not connected to the world');
            return;
        }
        for (const part of sanitizeChat(message)) queue.push({ message: part, options });
        if (!timer) flush();
    };
    client._signedChat = guarded;
    if (client.chat === original) client.chat = guarded;
    client[installed] = { original: guarded };
}
