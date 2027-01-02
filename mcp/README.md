# MindCraft MCP Server

MCP server that lets any AI agent (**Codex**, **Claude Code**, **OpenCode**, **Cursor**, **Pi**, etc.) play Minecraft Java Edition through schema-validated native tool calls.

- **Host agent as the brain:** the bot runs MindCraft's `mock` model internally.
- **Token-efficient by design:** lightweight core + on-demand `load_skill` packs (see `mcp/TOOLS_MAP.md`), 0-token local blueprints, 0-token geometry reflexes, deterministic stall/action-end watchdog, 3D flood-fill shelter inspection, and strictly on-demand camera screenshots.

- **Voice play:** To play by talking to Mateo, see [voice/README.md](../voice/README.md).
  It explains how to use the voice features of ChatGPT/Codex, Claude, or Grok Bot without another API key.

---

## 1. Quick Start (Node 20 LTS Required)

> **Hard requirement:** MindCraft's native dependencies (`gl`, `canvas`) require **Node 20 LTS** (`NODE_MODULE_VERSION 115`, verified on `v20.18.1`). Node 22/24 crashes at startup with `ERR_INTERNAL_ASSERTION`.

```powershell
npm install
npm --prefix mcp install
npm --prefix mcp run build
```

Do **not** run `node main.js` manually. The MCP server spawns and manages the bot process automatically (or attaches to an already-running MindServer).

---

## 2. Harness Configuration

Ready-made project configs are in [`.mcp.json`](../.mcp.json) for Claude Code and [`.codex/config.toml`](../.codex/config.toml) for Codex. First run `cd mcp && npm install && npm run build`, then return to the repository root and open that root in your assistant. Both configs use the relative path `mcp/server.js`.

Put Node 20 LTS first on `PATH` and replace `<repo>` in the examples below with the full path to your checkout. If Node 20 is not the default `node`, use the full path to your Node 20 executable instead.

Use `MCP_VISION=0` for **text-only harnesses** (e.g. OpenCode) to hide `take_screenshot` and save schema tokens. Leave `MCP_VISION` unset (default `1`) for **vision-capable harnesses** (e.g. Codex, Claude Code, Cursor).

### Codex (`~/.codex/config.toml`) — Vision-enabled
```toml
[mcp_servers.mindcraft]
command = "node"
args = ["<repo>/mcp/server.js"]

[mcp_servers.mindcraft.env]
MCP_KEEP_BOT_RUNNING = "1"
```

### OpenCode (`opencode.json`) — Text-only (`MCP_VISION=0`)
```json
{
  "mcp": {
    "mindcraft": {
      "type": "local",
      "command": [
        "node",
        "<repo>/mcp/server.js"
      ],
      "enabled": true,
      "environment": {
        "MCP_KEEP_BOT_RUNNING": "1",
        "MCP_VISION": "0"
      }
    }
  }
}
```

### Claude Code
```powershell
claude mcp add mindcraft -e MCP_KEEP_BOT_RUNNING=1 -- node "<repo>/mcp/server.js"
```

