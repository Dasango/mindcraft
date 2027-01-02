# Voice play

Talk to Mateo using the voice feature of an assistant you already use. This folder contains only instructions: the assistant provides the voice, and it controls Mateo through the existing [MCP server](../mcp/README.md). No additional API key or voice interface is needed.

## Before you start

Use **Node 20 LTS** (verified on v20.18.1). Make sure Node 20 is first on `PATH` for the assistant app, then check with `node --version`. Desktop apps may inherit a different `PATH` from your terminal; restart the app after changing it. If the app cannot find Node 20, replace `node` in a personal, uncommitted configuration with the full path to your Node 20 executable.

From the repository root, install and build first (in Windows PowerShell, run these as separate commands if `&&` is not supported):

```bash
npm install
cd mcp && npm install && npm run build
cd ..
```

The repository includes ready-made MCP configurations:

- Claude Code: [`.mcp.json`](../.mcp.json)
- Codex: [`.codex/config.toml`](../.codex/config.toml)

Both run `node mcp/server.js` over stdio with `MCP_KEEP_BOT_RUNNING=1`. The path is relative to the repository root, so open that root folder as your project rather than `mcp/` or a subfolder. Codex starts the server in the task's working directory when no `cwd` is set in this configuration. Claude Code starts project servers from the session's project; opening the repository root gives it the same starting directory.

Open your Minecraft world to LAN and keep the port handy, or ask Mateo to join an already-running local world. Use one assistant to control the bot at a time. If another session or the local bridge already controls Mateo, reuse that connection instead of starting another one.

## ChatGPT desktop app: voice on a local Codex task

Requires ChatGPT Plus, Pro, Business, Edu, or Enterprise. Availability can depend on rollout and workspace settings.

1. Trust the project when prompted so Codex loads [`.codex/config.toml`](../.codex/config.toml). Alternatively, open ChatGPT desktop **Settings → MCP servers → Add server**, name it `mindcraft`, choose **STDIO**, and enter `node` as the command, the full path to `<repo>/mcp/server.js` as its argument, and `MCP_KEEP_BOT_RUNNING=1` as an environment variable. You can also add it from the command line:
   ```bash
   codex mcp add mindcraft --env MCP_KEEP_BOT_RUNNING=1 -- node "<repo>/mcp/server.js"
   ```
   Use only one of these methods unless you need to override the project configuration.
2. Open the repository root as a **local Codex task** on the computer running Minecraft.
3. Select **Start voice chat**, or use `/voice` where available, and allow microphone access. If this is a new voice chat, the button may be labeled **Start new voice chat**.

Voice uses the Codex task to carry out requests, and that task has access to its MCP tools. The docs imply, but do not explicitly confirm, that MCP tools work during a voice call. Test this first by asking "Check whether the Mindcraft tools are connected" or asking for Mateo's status before joining a world.

## Claude Desktop: voice call in a local Claude Code session (beta)

Requires a plan that offers Claude voice calls, such as Pro or higher; the docs list Pro, Max, Ultra, and Team.

1. Use the project's [`.mcp.json`](../.mcp.json) and approve the `mindcraft` server when prompted. Alternatively, run this from the repository root to register it privately for the project:
   ```bash
   claude mcp add mindcraft -e MCP_KEEP_BOT_RUNNING=1 -- node "<repo>/mcp/server.js"
   ```
2. In Claude Desktop, open a **local** Claude Code session on the repository root. Cloud sessions run elsewhere and cannot reach your local Minecraft world or bot.
3. Click **Talk to Claude** in the prompt box. Answer any permission prompts on screen, and click **End call** to hang up.

Claude passes voice requests to the session. MCP use during the call is implied by the docs; test it first with a status check.

## Grok Bot

Ask Grok Bot to join your Minecraft world and play with Mateo, then start a call with Grok Bot in the app. While you talk, Grok Bot controls the bot on your computer through the MCP tools, or through the local HTTP-to-MCP bridge described in [mcp/README.md](../mcp/README.md). Keep that bridge local to your computer.

## Optional and limited options

