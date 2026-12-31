import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

type Turn = { role: 'user' | 'assistant'; content: string; time: number };

const MCP_UI_OPEN_HOOK = "                if (typeof openMcpSections === 'function') openMcpSections(agent);";
const MCP_UI_SCRIPT = [
    "        let mcpUi = false;",
    "        function syncMcpUi() {",
    "            socket.emit('get-mcp-ui', res => {",
    "                if (!res?.enabled) return;",
    "                mcpUi = true;",
    "                for (const [name, message] of Object.entries(res.latest || {})) showMcpMessage(name, message);",
    "                currentAgents.forEach(openMcpSections);",
    "            });",
    "        }",
    "        function showMcpMessage(name, message) {",
    "            lastMessage[name] = message;",
    "            const el = agentEl(name, 'message');",
    "            if (el) { el.textContent = message; el.title = message; }",
    "            if (historyOpen[name]) loadHistory(name);",
    "        }",
    "        function openMcpSections(agent) {",
    "            if (!mcpUi) return;",
    "            const name = agent.name;",
    "            if (inventoryOpen[name] === undefined) {",
    "                inventoryOpen[name] = false;",
    "                if (agentEl(name, 'inventory')) toggleInventory(name);",
    "            }",
    "            if (historyOpen[name] === undefined && agentEl(name, 'historyWrap')) {",
    "                historyOpen[name] = false;",
    "                toggleHistory(name);",
    "            }",
    "        }",
    "        socket.on('connect', syncMcpUi);",
    "        socket.on('mcp-ui-message', showMcpMessage);",
    "        if (socket.connected) syncMcpUi();",
    "",
].join("\n");

export function injectMcpUiHtml(html: string): string {
    let out = html;
    if (!out.includes('openMcpSections')) {
        const viewAnchor = "                applyView(agent.name);\n                if (commandsOpen[agent.name]";
        const replacement = "                applyView(agent.name);\n" + MCP_UI_OPEN_HOOK + "\n                if (commandsOpen[agent.name]";
        out = out.replace(viewAnchor, replacement);
    }
    if (!out.includes('get-mcp-ui')) {
        const outputAnchor = "        socket.on('bot-output', (name, message) => {";
        out = out.replace(outputAnchor, MCP_UI_SCRIPT + "\n" + outputAnchor);
    }
    return out;
}

function patchHttpServer(httpServer: any, root: string): void {
    const htmlPath = path.join(root, 'src/mindcraft/public/index.html');
    const origEmit = httpServer.emit;
    httpServer.emit = function (this: any, event: any, ...args: any[]) {
        if (event === 'request') {
            const [req, res] = args;
            const urlPath = typeof req?.url === 'string' ? req.url.split('?')[0] : '';
            if (req?.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
                try {
                    const patched = injectMcpUiHtml(readFileSync(htmlPath, 'utf8'));
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(patched);
                    return true;
                } catch {}
            }
        }
        return origEmit.call(this, event, ...args);
    };
}

export function installUi(require: NodeJS.Require, root: string): void {
    const { Server } = require('socket.io');
    const proto = Server.prototype;
    const attach = proto.attach;
    const installed = new WeakSet<object>();
    const patchedServers = new WeakSet<object>();

    proto.attach = function (this: any, ...args: any[]) {
        const result = attach.apply(this, args);
        const httpServer = args[0];
        if (httpServer && typeof httpServer === 'object' && typeof httpServer.emit === 'function' && !patchedServers.has(httpServer)) {
            patchedServers.add(httpServer);
            patchHttpServer(httpServer, root);
        }
        if (!installed.has(this)) {
            installed.add(this);
            wire(this, root);
        }
        return result;
    };
}

