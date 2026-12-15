# MindCraft MCP server (no API keys)

Drive a MindCraft Minecraft bot from any MCP host agent — Claude Code, OpenCode, Cursor, … —
with native, schema-validated tool calls. The agent **is** the brain; the bot runs the
keyless `mock` model and never needs `keys.json` or any provider API key.

Everything lives in this `mcp/` folder. No existing MindCraft files are modified: the server
talks to the MindServer over its existing socket.io API and imports the command specs read-only.

## Prerequisites

- Minecraft Java Edition, with a world **open to LAN** (`Esc → Open to LAN`; it prints an
  address like `192.168.1.42:55916`)
- Node.js (same version as MindCraft itself)
- One-time install of this folder's dependencies:

```powershell
npm --prefix mcp install
```

You do **not** need to start `node main.js` yourself, and you do not need any API keys.

## Connect an agent

**Claude Code** (from the MindCraft repo root, adjusting the absolute path):

```powershell
claude mcp add mindcraft -- node C:\path\to\mindcraft\mcp\server.js
```

**OpenCode** (`opencode.json`):

```json
{
  "mcp": {
    "mindcraft": {
      "type": "local",
      "command": ["node", "C:\\path\\to\\mindcraft\\mcp\\server.js"],
      "enabled": true
    }
  }
}
```

Any other MCP host: launch `node server.js` in this folder over stdio.

Optional environment (set it in the host's MCP config if you prefer not to be asked):

| Variable | Meaning |
|---|---|
| `MINECRAFT_HOST`, `MINECRAFT_PORT` | LAN address to use automatically |
| `MINDCRAFT_USERNAME` | Bot name (3–16 chars). Default offline name is `andy`; required with Microsoft auth |
| `MINDSERVER_PORT` | MindServer port (default `8080`) |
| `MCP_KEEP_BOT_RUNNING=1` | Keep the spawned bot running when the MCP server exits (default: it is stopped) |

## Use it

Just talk to your agent:

> start a bot and collect 10 oak logs, then craft planks

1. The agent calls `start_bot`. If it doesn't know your LAN address, the server **asks**
   (via a `needs_input` result the agent relays to you) — it never guesses an address or
   port. Answer with the `host:port` from the "Open to LAN" screen.
2. The server spawns `node main.js` with the keyless mock profile (or reuses a MindServer
   already running), waits for the bot in game, then offers one typed tool per bot command
   (`stats`, `inventory`, `collectBlocks`, `goTo`, `craftRecipe`, `fillBlocks`, …) generated
   from the bot's own command specs, plus `run_command` as a generic fallback.
3. Your agent calls those tools natively — parameters are validated by schema on the way
   in and by MindCraft's own `buildCommand` on the bot side. No command strings are parsed
   anywhere on this path.
4. `stop_bot` stops the bot (and the process, if this server spawned it).

Tools: `start_bot`, `bot_status`, `stop_bot`, `list_agents`, `get_state`, `get_history`,
`send_chat`, `set_mode`, `run_command`, and the generated per-command tools.

Notes:

- Long actions block their tool call until they finish in game (collecting, smelting).
  `stop` is its own tool, so another call can interrupt them in parallel clients.
- With the mock model the bot won't chat back on its own; its reflex modes (self-defense,
  auto-eat, item collecting, …) still run between tool calls, because modes are code, not model.
- `newAction` (bot writes and runs code) stays disabled unless `allow_insecure_coding` is on,
  exactly as in MindCraft itself.
- stdout of the server is reserved for MCP traffic; all logs go to stderr (or the spawn log file).

## Run it by hand

```powershell
node mcp\server.js
```

Then connect any MCP client to it over stdio.

## Tests

Tests came first and mirror the repo's own suites (`tests/unit`, `tests/agent`):

```powershell
npm --prefix mcp test
# unit + protocol tests: schema generation, LAN-address/username resolution
# (ask, don't guess), the bridge over a faked socket, and real MCP over stdio.
# No Minecraft, no keys.

node mcp\tests\agent\run.js --filter "collects"
# in-world parity tests: same platform, same assertions as tests/agent/agent.tests.js,
# driven through MCP instead of chat. Needs a LAN world with cheats on.
```

The in-world runner supports `--filter`, `--at`, `--y`, `--host`, `--port`, `--mindserver`,
`--logs`, like `tests/agent/run.js`.
