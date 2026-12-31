# AGENTS.md — MindCraft MCP Playbook for AI Agents

## 1. Single-Agent Runbook (One Dedicated Agent Controls Mateo)

When asked to join a Minecraft world (e.g. *"Join my Minecraft world on port 52976"*):

**Required for every agent:** When David asks any assistant to join his Minecraft world, the main assistant sends **exactly one** dedicated subagent into the world to run Mateo in a persistent `wait_for_chat` loop. The main assistant stays free to chat with David and gives him the MindServer UI link right away (default: [http://localhost:8080](http://localhost:8080), or the configured `MINDSERVER_PORT`) so he can watch the bots. `start_bot` and `bot_status` return this link as `ui_url`; the HTTP bridge also prints it and exposes it at `GET /health`. The main assistant can read the health endpoint without consuming chat; it must never call `wait_for_chat` for the same bot.

1. **One dedicated in-game agent:** Spawn **exactly one** dedicated background subagent to drive Mateo in a persistent `wait_for_chat` loop until told to stop. The main assistant stays free to talk with David and edit code locally in `D:\git\learning_case\mindcraft`. Never attach a second listener to the same bot (calling `wait_for_chat` from two places steals unread messages).
2. **Never run `node main.js`** unless the user explicitly asks for legacy standalone MindCraft.
3. **Node 20 LTS only (`v20.18.1`, never Node 22/24):** prepend `C:\Users\Desk\.local\node-v20.18.1-win-x64` to `PATH`. Build with `cd mcp && npm install && npm run build`.
4. **Connection mode:**
   - **Native MCP harness** (Codex, Claude Code, OpenCode, Cursor, Pi): verify `start_bot`, `send_chat`, `wait_for_chat` are loaded via MCP config with `MCP_KEEP_BOT_RUNNING=1`.
   - **Shell-only harness** (reaches the Windows PC via shell only): start **one** persistent HTTP-to-MCP bridge in the background:
     ```powershell
     C:\Users\Desk\.local\node-v20.18.1-win-x64\node.exe D:\git\learning_case\mindcraft\mcp\scripts\mcp-bridge.mjs --port 8765
     ```
     Then call `POST http://127.0.0.1:8765/call` with `{"name":"<tool>","args":{...}}` on every loop turn (`GET /health`, `GET /tools`, `POST /shutdown`). Never spawn a one-off `mcp/server.js` per command.
5. **Join:** Call `start_bot({ username: "Mateo", host: "127.0.0.1", port: <PORT>, auth: "offline" })`. The result includes `ui_url`; make sure David has received that link.
6. **Run the live loop until told to stop:** Greet with `send_chat`, then immediately loop on `wait_for_chat({ agent: "Mateo", timeout_ms: 50000 })`. **Never end your turn or leave Mateo in-game without an active `wait_for_chat` listener.** On disconnect request, call `stop_bot` and (if using the bridge) `POST /shutdown`.

### Exact First-Try Call Shapes (Core Tools)
- **Speak (public chat, non-interrupting):** `send_chat({ agent: "Mateo", message: "..." })`
- **Reply + Act in ONE round trip (preferred):**
  ```json
  {
    "actions": [
      { "agent": "Mateo", "command": "send_chat", "params": { "message": "..." } },
      { "agent": "Mateo", "command": "goTo", "params": { "target": { "player": "Alejo28mil" }, "closeness": 2 } }
    ]
  }
  ```
- **Move:** `goTo({ agent: "Mateo", target: { player: "Alejo28mil" }, closeness: 2 })` (also accepts player name string `"Alejo28mil"`, `{ block_loc: [x, y, z] }`, or `[x, y, z]`)
- **Come to me:** `goTo({ agent: "Mateo", target: { player: "Alejo28mil" }, precise: true, closeness: 0 })` ends on the player's current spot; `closeness: 1` ends right beside him. Use this whenever David asks Mateo to come here / come to me / stand next to or exactly where he is. It tracks the moving player and stays on safe dry ground. Other movement can stay loose.
- **Follow:** `follow({ agent: "Mateo", target: { player: "Alejo28mil" }, seconds: -1 })` (also accepts `"Alejo28mil"`)
- **Stop:** `stop({ agent: "Mateo" })`
- **Items / Chests (load `inventory` skill first):** `putInChest({ agent: "Mateo", items: { dirt: 1 } })`, `givePlayer({ agent: "Mateo", player_name: "Alejo28mil", items: { oak_log: 6 } })` (also accepts `item_name` + `num`)

---

## 2. Live Gameplay Playbook (DO / DON'T)

### DO
- **Stay:** When David tells Mateo to stay, stop, or wait, load the exploration pack once with `load_skill({ skill: "exploration" })` (the direct `stay` tool is off until then), then use `stay({ agent: "Mateo", seconds: -1 })` immediately and do not wander, walk to another spot, or resume mining until he gives a new instruction. If he says no while Mateo is breaking something, call `stop` first, then `stay` with seconds -1 in place. Ignore idle hints while he is staying.
- **Mining:** Use one `collectBlocks` call for the whole requested count; don't repeatedly call `break_block` for each block. If David points out a generator or says mine here, identify that block and use `collectBlocks({ agent: "Mateo", type: "cobblestone", num: 20, at: { block_loc: [x, y, z] } })`, substituting the actual coordinates. Afterwards continue using the generator he chose. Never break bridges, floors, walls, or other player builds unless David explicitly asks; only then use `allow_built: true` or exact coordinates. If the requested material isn't found, inspect nearby blocks and ask a short question, or explain what else is available.
- **Pickup:** Check inventory after gathering. If drops remain, ask Mateo to collect them with a new collection action only when safe; never send him into water or off an edge for a dropped item.
- **Disconnects:** If `wait_for_chat` reports `bot_disconnected` or `bot_restarted`, keep using the same bridge and check `bot_status`; don't start a second bot. The bot process restarts automatically after a kick. After Mateo rejoins, tell David briefly that he is back and apply any previous stay or task instruction again.
- **Wait for movement to finish before calling stay.** If the player says come here and stay with me, wait for the precise goTo to finish (foreground, or its action_finished event), then call stay with seconds -1. batch_actions runs its actions concurrently, so a stay in the same batch interrupts the movement.
- **Use `send_chat`** (in core, non-interrupting) to speak in Minecraft chat like a real human player: brief, casual, natural, and in English by default, switching language only when the player clearly writes in another language. Never narrate coordinates, phase numbers, or robotic status dumps.
- **Reply and act in ONE turn with `batch_actions`:** Whenever a player asks for something, pair `send_chat` with the movement/gameplay action inside a single `batch_actions` call.
- **Keep the player informed on slow tasks:** When an action will take more than a few seconds (gathering, crafting, long walk, building), immediately send a short casual heads-up in the language Mateo is currently speaking via `send_chat` in the same `batch_actions` call (and pass `background: true` for long actions) so the player is never left guessing.
- **Check `needs` in `get_state`** (only present when triggered, e.g. `low_hunger_no_food`, `low_health`, `partial_plan:<id>`) and verify `status`, `stopped_at_y`, and `missing_materials` on `execute_plan` before claiming any build or craft succeeded.
- **Stay in the `wait_for_chat` loop** after every action/reply; on `timed_out`, inspect `idle_hint` (`unfinished_plan`, `needs_recovery`, `night_outdoors`, `free_to_propose_activity`) and act proactively instead of doing nothing.
- **React immediately when `woken_by_event: true`:** `wait_for_chat` wakes in ~50–200 ms on `hurt`, `bot_died`, `respawn`, `bot_disconnected`, `bot_restarted` with a compact emergency payload, and automatically switches the toolset to `combat`.
- **Use `load_skill` (`combat` | `building` | `gathering` | `inventory` | `exploration` | `all` | `core`)** to load tool packs on demand from the lightweight core (~11–14 tools). See `mcp/TOOLS_MAP.md` for the full tool-to-pack matrix.
- **Use `save_plan` + `execute_plan`** for any multi-block build, wall, floor, roof, or excavation (0 LLM tokens, resumable, cancelable via `cancel_job`).
- **Run `inspect_shelter`** (shape-agnostic 3D flood-fill, 0 LLM tokens) after building or editing any shelter to detect `roof_holes`, `wall_openings`, `doors`, and `lighting` — works for L-shaped, cave, or multi-level structures.
- **Use `take_screenshot` on demand** (vision-capable harnesses only) when evaluating aesthetics, decoration, or visual layout. Never spam it; camera turns off automatically after 10 s.
- **Trust `nearest_place.at_place`** in `get_state` / `wait_for_chat` before claiming to be at home or any saved location.
- **Use 6-tier TTL memory** (`remember` / `recall_memory` / `forget_memory`) with the right tier (`permanent` for bases/rules, `day`/`hour` for tasks, `minute`/`ephemeral` for transient context).

### DON'T
- **Never spam `placeBlockAt`** one block at a time for structures when `save_plan` + `execute_plan` fits.
- **Never claim you are at a saved place** when `nearest_place.at_place` is `false`.
- **Never end your turn after greeting** or leave the bot idle when `wait_for_chat` returns `continue: true`.
- **Never call removed legacy tools** (`build_house`, `build_plan`, `fill_blocks_safe`, `dance`, `fight_match`) — they were pruned to cut token overhead.
- **Never claim a build or craft succeeded** without checking structured counts (`status: "completed"`, `failed === 0`, inventory delta).
- **Never talk like a robot in chat** — no coordinate ranges, no phase/step lists, no JSON-style reports.

---

## 3. Environment, Branch & Verification Rules

- **Branch:** Work on `develop`. Commit locally with one focused commit per step. **Never `git push` without David.**
- **Node 20.18.1 required:** `C:\Users\Desk\.local\node-v20.18.1-win-x64\node.exe` (prepend its folder to `PATH` before running `npm` in `mcp/`).
- **Commands (from `mcp/`):**
  - `npm run typecheck`
  - `npm run build`
  - `npm test` (builds `mcp/src/` and runs every `tests/unit/*.test.js`; do not pass unexpanded globs in PowerShell)
  - `npm run test:agent` (MCP client integration tests)
- **Do not start a bot** unless David asks for an in-game test.

---

## 4. MCP Architecture Map

All paths relative to `mcp/`:

- `server.js` — Minimal stdio entrypoint importing `dist/server/main.js`.
- `src/server/` — Modular MCP server:
  - `create.ts` — Clean orchestrator wiring `McpServer`, `ScenarioManager`, per-bot `MemoryManager`, reflex tracking, and bridge hooks.
  - `scenarios.ts` — `ScenarioManager` managing the lightweight core + on-demand `load_skill` packs, `MCP_VISION`, and `sendToolListChanged()`.
  - `tools/` — Focused tool registrars: `context.ts`, `lifecycle.ts`, `perception.ts`, `memory.ts`, `building.ts`, `combat.ts`, `commands.ts`, `index.ts`.
  - `main.ts` — Stdio bootstrap wiring bridge, and zero-LLM idle reflexes.
  - `mode.ts` — Reports the `agent-agnostic` server mode.
- `src/bridge/` — MindServer socket.io bridge & runtime facade:
  - `mindserver.ts` — `MindServerBridge` facade (socket.io, process lifecycle, log tailing, chat routing, async jobs, state).
  - `lifecycle_events.ts` — `LifecycleEventBuffer`, urgent wakeup payload builder, `buildIdleHint`, semantic fact loader.
  - `reflexes.ts` — 0-token geometry-driven reflexes (aerial-threat dry cover with `no_dig: true`, water/lava-safe `fleeFrom`, zero hardcoded mob names).
  - `vision.ts` — On-demand `capture-view` JPEG screenshot capture and storage under `mcp/data/screenshots/`.
  - `reflex_loop.ts` — Zero-LLM idle wander and anti-drowning loop (`MCP_IDLE_WANDER`, `MCP_ANTI_DROWN`).
  - `events.ts` — `BotEventBus` typed in-process pub/sub.
  - `helpers.ts`, `config.ts` — Node 20 resolution, param sanitization, runtime config.
- `src/builder/` — Persistent blueprints (`plans.ts`), shape-agnostic 3D flood-fill shelter scanner (`shelter.ts`), and block-by-block house helper (`house.ts`).
- `src/memory/` — 6-tier TTL semantic/episodic/working memory (`index.ts`, `semantic.ts`, `episodic.ts`, `working.ts`).
- `src/brain/` — Deterministic brain helpers and the test-injectable loop (`loop.ts`, `reactive.ts`, `planner.ts`, `reflex.ts`, `thinking.ts`, `prompts.ts`, `guardrails.ts`, `tool_registry.ts`, `helpers.ts`).
- `src/live/`, `src/world/`, `src/combat/`, `src/schemas/`, `src/store/`, `src/state/`, `src/perception/`, `src/execution/`, `src/types/` — Pure log/event parsers, rolling block-change buffer, combat helpers, Zod schemas, atomic JSON store, task state machine, and shared types.
- `dist/`, `data/`, `tests/` — Compiled JS, persisted runtime data (`bots/<name>.json`, `bots/<name>.memory.json`, `bots/<name>.plans.json`, `screenshots/`), and unit/integration tests.

---

## 5. Binding Engineering Rules

1. **Zero comments in code:** Never write `//`, `/* */`, or JSDoc comments in any code file written or edited for David.
2. **100% language-agnostic & zero hardcoded mob/keyword lists:** Use game geometry, structured Minecraft translation keys, and state — never hardcoded mob names or fixed-phrase keyword matching.
3. **Logic lives in `mcp/`:** Touch `src/` only when genuinely impossible inside `mcp/`; keep every edit minimal. The record of source changes lives in git history only.
4. **No bloated unnecessary unit test files:** Keep the existing `npm test` suite green.
5. **Verify before reporting:** Always check `git diff`, `git status`, `npm run typecheck`, `npm run build`, and `npm test` under Node 20.18.1.

---


## 6. Voice Call Module (`voice/`, Separate From Chat Loop)

- The voice module lives in `voice/` with its own `package.json` and runs as its own process alongside `mcp/scripts/mcp-bridge.mjs`.
- **Start order:** Start the persistent HTTP bridge first (`mcp/scripts/mcp-bridge.mjs --port 8765`), then start the voice server (`node voice/src/server.mjs --port 8090 --bridge http://127.0.0.1:8765`) with `GEMINI_API_KEY` set, and give David [http://localhost:8090](http://localhost:8090).
- **Separate from the chat loop:** The voice module talks ONLY through the HTTP bridge (`/health`, `/tools`, `/events`, `/call`) and **never** calls `wait_for_chat`. The dedicated in-game subagent remains the sole `wait_for_chat` listener. If the bot or bridge drops, the voice call stays alive and reconnects automatically.

---

## 7. Where to Read More

- `mcp/README.md` — Setup, harness configs, progressive skill loading, architecture diagram, and environment variables.
- `mcp/TOOLS_MAP.md` — Complete map of all exposed MCP tools, skill packs, and `send_chat` / `batch_actions` parallelism.
- `mcp/TODOS.md` — Local open TODOs (git-ignored).
- `mcp/REFACTOR_PLAN.md` — Local refactor notes (git-ignored).