function wire(io: any, root: string): void {
    const agents = new Map<string, any>();
    const inGame = new Set<string>();
    const controls = new Set<any>();
    const viewers = new Set<any>();
    const listening = new WeakSet<object>();
    const conversations = new Map<string, Turn[]>();
    const firehose = import(pathToFileURL(path.join(root, 'src/mindcraft/firehose.js')).href).catch(() => null);

    const lastText = (agent: string): string => {
        const last = conversations.get(agent)?.at(-1);
        return last?.content ?? '';
    };

    const record = (agent: string, from: string, message: unknown, outgoing: boolean): void => {
        if (typeof agent !== 'string' || message == null) return;
        const content = String(message);
        if (!content) return;
        const turns = conversations.get(agent) ?? [];
        const turn: Turn = {
            role: outgoing ? 'assistant' : 'user',
            content: outgoing ? content : from + ': ' + content,
            time: Date.now(),
        };
        turns.push(turn);
        if (turns.length > 100) turns.splice(0, turns.length - 100);
        conversations.set(agent, turns);
        for (const viewer of viewers) {
            if (viewer.connected) viewer.emit('mcp-ui-message', agent, lastText(agent));
        }
        if (!outgoing) {
            void firehose.then((module: any) => {
                if (!module) return;
                io.emit('firehose', module.logEvent(from, content));
            }).catch(() => {});
        }
    };

    const hasViewers = (): boolean => [...viewers].some(viewer => viewer.connected);
    const control = (): any => [...controls].find(socket => socket.connected);

    const enforceMcp = (settings: any, name?: string): void => {
        if (!settings || typeof settings !== 'object') return;
        if (settings.profile && typeof settings.profile === 'object') {
            settings.profile.model = { api: 'mock' };
            if (name) settings.profile.name = name;
        }
    };

    io.on('connection', (socket: any) => {
        const isControl = socket.handshake?.auth?.mcp === true;
        if (isControl) controls.add(socket);
        let agentName: string | null = null;
        let viewInFlight = false;
        let nextViewAt = 0;
        let lastView: any = { status: 'view loading' };

        const emit = socket.emit;
        socket.emit = function (this: any, event: any, ...args: any[]): any {
            if (event === 'bot-view' && !viewers.has(this)) return true;
            if (event === 'get-view-frame') {
                const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
                const now = Date.now();
                if (!hasViewers() || viewInFlight || now < nextViewAt) {
                    this.flags = {};
                    if (callback) queueMicrotask(() => callback(null, hasViewers() ? lastView : { status: 'view loading' }));
                    return true;
                }
                if (callback) {
                    viewInFlight = true;
                    const started = now;
                    args[args.length - 1] = (err: any, view: any) => {
                        viewInFlight = false;
                        const dt = Date.now() - started;
                        if (err) {
                            nextViewAt = Date.now() + 2000;
                            console.log(`[mcp-ui] get-view-frame ${agentName ?? 'agent'} failed after ${dt}ms: ${err?.message ?? err}`);
                        } else {
                            if (view && typeof view === 'object') lastView = view;
                            nextViewAt = Date.now() + Math.max(500, dt * 2);
                            if (dt > 2000) console.log(`[mcp-ui] get-view-frame ${agentName ?? 'agent'} slow: ${dt}ms`);
                        }
                        callback(err, view);
                    };
                }
            }
            return emit.call(this, event, ...args);
        };

        const dispatch = socket.dispatch;
        socket.dispatch = function (this: any, event: any[]): any {
            const [name, ...args] = event;
            const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;

            try {
                if (name === 'connect-agent-process') {
                    agentName = String(args[0]);
                    agents.set(agentName, socket);
                } else if (name === 'login-agent') {
                    agentName = String(args[0]);
                    agents.set(agentName, socket);
                    inGame.add(agentName);
                } else if (name === 'capture-view') {
                    const targetName = String(args[0]);
                    const opts = typeof args[1] === 'function' ? {} : (args[1] ?? {});
                    const target = agents.get(targetName);
                    if (!target?.connected || !inGame.has(targetName)) {
                        callback?.({ status: targetName + ' is not in game.' });
                        return;
                    }
                    const emitter = typeof target.timeout === 'function' ? target.timeout(12000) : target;
                    emitter.emit('capture-view', opts, (err: any, view: any) => {
                        callback?.(err ? { status: 'view timeout' } : view);
                    });
                    return;
                } else if (name === 'get-agent-state') {
                    const targetName = String(args[0]);
                    const target = agents.get(targetName);
                    if (!target?.connected || !inGame.has(targetName)) {
                        callback?.({ error: targetName + ' is not in game.' });
                        return;
                    }
                    const emitter = typeof target.timeout === 'function' ? target.timeout(2500) : target;
                    emitter.emit('get-full-state', (err: any, state: any) => {
                        callback?.(err ? { error: targetName + ' did not answer.' } : state);
                    });
                    return;
                } else if (name === 'listen-to-agents') {
                    if (listening.has(socket)) return;
                    listening.add(socket);
                    if (!isControl) viewers.add(socket);
                } else if (name === 'bot-output') {
                    record(args[0], args[0], args[1], true);
                } else if (name === 'mcp-ui-chat') {
                    if (isControl && args[0]) {
                        const { agent, from, text } = args[0];
                        if (typeof from === 'string') record(agent, from, text, false);
                    }
                    return;
                } else if (name === 'get-mcp-ui') {
                    const latest: Record<string, string> = {};
                    for (const agent of conversations.keys()) latest[agent] = lastText(agent);
                    callback?.({ enabled: true, latest });
                    return;
                } else if (!isControl && name === 'get-history') {
                    const agent = args[0];
                    const turns = conversations.get(agent);
                    if (callback && turns?.length) {
                        if (!agents.get(agent)?.connected) {
                            callback({ turns, memory: '' });
                            return;
                        }
                        const original = callback;
                        event[event.length - 1] = (response: any) => {
                            original({ ...(response?.error ? {} : response), turns: conversations.get(agent) ?? turns });
                        };
                    }
                } else if (!isControl && name === 'send-message') {
                    const target = control();
                    if (target) {
                        const [agent, data] = args;
                        const text = typeof data?.message === 'string' ? data.message.replace(/[\r\n]+/g, ' ').trim() : '';
                        const from = typeof data?.from === 'string' && data.from ? data.from : 'ADMIN';
                        if (text && agents.get(agent)?.connected) {
                            record(agent, from, text, false);
                            target.emit('mcp-ui-input', { agent, from, text });
                        }
                        return;
                    }
                } else if (!isControl && name === 'set-agent-settings') {
                    enforceMcp(args[1], args[0]);
                } else if (!isControl && name === 'create-agent') {
                    const settings = args[0];
                    enforceMcp(settings);
                    if (settings && typeof settings === 'object') {
                        settings.render_bot_view ??= true;
                        settings.narrate_behavior ??= false;
                        settings.init_message ??= '';
                        settings.allow_vision ??= false;
                    }
                } else if (name === 'destroy-agent') {
                    conversations.delete(args[0]);
                    agents.delete(args[0]);
                    inGame.delete(args[0]);
                }
            } catch (error) {
                console.error('MindServer UI integration error:', error);
            }
            return dispatch.call(this, event);
        };

        socket.on('disconnect', (reason: any) => {
            if (agentName) console.log(`[mcp-ui] agent ${agentName} socket disconnected (${reason ?? 'unknown'}, view_in_flight=${viewInFlight})`);
            viewInFlight = false;
            controls.delete(socket);
            viewers.delete(socket);
            if (agentName && agents.get(agentName) === socket) {
                agents.delete(agentName);
                inGame.delete(agentName);
            }
        });
    });
}
