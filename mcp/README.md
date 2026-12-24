# MindCraft MCP Server

Keyless MCP server that lets any AI agent (**Codex**, **Claude Code**, **OpenCode**, **Cursor**, **Pi**, etc.) play Minecraft Java Edition through schema-validated native tool calls.

- **Zero API keys required:** the host agent is the brain; the bot runs MindCraft's keyless `mock` model.
- **Token-efficient by design:** dynamic scenario tool pruning, 0-token local blueprints, 0-token geometry reflexes, 3D flood-fill shelter inspection, and strictly on-demand camera screenshots.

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

Use `MCP_VISION=0` for **text-only harnesses** (e.g. OpenCode) to hide `take_screenshot` and save schema tokens. Leave `MCP_VISION` unset (default `1`) for **vision-capable harnesses** (e.g. Codex, Claude Code, Cursor).

### Codex (`~/.codex/config.toml`) — Vision-enabled
```toml
[mcp_servers.mindcraft]
command = "C:/Users/Desk/.local/node-v20.18.1-win-x64/node.exe"
args = ["C:/path/to/mindcraft/mcp/server.js"]

[mcp_servers.mindcraft.env]
MINDCRAFT_BRAIN = "0"
MCP_KEEP_BOT_RUNNING = "1"
```

### OpenCode (`opencode.json`) — Text-only (`MCP_VISION=0`)
```json
{
  "mcp": {
    "mindcraft": {
      "type": "local",
      "command": [
        "C:\\Users\\Desk\\.local\\node-v20.18.1-win-x64\\node.exe",
        "C:\\path\\to\\mindcraft\\mcp\\server.js"
      ],
      "enabled": true,
      "environment": {
        "MINDCRAFT_BRAIN": "0",
        "MCP_KEEP_BOT_RUNNING": "1",
        "MCP_VISION": "0"
      }
    }
  }
}
```

### Claude Code
```powershell
claude mcp add mindcraft -e MINDCRAFT_BRAIN=0 -e MCP_KEEP_BOT_RUNNING=1 -- C:\Users\Desk\.local\node-v20.18.1-win-x64\node.exe C:\path\to\mindcraft\mcp\server.js
```

