import { io } from 'socket.io-client';
import { setSettings } from './settings.js';
import { getFullState } from './library/full_state.js';
import { getCommandSpec, buildCommand, isAction } from './commands/index.js';

// agent's individual connection to the mindserver
// always connect to localhost

class MindServerProxy {
    constructor() {
        if (MindServerProxy.instance) {
            return MindServerProxy.instance;
        }
        
        this.socket = null;
        this.connected = false;
        this.agents = [];
        MindServerProxy.instance = this;
    }

    async connect(name, port) {
        if (this.connected) return;
        
        this.name = name;
        this.socket = io(`http://localhost:${port}`);

        await new Promise((resolve, reject) => {
            this.socket.on('connect', resolve);
            this.socket.on('connect_error', (err) => {
                console.error('Connection failed:', err);
                reject(err);
            });
        });

        this.connected = true;
        console.log(name, 'connected to MindServer');

        this.socket.on('disconnect', () => {
            console.log('Disconnected from MindServer');
            this.connected = false;
            if (this.agent) {
                this.agent.cleanKill('Disconnected from MindServer. Killing agent process.');
            }
        });

        this.socket.on('agents-status', (agents) => {
            this.agents = agents;
        });

        this.socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            this.agent.cleanKill();
        });
		
        this.socket.on('send-message', (data) => {
            try {
                this.agent.respondFunc(data.from, data.message);
            } catch (error) {
                console.error('Error: ', JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        });

        // another bot's !messageBot. answered with what this agent is doing, which the sender is told
        this.socket.on('bot-message', (from, message, interrupt, callback) => {
            try {
                callback?.(this.agent.receiveBotMessage(from, message, interrupt));
            } catch (error) {
                console.error('Error receiving bot message:', error);
                callback?.({ status: 'no answer' });
            }
        });

        this.socket.on('get-status', (callback) => {
            callback?.(this.agent?.getStatus?.() ?? { status: 'no answer' });
        });

        this.socket.on('get-full-state', (callback) => {
            try {
                const state = getFullState(this.agent);
                callback(state);
            } catch (error) {
                console.error('Error getting full state:', error);
                callback(null);
            }
        });

        this.socket.on('get-commands', (callback) => {
            callback(getCommandSpec());
        });

        // what the model is shown of the conversation right now: the turns still in context, and the memory the older ones were summarized into
        // with {system_prompt: true} also the system prompt of the last conversation request, as it was sent: it is long, so only when asked for
        this.socket.on('get-history', (options, callback) => {
            const history = this.agent?.history;
            if (!history) return callback({ error: 'No history yet.' });
            const res = { turns: history.getHistory(), memory: history.memory ?? '' };
            if (options?.system_prompt) res.system_prompt = this.agent.prompter?.last_system_prompt ?? '';
            callback(res);
        });

        // a command picked in the MindServer page, as {name, params}. answers once it has finished, with what it reported
        this.socket.on('run-command', async (from, command, callback) => {
            try {
                const built = buildCommand(command?.name, command?.params);
                const isInstantChat = built.commandName === '!say';
                if (!isInstantChat && this.agent?.actions) this.agent.actions.lastActionStatus = null;
                const result = await this.agent.runUserCommand(from, built);
                if (built.error) {
                    callback({ result: result ?? null, error: built.error });
                    return;
                }
                if (isInstantChat) {
                    callback({ result: result ?? 'ok', error: null });
                    return;
                }
                const status = this.agent?.actions?.lastActionStatus;
                if (status && !status.success && status.succeeded !== true) {
                    const detail = String(status.output || result || '').trim();
                    const reason = status.timedout ? 'Action timed out' : status.interrupted ? 'Action interrupted' : 'Action failed';
                    callback({
                        result: result ?? (detail || null),
                        error: detail ? `${reason}: ${detail}` : reason,
                        interrupted: status.interrupted,
                        timedout: status.timedout,
                    });
                    return;
                }
                if (result == null && built.commandName && isAction(built.commandName) && status?.succeeded !== true) {
                    callback({ result: null, error: 'Action interrupted' });
                    return;
                }
                callback({ result: result ?? null, error: null });
            } catch (error) {
                callback({ error: error.message });
            }
        });

        // a mode switched on or off in the MindServer page. unlike the setMode command, nothing is said in chat
        this.socket.on('set-mode', (mode_name, on, callback) => {
            const modes = this.agent?.bot?.modes;
            if (!modes?.exists(mode_name)) return callback?.({ error: `Mode ${mode_name} does not exist.` });
            modes.setOn(mode_name, !!on);
            callback?.({ modes: modes.getList() });
        });

        this.socket.on('get-view-frame', async (callback) => {
            try {
                const vision = this.agent?.vision_interpreter;
                callback(vision ? await vision.getViewFrame() : { status: 'view loading' });
            } catch (error) {
                callback({ status: `view failed: ${error.message}` });
            }
        });

        this.socket.on('capture-view', async (opts, callback) => {
            try {
                const bot = this.agent?.bot;
                const vision = this.agent?.vision_interpreter;
                if (!bot || !vision) return callback?.({ status: 'agent not ready' });
                const la = opts?.look_at;
                const look_coords = Array.isArray(la) && la.length >= 3 ? la
                    : (la && typeof la === 'object' && la.x !== undefined && la.y !== undefined && la.z !== undefined) ? [la.x, la.y, la.z] : null;
                let aim = null;
                if (look_coords && bot.entity?.position) {
                    const pos = bot.entity.position;
                    const dx = Number(look_coords[0]) - pos.x;
                    const dy = Number(look_coords[1]) - (pos.y + (bot.entity.eyeHeight ?? 1.62));
                    const dz = Number(look_coords[2]) - pos.z;
                    aim = { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) };
                } else if (typeof opts?.yaw === 'number' && typeof opts?.pitch === 'number') {
                    aim = { yaw: opts.yaw, pitch: opts.pitch };
                }
                if (aim) {
                    await bot.look(aim.yaw, aim.pitch, true);
                    await bot.waitForTicks(3);
                }
                const quality = typeof opts?.quality === 'number' ? opts.quality : 0.65;
                let view = await vision.getViewFrame(quality, aim);
                const deadline = Date.now() + 8000;
                while (!view?.frame && view?.status === 'view loading' && Date.now() < deadline) {
                    await new Promise(r => setTimeout(r, 250));
                    view = await vision.getViewFrame(quality, aim);
                }
                const ent = bot.entity;
                const cursor = typeof bot.blockAtCursor === 'function' ? bot.blockAtCursor(16) : null;
                callback?.({
                    ...view,
                    pos: ent?.position ? { x: Math.round(ent.position.x * 100) / 100, y: Math.round(ent.position.y * 100) / 100, z: Math.round(ent.position.z * 100) / 100 } : null,
                    yaw: aim ? Math.round(aim.yaw * 1000) / 1000 : typeof ent?.yaw === 'number' ? Math.round(ent.yaw * 1000) / 1000 : null,
                    pitch: aim ? Math.round(aim.pitch * 1000) / 1000 : typeof ent?.pitch === 'number' ? Math.round(ent.pitch * 1000) / 1000 : null,
                    looking_at: cursor ? { name: cursor.name, pos: [cursor.position.x, cursor.position.y, cursor.position.z] } : null,
                });
            } catch (error) {
                callback?.({ status: 'view failed: ' + (error?.message ?? error) });
            }
        });

        // Request settings and wait for response
        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error('Settings request timed out after 5 seconds'));
            }, 5000);

            this.socket.emit('get-settings', name, (response) => {
                clearTimeout(timeout);
                if (response.error) {
                    return reject(new Error(response.error));
                }
                setSettings(response.settings);
                this.socket.emit('connect-agent-process', name);
                resolve();
            });
        });
    }

    setAgent(agent) {
        this.agent = agent;
    }

    getAgents() {
        return this.agents;
    }

    /** Whether this is the name of an agent the MindServer knows, in game or not. */
    isOtherAgent(name) {
        return this.agents.some(a => a.name === name);
    }

    /** The names of the agents that are in the game now, this one among them. */
    getInGameAgents() {
        return this.agents.filter(a => a.in_game).map(a => a.name);
    }

    /**
     * Sends a message to one bot, or to all with '*', through the MindServer.
     * @returns {Promise<{recipients?: {name: string, status: string, action?: string}[], error?: string}>}
     */
    sendBotMessage(target, message, interrupt) {
        return new Promise(resolve => {
            this.socket.timeout(8000).emit('bot-message', target, message, !!interrupt, (err, res) => {
                resolve(err ? { error: 'The MindServer did not answer.' } : res);
            });
        });
    }

    /** What every agent in the game is doing now: [{name, status, action}]. Empty if the MindServer does not answer. */
    /** Tells the MindServer how the agent's modes stand, after the agent changed one itself, so that it is kept. */
    reportModes(modes) {
        this.socket?.emit('modes-changed', modes.map(mode => ({ name: mode.name, on: !!mode.on })));
    }

    getAgentStatuses() {
        return new Promise(resolve => {
            this.socket.timeout(4000).emit('get-agent-statuses', (err, res) => resolve(err ? [] : res));
        });
    }

    /** How many other agents are in the game now. One that is stopped or still joining does not count. */
    getNumOtherAgents() {
        return this.agents.filter(a => a.in_game && a.name !== this.agent?.name).length;
    }

    login() {
        this.socket.emit('login-agent', this.agent.name);
    }

    shutdown() {
        this.socket.emit('shutdown');
    }

    getSocket() {
        return this.socket;
    }
}

// Create and export a singleton instance
export const serverProxy = new MindServerProxy();

// for sending general output to server for display
export function sendOutputToServer(agentName, message) {
    serverProxy.getSocket().emit('bot-output', agentName, message);
}
