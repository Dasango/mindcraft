# Mindcraft MCP fork — Minecraft bots driven by any AI agent

This is a **harness-agnostic MCP fork of [Mindcraft](https://github.com/mindcraft-bots/mindcraft)**. It exposes Minecraft bots (for example **Mateo**, **Andy**, **Beto**) as an **MCP server**, so **Codex, Claude Code, OpenCode, Pi, Grok Bot, Cursor**, or any other MCP-compatible agent can play in your world.

The AI agent you already use *is* the brain: it reads the game through MCP tools and acts through MCP tools.

> **For AI agents:** if a user says something like *"Utiliza esta repo para unirte a mi mundo de Minecraft, está en el puerto 52976"*, follow the [Agent Playbook](#agent-playbook-read-this-first-ai-agents) below. Do **not** run `node main.js`.

## Quickstart (about 1 minute)

Requirements: Minecraft Java Edition with a world **open to LAN**, and **Node.js 20 LTS**.
Use **Node 20**, not Node 24+: Node 24 often breaks the native modules (`gl`/`canvas`) that `npm install` builds. Check with `node --version`.

```bash
# 1. install Mindcraft dependencies (repo root)
npm install

# 2. install and build the MCP server
cd mcp
npm install
npm run build
```

Open your Minecraft world to LAN and note the port shown in chat (for example `52976`).

## MCP server config

Register the MCP server in your harness. The command is `node <absolute path to repo>/mcp/server.js` (stdio):

```json
{
  "mcpServers": {
    "mindcraft": {
      "command": "node",
      "args": ["<absolute path to repo>/mcp/server.js"],
      "env": {
        "MCP_KEEP_BOT_RUNNING": "1"
      }
    }
  }
}
```

Other common harness shapes:

- **Codex (`~/.codex/config.toml`):**

```toml
[mcp_servers.mindcraft]
command = "node"
args = ["<absolute path to repo>/mcp/server.js"]

[mcp_servers.mindcraft.env]
MCP_KEEP_BOT_RUNNING = "1"
```

- **OpenCode (`~/.config/opencode/opencode.json`):**

```json
{
  "mcp": {
    "mindcraft": {
      "type": "local",
      "command": ["node", "<absolute path to repo>/mcp/server.js"],
      "environment": { "MCP_KEEP_BOT_RUNNING": "1" },
      "enabled": true
    }
  }
}
```

On Windows use forward slashes or escaped backslashes in the path, e.g. `"C:/Users/me/mindcraft/mcp/server.js"`. If `node` on your PATH is not Node 20, put the full path to the Node 20 binary as `command`.

What the environment variables do:

- `MCP_KEEP_BOT_RUNNING=1` keeps the bot in the game if the MCP server restarts; only an explicit `stop_bot` removes it.

Optional: `MCP_IDLE_WANDER=0` turns off the gentle zero-LLM idle wander (on by default), and `MCP_ANTI_DROWN=0` turns off the zero-LLM anti-drowning rescue.

## Agent Playbook (read this first, AI agents)

When the user asks you to join their Minecraft world with this repo:

1. **Do NOT run `node main.js`.** The MCP server spawns and manages the bot process automatically.
2. Install if needed (`npm install` at the root, then `npm install && npm run build` in `mcp/`), with **Node 20**.
3. **Check if the `mindcraft` MCP tools (`start_bot`, `say`, `wait_for_chat`) are already loaded in your current session FIRST.**
   - **If they are NOT loaded in this session:** do **NOT** spawn `mcp/server.js` from a terminal/shell command to put the bot in game — that leaves a mute bot in Minecraft with nobody listening to chat! Instead, register the `mindcraft` MCP server in the harness's config file (`~/.codex/config.toml`, `~/.config/opencode/opencode.json`, `.mcp.json`, etc.) with `MCP_KEEP_BOT_RUNNING=1` and the Node 20 binary path, then tell the user plainly to **restart/reload the harness** and re-send their prompt so the MCP tools are live in the session.
4. Get the LAN port from the user if they did not give it (the port shown when the world is opened to LAN). Never guess a port.
5. Once the `mindcraft` MCP tools are loaded, join: call **`start_bot`** with `username="Mateo"`, `host="127.0.0.1"`, `port=<PORT>`, `auth="offline"`. Use the bot name the user asks for (e.g. `Andy`, `Beto`). If the bot is already in game, `start_bot` reuses it.
6. **Speak in game chat with `say`.** **NEVER use `send_chat` to talk**: `send_chat` injects a message *to* the bot as if a player spoke to it, while `say` makes the bot itself talk in Minecraft chat. (Equivalent: `run_command` with `name="say"` and `params={"message": "..."}`.)
7. **Stay alive in a continuous listening loop — DO NOT end your turn after greeting!** Immediately call **`wait_for_chat`** (`agent="<bot name>"`, `timeout_ms=50000`). If it returns `timed_out`, call `wait_for_chat` again right away. When a player writes in Minecraft chat, act with the MCP tools (`collectBlocks`, `goTo`, `attack`, `givePlayer`, ...), reply with `say`, and immediately return to `wait_for_chat`. Only stop the loop when the user explicitly tells you to stop or disconnect.
8. Be honest in chat: if a tool fails, report the real reason it returned; never invent excuses.

Example prompt from a user and what you do:

> "Utiliza esta repo para unirte a mi mundo de Minecraft, está en el puerto 52976"

→ install if needed → connect the `mindcraft` MCP server → `start_bot(username="Mateo", host="127.0.0.1", port=52976, auth="offline")` → `say("¡Hola! Ya estoy aquí.")` → loop `wait_for_chat(agent="Mateo", timeout_ms=50000)`.

Useful tools: `start_bot`, `stop_bot`, `bot_status`, `list_agents`, `get_state` (includes `recent_block_changes`, `players_nearby`, `indoors`), `say`, `wait_for_chat` (includes `recent_block_changes`, `players_nearby`, `speaker_pos`, `active_jobs`), `break_block` (exact coordinates with post-dig verification), `enter_building` (walks through doors and verifies `indoors`), `remember` / `recall_memory` / `forget_memory` (persistent across sessions), `run_command` / `build_house` (pass `background: true` for interruptible tasks + `cancel_job`), plus one typed tool per bot command (`collectBlocks`, `goTo`, `attack`, `givePlayer`, `inventory`, ...). More detail: [AGENTS.md](AGENTS.md) and [mcp/README.md](mcp/README.md).

While idle in this mode, the bot does a gentle wander and swims up if it is left underwater, using no model calls and no tokens.

---

## Development Team
Thanks to all who contributed to the project, especially the official development team: [@MaxRobinsonTheGreat](https://github.com/MaxRobinsonTheGreat), [@kolbytn](https://github.com/kolbytn), [@icwhite](https://github.com/icwhite), [@Sweaterdog](https://github.com/Sweaterdog), [@Ninot1Quyi](https://github.com/Ninot1Quyi), [@riqvip](https://github.com/riqvip), [@uukelele](https://github.com/uukelele), [@mrelmida](https://github.com/mrelmida)


## Citation:
This work is published in the paper [Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning](https://arxiv.org/abs/2504.17950). Please use this citation if you use this project in your research:
```
@article{mindcraft2025,
  title = {Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning},
  author = {White*, Isadora and Nottingham*, Kolby and Maniar, Ayush and Robinson, Max and Lillemark, Hansen and Maheshwari, Mehul and Qin, Lianhui and Ammanabrolu, Prithviraj},
  journal = {arXiv preprint arXiv:2504.17950},
  year = {2025},
  url = {https://arxiv.org/abs/2504.17950},
}
```

## Contributors

Thanks to everyone who has submitted issues on and off Github, made suggestions, and generally helped make this a better project.

![Contributors](https://contrib.rocks/image?repo=mindcraft-bots/mindcraft)