| Option | Limitations |
|---|---|
| Codex CLI `/voice` | Experimental. Prefer the desktop app. |
| Claude Code CLI `/voice` | Dictation only: it turns your speech into text and does not give spoken replies. |
| Normal ChatGPT or Claude voice chat | Would need a public, authenticated Streamable HTTP `/mcp` endpoint and a tunnel. This repository does not provide that yet. **Never tunnel the local bridge on port 8765.** |
| ElevenLabs Agents | Needs an ElevenLabs account and a tunnel to an authenticated MCP endpoint. Not the default setup. |

## How to behave on a voice call

Instructions for the assistant: when the player opens this repository to play, offer to join their world and to hop on a voice call. Do not start a bot until the player asks.

- **Talk like a friend on a Discord call.** Use short, casual sentences. Speak English by default unless the player speaks another language. Avoid reading out tool output, lists, or coordinates.
- **Acknowledge immediately.** Answer before doing tool calls, for example "Sure, coming over," and let the player interrupt you or change plans.
- **Load skills before acting.** After joining with `start_bot`, call `load_skill` **before** using movement or mining tools. The initial tool list is small. Use `load_skill({ "skill": "exploration" })` for movement and `stay`, and `load_skill({ "skill": "gathering" })` for `collectBlocks` and crafting. Add `inventory` or `building` when needed. To make everything available for the call, use `load_skill({ "skill": "all" })`. Then refresh the tool list and confirm that `goTo`, `collectBlocks`, `stay`, and the other needed tools are visible. Reload skills if a tool disappears, for example after combat switches the toolset.
- **Run long actions in the background and say so.** Tell the player it will take a moment, then pass `background: true`. For example, `run_command({ "agent": "Mateo", "name": "collectBlocks", "params": { "type": "cobblestone", "num": 20 }, "background": true })`. Keep talking while Mateo works.
- **Use `stay` as a background action.** After loading `exploration`, call `run_command({ "agent": "Mateo", "name": "stay", "params": { "seconds": -1 }, "background": true })` so the conversation is never blocked. If the player asks Mateo to come over and then stay, finish the movement first and only then run `stay`. If the player says stop, call `stop` immediately.
- **Check status without consuming chat.** Use `bot_status`, `get_state`, `job_status`, and `get_events`. Over the local bridge, `GET http://127.0.0.1:8765/health` and `GET http://127.0.0.1:8765/events?agent=Mateo` are also read-only.
- **Speak up about danger and events.** Tell the player briefly when Mateo is hurt, in danger, finds something useful, finishes a task, gets stuck, or disconnects. Call out danger right away.
- **Keep one listener per bot.** There must be only one `wait_for_chat` loop for each bot. If a dedicated in-game agent already listens, the voice assistant must not call `wait_for_chat`; relay spoken requests to that agent or coordinate with it so only one agent controls Mateo. If the voice assistant is itself the only controller, it can run the single loop, but it must not block the conversation on it.
- **Check results.** Confirm completion with inventory or state before saying a task is done. If the bot disconnects, keep the conversation going, tell the player, and check `bot_status` instead of starting a second bot.
- When the player asks to end the game, call `stop_bot`. Hanging up a call does not necessarily stop the bot, so ask whether to stop it if that is unclear.

## Troubleshooting

- **The MCP server does not start:** Build `mcp/` first, check that the app uses Node 20, and reopen the repository root.
- **The relative path still fails:** Codex only loads project configuration for trusted projects. Claude Code asks you to approve project servers. Some app versions may launch MCP servers from another directory. As a local workaround, register the server in your personal assistant settings with the full path to `<repo>/mcp/server.js`, and use the same server name carefully to avoid conflicting entries.
- **Only a few tools appear:** The server starts with a core set. Call `load_skill` as described above and refresh the tools.

## Sources

- [ChatGPT and Codex voice](https://learn.chatgpt.com/docs/features/voice.md)
- [ChatGPT and Codex MCP servers](https://learn.chatgpt.com/docs/extend/mcp.md)
- [Claude Desktop voice calls](https://code.claude.com/docs/en/desktop#talk-to-claude-in-a-voice-call)
- [Claude Code MCP servers](https://docs.claude.com/en/docs/claude-code/mcp)