### Cursor (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "mindcraft": {
      "command": "node",
      "args": ["<repo>/mcp/server.js"],
      "env": {
        "MCP_KEEP_BOT_RUNNING": "1"
      }
    }
  }
}
```

---

## 3. AI Agent Playbook (Single-Agent Live Loop)

When David asks any assistant to join his Minecraft world, the main assistant sends **exactly one** dedicated subagent into the world to run Mateo in a persistent `wait_for_chat` loop. The main assistant stays free to chat with David and gives him the MindServer UI link right away (default: [http://localhost:8080](http://localhost:8080), or the configured `MINDSERVER_PORT`) so he can watch the bots. `start_bot` and `bot_status` return this link as `ui_url`; the HTTP bridge also prints it and exposes it at `GET /health`. The main assistant can read the health endpoint without consuming chat; it must never call `wait_for_chat` for the same bot.

### Watch the bots
MCP uses MindCraft's existing MindServer web UI on the same port as MindServer. It shows connected bots, live state, inventory, camera view, and conversation. Camera frames stream only while a browser is watching the dashboard. Messages typed into the dashboard are delivered to the dedicated MCP agent through `wait_for_chat`. The dashboard is available while the MCP-managed MindServer is running.

### Shell-Only Harnesses (Persistent HTTP-to-MCP Bridge)
If your agent reaches the PC through a shell rather than native stdio MCP, start **one** persistent bridge with Node 20.18.1 (keeps one stdio MCP connection alive with `MCP_KEEP_BOT_RUNNING=1`):

```powershell
node mcp/scripts/mcp-bridge.mjs --port 8765
```

Endpoints on `http://127.0.0.1:8765`:
- `GET /health` — bridge liveness, MindServer port, and `ui_url`
- `GET /tools` — currently enabled MCP tools and schemas
- `POST /call` — `{"name":"wait_for_chat","args":{"agent":"Mateo","timeout_ms":50000}}`
- `POST /shutdown` — clean shutdown of bridge and MCP client

### Live Loop
1. **Join:** Call `start_bot({ host: "127.0.0.1", port: <LAN_PORT>, username: "Mateo", auth: "offline" })` (or pass `lan_address: "host:port"`). Give David the returned `ui_url` right away.
2. **Speak naturally with `send_chat`:** `send_chat({ agent: "Mateo", message: "..." })` is in the core toolset, speaks publicly in Minecraft chat via `!say`, and **never interrupts** the bot's active movement or action. Speak English by default and switch language only when the player clearly writes in another language; keep replies brief and casual.
3. **Reply and act in ONE turn:** Use `batch_actions` to send a `send_chat` line and run `goTo` / `follow` / `collectBlocks` / `execute_plan` concurrently in one round trip. For any task taking more than a few seconds, send a quick casual heads-up via `send_chat` in the same turn (with `background: true` on long actions).
4. **First-try core call shapes:**
   - `goTo`: `{ agent: "Mateo", target: { player: "Name" }, closeness: 2 }` (also accepts `target: "Name"`, `{ block_loc: [x, y, z] }`, or `[x, y, z]`)
   - `follow`: `{ agent: "Mateo", target: { player: "Name" }, seconds: -1 }` (also accepts `target: "Name"`)
   - `putInChest` / `givePlayer`: `{ agent: "Mateo", items: { oak_log: 6 } }` (also accepts `item_name` + `num`)
5. **Loop on `wait_for_chat`:** Immediately call `wait_for_chat({ agent: "Mateo", timeout_ms: 50000 })` and keep looping until the user asks to stop (never leave Mateo in-game without an active listener):
   - **Player message:** Reply + act in one `batch_actions` call, then immediately return to `wait_for_chat`.
   - **`woken_by_event: true`:** Wakes immediately (~50 ms) on `hurt`, `bot_died`, `respawn`, `bot_disconnected`, `bot_restarted`, `action_finished`, or `stalled_idle`. Damage reflexes react automatically with 0 LLM tokens (island/edge-aware short-hop evade or armed counterattack).
   - **`timed_out: true`:** Check `idle_hint` (`unfinished_plan`, `needs_recovery`, `night_outdoors`, or `free_to_propose_activity`). Act proactively or resume `wait_for_chat`.

---

## 4. Progressive Skill Loading (`load_skill`)

`ScenarioManager` (`mcp/src/server/scenarios.ts`) dynamically enables/disables tool groups via `sendToolListChanged()` so the LLM only pays for relevant tool schemas:

| Scenario | Core | Combat | Building | Vision (`take_screenshot`) | Dynamic MindCraft Commands |
|---|---|---|---|---|---|
| **`general`** (default) | On | On | On | On (unless `MCP_VISION=0`) | 5 essentials (`say`, `goTo`, `collectBlocks`, `craftRecipe`, `givePlayer`) |
| **`building`** | On | Off | On | On (unless `MCP_VISION=0`) | 7 building essentials (`say`, `goTo`, `collectBlocks`, `craftRecipe`, `smeltItem`, `placeBlockAt`, `givePlayer`) |
| **`combat`** (auto on `hurt`/`bot_died`) | On | On | **Off** | **Off** | 6 combat essentials (`say`, `goTo`, `follow`, `attack`, `consume`, `equip`) |

