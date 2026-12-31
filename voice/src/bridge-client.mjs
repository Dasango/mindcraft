import { FORBIDDEN_VOICE_TOOLS } from './tool-schema.mjs';

export class BridgeClient {
    constructor(options = {}) {
        this.baseUrl = String(options.baseUrl ?? process.env.MCP_BRIDGE_URL ?? 'http://127.0.0.1:8765').replace(/\/+$/, '');
        this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
        this.timeoutMs = options.timeoutMs ?? 30000;
        this.online = false;
        this.uiUrl = null;
        this.lastError = null;
    }

    async _request(pathname, init = {}, timeoutMs = this.timeoutMs) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await this.fetchImpl(this.baseUrl + pathname, {
                ...init,
                signal: controller.signal,
            });
            const text = await res.text();
            let json = null;
            try { json = JSON.parse(text); } catch { json = { ok: false, raw: text }; }
            if (!res.ok) {
                throw new Error(json?.error ?? ('HTTP ' + res.status));
            }
            return json;
        } finally {
            clearTimeout(timer);
        }
    }

    async health() {
        try {
            const data = await this._request('/health', { method: 'GET' }, 4000);
            this.online = Boolean(data?.ok);
            this.uiUrl = data?.ui_url ?? this.uiUrl;
            this.lastError = null;
            return { ok: this.online, ui_url: this.uiUrl, raw: data };
        } catch (err) {
            this.online = false;
            this.lastError = String(err?.message ?? err);
            return { ok: false, ui_url: this.uiUrl, error: this.lastError };
        }
    }

    async listTools() {
        const data = await this._request('/tools', { method: 'GET' }, 10000);
        if (!data?.ok || !Array.isArray(data.tools)) {
            throw new Error(data?.error ?? 'Invalid /tools response');
        }
        return data.tools;
    }

    async callTool(name, args = {}, timeoutMs = 45000) {
        if (FORBIDDEN_VOICE_TOOLS.has(name)) {
            return { ok: false, isError: true, error: 'Tool ' + name + ' is forbidden for the voice module' };
        }
        try {
            const data = await this._request('/call', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, args, timeout_ms: timeoutMs }),
            }, timeoutMs + 5000);
            this.online = true;
            this.lastError = null;
            return data;
        } catch (err) {
            const msg = String(err?.message ?? err);
            if (msg.includes('fetch failed') || msg.includes('ECONNREFUSED') || msg.includes('aborted')) {
                this.online = false;
            }
            this.lastError = msg;
            return { ok: false, isError: true, error: msg };
        }
    }

    async getEvents(since = 0, agent = undefined) {
        const params = new URLSearchParams({ since: String(since) });
        if (agent) params.set('agent', agent);
        try {
            const data = await this._request('/events?' + params.toString(), { method: 'GET' }, 4000);
            if (data?.ok) this.online = true;
            this.lastError = null;
            return {
                ok: Boolean(data?.ok),
                latest_seq: typeof data?.latest_seq === 'number' ? data.latest_seq : since,
                events: Array.isArray(data?.events) ? data.events : [],
            };
        } catch (err) {
            const msg = String(err?.message ?? err);
            if (msg.includes('fetch failed') || msg.includes('ECONNREFUSED')) {
                this.online = false;
            }
            this.lastError = msg;
            return { ok: false, latest_seq: since, events: [], error: msg };
        }
    }
}
