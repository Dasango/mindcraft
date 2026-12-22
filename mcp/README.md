# MindCraft MCP server (no API keys)

Drive a MindCraft Minecraft bot from any MCP host agent — Claude Code, OpenCode, Cursor, … —
with native, schema-validated tool calls. The agent **is** the brain; the bot runs the
keyless `mock` model and never needs `keys.json` or any provider API key.

Everything lives in this `mcp/` folder. The server talks to the MindServer over its existing
socket.io API and imports the command specs read-only.

## ⚠️ The one requirement that bites: Node 20, exactly

MindCraft's native deps (`gl`, `canvas`) are built for **Node 20** (`NODE_MODULE_VERSION 115`).

- Under Node 22/24 they crash at startup and Node **masks** the real cause as
  `Error [ERR_INTERNAL_ASSERTION]: This is caused by either a bug in Node.js …`
  (you will also see `Agent process exited with code 1`). This is not a Node bug — it is the
  wrong Node.
- Your system `node` may well be v24. That is fine for everything else; **this MCP server and
  the bot it spawns must run under Node 20** (v20.18.1 is the version verified on Windows).

Two ways to satisfy this:

1. Point your MCP host config at a Node 20 `node.exe` (installer or portable zip), **or**
2. Launch with any Node and set `MINDCRAFT_NODE_EXE` to a Node 20 `node.exe` — the bridge then
   spawns the bot with it. As a fallback on Windows it automatically uses
   `%USERPROFILE%\.local\node-v20.18.1-win-x64\node.exe` when present.