- **Default Core:** Starts with a lightweight core (11 static + 3 dynamic movement tools) so chat turns use minimal context.
- **Always-Visible Menu:** `load_skill` lists all packs (`combat`, `building`, `gathering`, `inventory`, `exploration`, `all`, `core`) in its description so the agent never hallucinates missing tools.
- **Full Matrix:** See [`mcp/TOOLS_MAP.md`](./TOOLS_MAP.md) for every tool, its pack, and `send_chat` / `batch_actions` parallelism.

---

## 5. Core Subsystems

| Subsystem | Tools | How It Works |
|---|---|---|
| **Persistent Blueprints** | `save_plan`, `execute_plan`, `list_plans`, `cancel_job` | Stores multi-block builds/excavations on disk and runs them strictly bottom-up at **0 LLM tokens**. Gates upper layers if a lower layer fails (`status: "partial"`, `stopped_at_y`, `missing_materials`), never hallucinates completion, and resumes cleanly. |
| **Parallel Actions & Multi-Bot** | `batch_actions`, `send_chat`, `start_bot` | Executes `send_chat` + gameplay actions concurrently in one turn. Multiple bots remain 100% independent (each can run on its own MCP harness) and coordinate socially/decentralized. |
| **0-Token Survival Instincts** | Automatic (`bridge/survival_instincts.ts`) | Auto-crafts & equips basic tools from carried materials before bulk `collectBlocks`, auto-eats carried food when hunger drops (`<= 12`), verifies `craftRecipe` inventory deltas honestly, and surfaces compact `needs` in `get_state` only when triggered. |
| **3D Flood-Fill Shelter Check** | `inspect_shelter` | Shape-agnostic 3D BFS from interior air (0 LLM tokens). Works on L-shaped houses, caves, multi-level builds, and irregular roofs. Returns `enclosed`, `roof_holes`, `wall_openings`, `doors`, `lighting`. |
| **On-Demand Vision** | `take_screenshot` | Captures one compact first-person JPEG (~30 KB) via MindServer `capture-view`. Camera sleeps automatically after 10 s. Never attached to `get_state` or `wait_for_chat`. |
| **Spatial Honesty** | `get_state`, `wait_for_chat` | Includes `nearest_place` (`key`, `pos`, `distance`, `at_place`) computed from saved `place` memories. Always check `at_place` before claiming to be at home or another saved location. |
| **6-Tier TTL Memory** | `remember`, `recall_memory`, `forget_memory` | Persists per-bot facts in `mcp/data/bots/<name>.memory.json` across 6 TTL tiers: `permanent`, `month`, `day`, `hour`, `minute`, `ephemeral`. |
| **0-Token Geometry Reflexes** | Automatic (`bridge/reflexes.ts`) | Zero hardcoded mob names. Aerial threat (`from.y > pos.y + 2`) while outdoors → moves to nearest saved shelter or dry roofed cover (`no_dig: true`). Ground threat with low HP (`<= 8`) or repeated hits → water/lava-safe flee. |

---

## 6. Architecture Map