### Cursor (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "mindcraft": {
      "command": "C:\\Users\\Desk\\.local\\node-v20.18.1-win-x64\\node.exe",
      "args": ["C:\\path\\to\\mindcraft\\mcp\\server.js"],
      "env": {
        "MINDCRAFT_BRAIN": "0",
        "MCP_KEEP_BOT_RUNNING": "1"
      }
    }
  }
}
```

---

## 3. AI Agent Playbook (Live Loop)

1. **Join:** Call `start_bot({ host: "127.0.0.1", port: <LAN_PORT>, username: "Mateo", auth: "offline" })` (or pass `lan_address: "host:port"`). Call with no args if the port is unknown — it returns a prompt to ask the user.
2. **Speak naturally:** Use **`say`** to talk in Minecraft chat like a real human player (brief, casual, mirroring the player's language — never narrating coordinates, phase numbers, or robotic status dumps). **NEVER use `send_chat`** to speak (it injects a message *to* the bot as if a player spoke).
3. **Loop on `wait_for_chat`:** Immediately call `wait_for_chat({ agent, timeout_ms: 50000 })` and keep looping until the user asks to stop:
   - **Player message:** Execute with MCP tools, reply with `say`, return to `wait_for_chat`.
   - **`woken_by_event: true`:** Wakes in ~50–200 ms on `hurt`, `bot_died`, `respawn`, `bot_disconnected`, or `bot_restarted` with a compact emergency payload (~220 chars). Scenario auto-switches to `combat` on `hurt`/`bot_died`. React immediately (evade, equip weapon, recover, or shelter).
   - **`timed_out: true`:** Check `idle_hint` (`unfinished_plan`, `needs_recovery`, `night_outdoors`, or `free_to_propose_activity`). Act proactively or resume `wait_for_chat`.

---

## 4. Dynamic Scenario System

`ScenarioManager` (`mcp/src/server/scenarios.ts`) dynamically enables/disables tool groups via `sendToolListChanged()` so the LLM only pays for relevant tool schemas:

| Scenario | Core | Combat | Building | Vision (`take_screenshot`) | Dynamic MindCraft Commands |
|---|---|---|---|---|---|
| **`general`** (default) | On | On | On | On (unless `MCP_VISION=0`) | 5 essentials (`say`, `goTo`, `collectBlocks`, `craftRecipe`, `givePlayer`) |
| **`building`** | On | Off | On | On (unless `MCP_VISION=0`) | 7 building essentials (`say`, `goTo`, `collectBlocks`, `craftRecipe`, `smeltItem`, `placeBlockAt`, `givePlayer`) |
| **`combat`** (auto on `hurt`/`bot_died`) | On | On | **Off** | **Off** | 6 combat essentials (`say`, `goTo`, `follow`, `attack`, `consume`, `equip`) |

- **Automatic switch:** `hurt` / `bot_died` triggers `combat` immediately (~48% fewer schema tokens). Once `wait_for_chat` returns without an urgent event, the server returns to `general` automatically.
- **Manual switch:** Call `set_scenario({ scenario: "general" | "combat" | "building" })`.

---

## 5. Core Subsystems

| Subsystem | Tools | How It Works |
|---|---|---|
| **Persistent Blueprints** | `save_plan`, `execute_plan`, `list_plans`, `cancel_job` | Stores multi-block builds/excavations on disk and runs them strictly bottom-up at **0 LLM tokens**. Gates upper layers if a lower layer fails (`status: "partial"`, `stopped_at_y`, `missing_materials`), never hallucinates completion, and resumes cleanly. |
| **Multi-Bot Swarm** | `batch_actions`, `start_bot` (`username`/`agent`) | Executes 2–16 per-bot actions concurrently in a single MCP tool call with zero idle gaps. Rare MindCraft commands remain accessible via `run_command` or `batch_actions`. |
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
            ├── scenarios.ts                 (ScenarioManager: general/combat/building)
            └── tools/
                 ├── context.ts              (shared helpers: ok/err/safe/agentParam)
                 ├── lifecycle.ts            (start_bot, bot_status, stop_*, set_mode, set_scenario, jobs)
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
| `MINDCRAFT_BRAIN` | unset | Set `0` for agent-agnostic MCP mode (disables built-in brain; recommended). |
| `MCP_KEEP_BOT_RUNNING` | `0` | Set `1` to keep the spawned bot in-game when the MCP server exits. |
| `MCP_VISION` | `1` | Set `0` for text-only harnesses (hides `take_screenshot`). |
| `MCP_IDLE_WANDER` | `1` | Set `0` to disable zero-LLM idle wander. |
| `MCP_ANTI_DROWN` | `1` | Set `0` to disable zero-LLM underwater rescue. |
| `MINECRAFT_HOST` / `MINECRAFT_PORT` | unset | Optional default LAN host/port (note: LAN port changes each time you re-open to LAN). |
| `MINDCRAFT_USERNAME` | `andy` | Default bot username (3–16 chars). |
| `MINDCRAFT_NODE_EXE` | auto | Explicit Node 20 `node.exe` path for spawning the bot. |
| `MINDSERVER_PORT` | `8080` | Local MindServer socket.io port. |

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
- `mcp/src/swarm/blackboard.ts`, `dag.ts`, `depot.ts` — Non-chat swarm Blackboard with 3D spatial locks, DAG task scheduler, and Depot Chest logistics (`swarm_orchestrate`, `swarm_depot`).
- `mcp/src/perception/structural_verifier.ts` — Deterministic 3D structural verifier (`verify_structure`).
- `mcp/src/memory/hdkg.ts`, `agentic_cache.ts` — CoALA procedural tier with Hierarchical Directed Knowledge Graph and verified plan cache.
- `mcp/src/bridge/human_polish.ts` — Language-agnostic gaze target selector, idle micro-shifts, and structural outgoing chat cadence guard.