> Code changes to `mcp/` (or to the bot's spawn/chat code) take effect only after you
> **restart the MCP server** — in OpenCode, start a new session. Registering the MCP server
> in the config also requires that same restart before its tools appear.

## Prerequisites

- Minecraft **Java Edition**, with a world **open to LAN** (see the timed steps below) and
  cheats on if you want `/fill`-based building.
- Node.js **20.18.1** for this server (above) — the version on your `PATH` does not count
  unless it is 20.x.
- One-time install of this folder's dependencies:

```powershell
npm --prefix mcp install
```

You do **not** need to start `node main.js` yourself, and you do not need any API keys.

## Connect an agent

**OpenCode** (`opencode.json`) — note the absolute Node 20 path and the optional env block.
With `MINECRAFT_HOST`/`MINECRAFT_PORT` set, `start_bot` needs no arguments (but the port
changes every time you re-open to LAN — update it, see below):

```json
{
  "mcp": {
    "mindcraft": {
      "type": "local",
      "command": ["C:\\path\\to\\node-v20.18.1-win-x64\\node.exe",
                  "C:\\path\\to\\mindcraft\\mcp\\server.js"],
      "enabled": true,
      "environment": {
        "MINECRAFT_HOST": "127.0.0.1",
        "MINECRAFT_PORT": "55916"
      }
    }
  }
}
```

**Claude Code** (from the MindCraft repo root, adjusting the absolute paths):

```powershell
claude mcp add mindcraft -- C:\path\to\node-v20.18.1-win-x64\node.exe C:\path\to\mindcraft\mcp\server.js
```

Any other MCP host: launch that same Node 20 `node.exe …\mcp\server.js` over stdio.

Optional environment (set it in the host's MCP config):

| Variable | Meaning |
|---|---|
| `MINECRAFT_HOST`, `MINECRAFT_PORT` | LAN address to use automatically |
| `MINDCRAFT_USERNAME` | Bot name (3–16 chars). Default offline name is `andy`; required with Microsoft auth |
| `MINDCRAFT_NODE_EXE` | Node 20 `node.exe` used to spawn the bot when the MCP server itself runs another Node |
| `MINDSERVER_PORT` | MindServer port (default `8080`) |
| `MCP_KEEP_BOT_RUNNING=1` | Keep the spawned bot running when the MCP server exits (default: it is stopped) |

## Start the bot — the timed path (target: well under 1 minute)

1. **Open the world to LAN.** In Minecraft: `Esc → Open to LAN… → Start LAN World`.
   The game shows an address like `192.168.1.42:55916`. **That port changes every time you
   re-open to LAN** — never reuse yesterday's silently. On the same machine,
   `127.0.0.1:<port>` also works for the bot login.
   (Optional sanity check in PowerShell that Java is really listening:
   `netstat -ano -p TCP | Select-String (Get-Process javaw).Id` should show a LISTENING line
   with the port you were given.)
2. **Call `start_bot`** with that exact `lan_address` (`host:port`) — or with no arguments if
   `MINECRAFT_HOST`/`MINECRAFT_PORT` above already match the current port.
   - The server has **no address to guess**: with no address configured it returns a question
     for you to relay instead of inventing a port. That reply is instant — it is not a hang.
   - A healthy spawn reaches *in game* in roughly **10–30 s** (agent init + login).
   - A **wrong or closed port now fails fast in seconds** with a plain
     `…could not reach Minecraft at <host>:<port> (connection refused…)` error, instead of
     burning the full 90 s spawn timeout (which used to outlive the MCP host's own ~60 s
     request timeout and surface as a bare `Request timed out`).
3. **Ask for `bot_status` / `get_state`.** `bot_status` also carries `child_info.log_path`
   for the spawned bot (e.g. `%TEMP%\mindcraft-mcp-XXXXXX\main.log`) — that log is the first
   place to look when anything above misbehaves; read its tail.
4. **Act** with the native tools (`stats`, `collectBlocks`, `fillBlocks`, …) or `run_command`. For multi-block building or excavation, use `save_plan` + `execute_plan` so the server runs the full blueprint locally with 0 LLM tokens instead of calling `placeBlockAt` one block at a time.
5. **`stop_bot`** when done. By default stopping the MCP server also stops a bot it spawned
   (set `MCP_KEEP_BOT_RUNNING=1` to keep it).

## Use it

Just talk to your agent:

> start a bot and collect 10 oak logs, then craft planks

1. The agent calls `start_bot` (address rules above). The server spawns `node main.js` with
   the keyless mock profile — or reuses a MindServer already running — waits (with the
   fail-fast above) for the bot in game, then offers one typed tool per bot command generated
   from the bot's own command specs, plus `run_command` as a generic fallback.
2. Parameters are validated by schema on the way in and by MindCraft's own `buildCommand` on
   the bot side. No command strings are parsed anywhere on this path.
3. `start_bot`, `bot_status`, `stop_bot`, `list_agents`, `get_state`, `get_history`,
   `send_chat`, `set_mode`, `run_command`, and the generated per-command tools.

Notes:

- **Long actions block their tool call** until they finish in game (collecting, smelting).
  `run_command` (and the per-command tools) now default to a **55 s** wait and then return a
  named timeout error — the action keeps running in game; follow up with
  `bot_status`/`get_state` instead of staring at a hung call. Pass `timeout_ms` to
  `run_command` to change the bound (`0` = wait indefinitely, but the MCP host may time out
  first). `stop` is its own tool, so another call can interrupt in parallel clients.
- **In-game chat → MCP:** what players type and what the bot prints now lands in
  `bot_status.recent_bot_output` (the bridge captures the MindServer's `bot-output`
  rebroadcast). Poll it if you are waiting for a player message. What it still will **not** do:
  make the mock-model bot chat back on its own — its reflex modes (self-defense, auto-eat,
  item collecting, …) still run between tool calls, because modes are code, not model.
  To talk to the bot, use the `send_chat` tool or the command tools.
- **Game-chat spam from MCP builds:** commands issued by the MCP host no longer announce
  `*MCP used fillBlocks*` or echo their result into open game chat. One source remains and is
  Minecraft itself: the `/fill` success feedback (`[andy: Successfully filled N block(s)]`)
  is server feedback to the executing player and still appears in game chat.
- **Console focus:** the bot/agent/taskkill processes are spawned with `windowsHide`, so
  agent (re)starts should no longer pop a `node.exe` console to the front over Minecraft.
  If you still see one, your MCP server process is an older build — restart it (above).
- `newAction` (bot writes and runs code) stays disabled unless `allow_insecure_coding` is on,
  exactly as in MindCraft itself.
- stdout of the server is reserved for MCP traffic; all logs go to stderr (or the spawn log file).

## Troubleshooting — symptom → cause → fix

| What you see | Cause | Fix |
|---|---|---|
| `ERR_INTERNAL_ASSERTION … Node.js v24.x` in the bot log; `Agent process exited with code 1` | MCP/bot launched under Node 22/24; native deps need Node 20 (ABI 115) | Launch the MCP server with Node 20.18.1, or set `MINDCRAFT_NODE_EXE` (see top). The bridge now also names this cause in the `start_bot` error instead of the raw assertion |
| `connect ECONNREFUSED 127.0.0.1:<port>` / `could not reach Minecraft at …` | World not open to LAN, or the port changed since you copied it | `Esc → Open to LAN` again, copy the **new** port, call `start_bot` with it. Fails in seconds now — re-checking is cheap |
| `MCP error -32001: Request timed out` on `start_bot` | Spawn still starting past the host's ~60 s request timeout, or an old server build waiting out the full 90 s on a dead port | Restart the MCP server (new session) to pick up fail-fast; check `child_info.log_path` tail. A correct LAN address joins in ~10–30 s |
| `No agent is registered… Call start_bot first` from `get_state` | No bot running — **or** (fixed) a fresh MCP instance that had not connected yet | Call `start_bot` first, then `get_state`. A second MCP instance against a live bot now connects and resolves the agent itself |
| `Mock model has no rule for: <player>: …` then `no response` in the bot log | By design: the keyless mock model never answers chat | Use `send_chat`/command tools to drive the bot; read player messages in `bot_status.recent_bot_output` |
| Tool call sits in “thinking…” for 30 s+ | Long in-game action (collect/craft/build) blocking its call | Expected; bounded at 55 s by default now. Follow up with `bot_status`/`get_state`; interrupt with `stop` |
| Agent died when the LAN world closed (`socketclosed` → `exited too quickly and will not be restarted`) | Changing/closing the LAN server mid-restart; the agent gives up after a <10 s failed relogin | Re-open the world to LAN (new port!) and call `start_bot` again — that is the recovery path, there is no silent retry to guess a new port from |
| Black `node.exe` window steals focus over Minecraft on (re)start | Old build spawning the agent without `windowsHide` | Restart the MCP server on the current code; bot/agent spawns are hidden |
| Bot joins and leaves the game seconds later (`andy left the game` in the Minecraft log) | The MCP server process exited or was restarted by the host (session change, config reload, host-side timeout kill) and its shutdown stops the bot it spawned (`stop_bot` on exit is the default) | Keep the session/MCP server alive while the bot plays, or set `MCP_KEEP_BOT_RUNNING=1` in the MCP config `environment` so only an explicit `stop_bot` ends it. If the bot left exactly when a tool call hit the host timeout, that restart is the likely trigger — check the log path times in `bot_status.child_info` |

## Run it by hand

```powershell
& C:\path\to\node-v20.18.1-win-x64\node.exe mcp\server.js
```

Then connect any MCP client to it over stdio.

## Tests

Tests came first and mirror the repo's own suites (`tests/unit`, `tests/agent`).
Run them with the **Node 20** binary (the suite loads MindCraft's native deps):

```powershell
& C:\path\to\node-v20.18.1-win-x64\node.exe --test mcp\tests\unit\mcp.test.js mcp\tests\unit\mcp_protocol.test.js
# unit + protocol tests: schema generation, LAN-address/username resolution
# (ask, don't guess), the bridge over a faked socket (incl. Node-20 selection,
# spawn fail-fast, bot-output capture, command timeouts), and real MCP over stdio.
# No Minecraft, no keys.

& C:\path\to\node-v20.18.1-win-x64\node.exe mcp\tests\agent\run.js --filter "collects"
# in-world parity tests: same platform, same assertions as tests/agent/agent.tests.js,
# driven through MCP instead of chat. Needs a LAN world with cheats on.
```

The in-world runner supports `--filter`, `--at`, `--y`, `--host`, `--port`, `--mindserver`,
`--logs`, like `tests/agent/run.js`.