```text
MCP Host (Codex / Claude Code / OpenCode / Cursor)
  │  stdio (JSON-RPC)
  ▼
mcp/server.js ──▶ mcp/src/server/main.ts
                    │
                    ▼
           mcp/src/server/create.ts          (orchestrator)
            ├── scenarios.ts                 (ScenarioManager: core + load_skill packs)
            └── tools/
                 ├── context.ts              (shared helpers: ok/err/safe/agentParam)
                 ├── lifecycle.ts            (start_bot, bot_status, stop_*, set_mode, load_skill, jobs)
                 ├── perception.ts           (get_state, wait_for_chat, send_chat, take_screenshot, memory)
                 ├── memory.ts               (remember, recall_memory, forget_memory)
                 ├── building.ts             (save_plan, execute_plan, list_plans, inspect_shelter, break_block, enter_building)
                 ├── combat.ts               (equip_best_weapon, guard_player, flee_from)
                 └── commands.ts             (run_command + dynamic MindCraft command schemas)
                    │
                    ▼
           mcp/src/bridge/mindserver.ts      (MindServer socket.io facade, process & job manager)
            ├── lifecycle_events.ts          (LifecycleEventBuffer, urgent wakeup payload, idle_hint)
            ├── reflexes.ts                  (0-token geometry cover & water/lava-safe flee)
            ├── vision.ts                    (on-demand JPEG capture-view & file saving)
            ├── reflex_loop.ts               (0-LLM idle wander & anti-drowning loop)
            ├── events.ts                    (BotEventBus pub/sub)
            ├── helpers.ts                   (Node 20 resolution, param sanitization, inventory parsing)
            └── config.ts                    (env runtime config)
                    │
                    ├── mcp/src/builder/     (plans.ts, shelter.ts 3D flood-fill, house.ts)
                    ├── mcp/src/memory/      (6-tier TTL semantic/episodic/working memory)
                    ├── mcp/src/combat/      (weapon selection & combat helpers)
                    ├── mcp/src/live/        (log/chat/event/death parsers & flee math)
                    ├── mcp/src/world/       (rolling RecentBlockChanges buffer)
                    └── mcp/src/store/       (atomic per-bot JSON persistence)
```

---

## 7. Environment Variables

| Variable | Default | Meaning |
|---|---|---|
| `MCP_KEEP_BOT_RUNNING` | `0` | Set `1` to keep the spawned bot in-game when the MCP server exits. |
| `MCP_VISION` | `1` | Set `0` for text-only harnesses (hides `take_screenshot`). |
| `MCP_IDLE_WANDER` | `1` | Set `0` to disable zero-LLM idle wander. |
| `MCP_ANTI_DROWN` | `1` | Set `0` to disable zero-LLM underwater rescue. |
| `MINECRAFT_HOST` / `MINECRAFT_PORT` | unset | Optional default LAN host/port (note: LAN port changes each time you re-open to LAN). |
| `MINDCRAFT_USERNAME` | `andy` | Default bot username (3–16 chars). |
| `MINDCRAFT_NODE_EXE` | auto | Explicit Node 20 `node.exe` path for spawning the bot. |
| `MINDSERVER_PORT` | `8080` | Local MindServer socket.io port and web UI at `http://localhost:<port>`. |

---

## 8. Development & Tests

Run all commands from `mcp/` with **Node 20.18.1** first on `PATH`:

```powershell
npm run typecheck
npm run build
npm test
```
---

## 9. Dual-Brain Architecture Modules

- `mcp/src/brain/bt.ts`, `mcp/src/brain/goap.ts` — Deterministic System 1 Behavior Tree + GOAP prerequisite planner (`solve_goal`).
- `mcp/src/builder/dsl.ts`, `grounding.ts`, `scaffolding.ts` — Parametric 3D architectural DSL compiler, terrain grounding skirts, and ephemeral scaffold teardown (`build_architecture`).
- `mcp/src/bridge/watchdog.ts` — Deterministic Mineflayer physical-progress and action-end watchdog (System 1 unstuck recovery first, then `action_finished` / `stalled_idle` wake events).
- `mcp/src/bridge/profile_personality.ts` — Language-agnostic casual personality loader reading `profiles/<name>.json` into MCP instructions and `start_bot`.
- `mcp/src/perception/structural_verifier.ts` — Deterministic 3D structural verifier (`verify_structure`).
- `mcp/src/memory/hdkg.ts`, `agentic_cache.ts` — CoALA procedural tier with Hierarchical Directed Knowledge Graph and verified plan cache.
- `mcp/src/bridge/human_polish.ts` — Language-agnostic gaze target selector, idle micro-shifts, and structural outgoing chat cadence guard.
