# AGENTS.md — MindCraft MCP Playbook for AI Agents

## 1. AI Agent Quick Launch (Pure MCP)

When asked to join a Minecraft world (e.g. *"Join my Minecraft world on port 52976"*):

1. **Pure MCP mode:** Your AI agent harness (Codex, Claude Code, OpenCode, Cursor, Pi, etc.) is the brain.
2. **Never run `node main.js`** unless the user explicitly asks for legacy standalone MindCraft.
3. **Node 20 LTS only (`v20.18.1`, never Node 22/24):** `npm install` at root, then `cd mcp && npm install && npm run build`.
4. **Verify MCP tools (`start_bot`, `say`, `wait_for_chat`) are loaded first.** If not, do **not** run `mcp/server.js` from a shell; configure the harness (`~/.codex/config.toml`, `opencode.json`, `.mcp.json`) with `MCP_KEEP_BOT_RUNNING=1`, Node 20, and `MCP_VISION=0` for text-only harnesses (leave unset for vision-capable harnesses like Codex), then ask the user to reload.
5. **Join:** Call `start_bot({ username: "Mateo", host: "127.0.0.1", port: <PORT>, auth: "offline" })`.
6. **Run the live loop:** Greet with `say`, then immediately loop on `wait_for_chat({ agent, timeout_ms: 50000 })` until the user explicitly asks to stop.

---

## 2. Live Gameplay Playbook (DO / DON'T)

### DO
- **Use `say`** to speak in Minecraft chat like a real human player: brief, casual, natural, and always mirroring the player's language. Never narrate coordinates, phase numbers, or robotic status dumps.
- **Use `batch_actions`** to coordinate 2–8 bots concurrently in a single tool call so no bot sits idle.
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
3. **Logic lives in `mcp/`:** Touch `src/` only when genuinely impossible inside `mcp/`; keep every edit minimal and log it in the ledger below.
4. **No bloated unnecessary unit test files:** Keep the existing `npm test` suite green.
5. **Verify before reporting:** Always check `git diff`, `git status`, `npm run typecheck`, `npm run build`, and `npm test` under Node 20.18.1.

---

## 6. Ledger of Minimal `src/` Modifications

- **Pre-roadmap** — `src/agent/agent.js`: MCP-issued commands do not echo in game chat. `src/process/agent_process.js`: `windowsHide: true`.
- **Chat & lifecycle events (T04/T11/T12/T21/T22/T48)** — `src/agent/agent.js`: `chat-in`, `game-event hurt|respawn|player-died`, and throttled `world-event block_placed|block_broken`. `src/agent/commands/actions.js`: `!say`, `!placeBlockAt`, `!dance`, `!wander`, `!glance`.
- **Knockback & throttle (T07/T41)** — `src/utils/mcdata.js`: real knockback velocity and newest-packet position throttle. `src/agent/library/full_state.js`: palette-based nearby blocks scan, `nearby.playerPositions`, `surroundings.indoors`.
- **Surface & shoreline gathering (T46)** — `src/agent/library/surface_filter.js` and `src/agent/library/skills.js`: visible dry surface filtering.
- **Navigation, doors, `no_dig` & clean survival placement** — `src/agent/library/skills.js` and `src/agent/commands/actions.js`: `breakBlockAt` approaches within 2 blocks and verifies; `goToGoal` enables `canOpenDoors = true` on `intactMovements`/`traceless` and uses `2x` search budget when `no_dig: true` for reliable outdoor travel; `placeBlock` with `dontCheat` moves with `no_dig: true` + `LOS: true` (preventing permanent scaffolding pillars) and rejects placements obstructed by solid walls/ceilings.
- **On-demand vision** — `src/agent/vision/vision_interpreter.js`, `src/agent/mindserver_proxy.js`, `src/mindcraft/mindserver.js`: optional JPEG quality on `getViewFrame(quality)` and on-demand `capture-view` socket event with optional `look_at`/`yaw`/`pitch`.
- **Online servers via Playit.gg tunnels** — `src/mindcraft/mcserver.js`: the server status ping in `getServer` (and the `serverInfo` default) waits 5000 ms instead of 1000 ms, because a ping through a Playit.gg tunnel takes about 640-1025 ms and the old limit timed out, losing the detected server version.

---

## 7. Where to Read More

- `mcp/README.md` — Setup, harness configs, progressive skill loading, architecture diagram, and environment variables.
- `mcp/TOOLS_MAP.md` — Complete map of all exposed MCP tools, skill packs, and `send_chat` / `batch_actions` parallelism.
- `mcp/TODOS.md` — Local open TODOs (git-ignored).
- `mcp/REFACTOR_PLAN.md` — Local refactor notes (git-ignored).
---

## Dual-Brain Architecture (`feat/dual-brain-architecture`)

All five phases live inside `mcp/src/` (zero new edits to `src/`, zero new unit test files, door-closing untouched):

1. **Phase 1 — System 1 BT + GOAP (`mcp/src/brain/bt.ts`, `mcp/src/brain/goap.ts`)**: Deterministic zero-token Behavior Tree (hazard avoidance, critical health evasion, auto-eat, stuck recovery, night awareness) ticked inside `IdleReflexLoop`, plus backward-chaining GOAP prerequisite planner/executor exposed via `solve_goal`.
2. **Phase 2 — Parametric 3D DSL + Grounding + Ephemeral Scaffolding (`mcp/src/builder/dsl.ts`, `grounding.ts`, `scaffolding.ts`)**: Named-part architectural DSL compiled into strict bottom-up `y`-ascending layers with BOM and support validation, terrain heightmap foundation skirts, and reverse-order ephemeral scaffold teardown via `build_architecture`.
3. **Decentralized Multi-Bot + Watchdog + Profile Personality (`mcp/src/bridge/watchdog.ts`, `mcp/src/bridge/profile_personality.ts`)**: Centralized swarm orchestrators removed so each bot runs independently on any MCP harness (Claude Code, Codex, OpenCode) with social/decentralized coordination. Deterministic Mineflayer physical-progress watchdog runs System 1 recovery first and emits `action_finished` / `stalled_idle` wake events to `wait_for_chat`. Casual personality prompts and few-shot examples load from `profiles/<name>.json` at startup.
4. **Phase 4 — 3D Structural Verifier + CoALA/HDKG/AgenticCache (`mcp/src/perception/structural_verifier.ts`, `mcp/src/memory/hdkg.ts`, `agentic_cache.ts`)**: Live 3D per-layer structural audit (`verify_structure`) plus CoALA-aligned 4-tier memory with Hierarchical Directed Knowledge Graph and procedural plan caching.
5. **Phase 5 — Language-Agnostic Human Polish (`mcp/src/bridge/human_polish.ts`)**: Natural gaze target selection, subtle idle micro-shifts, cadence jitter helpers, and structural outgoing chat cadence/duplicate suppression guard.

## Minimal `src/` Edits Log (Fork Strategy Option 2)

- `src/agent/library/skills.js`:
  - Defensive guards around patched `movements.liquidRisk` and `bot.collectBlock?.landFirst` so mining/collecting never throws if `patch-package` was not yet applied.
  - Tightened `placeBlock` (`dontCheat`) LOS/occlusion check with fine-grained ray stepping to the clicked face on `buildOffBlock` plus back-face dot-product check to block placing through solid walls.
  - Hardened `goToGoal`, `goToPosition`, and `travelInHops` when `no_dig: true`: enables `canOpenDoors`, `allowParkour`, `allowSprinting`, accepts partial non-destructive paths over long distances, and propagates `no_dig` into `travelInHops` (leaving `door_closing` untouched).
- `src/agent/connection_handler.js`:
  - Added recursive `extractReasonText` in `parseKickReason` so Minecraft 1.20.3+ NBT disconnect objects serialize cleanly instead of `[LoginGuard] Disconnected: [object Object]`.


- Follow-up live-test fixes:
  - `src/agent/library/skills.js`: `placeBlock` (`dontCheat`) LOS never counts the supporting `buildOffBlock` as an occluder, accepts the placement when the clicked face center or any inset face corner is visible, and allows clicking the top face of a support from beside it (eyes below the top plane but not below the support). Unrelated walls still block.
  - `src/agent/library/world.js`, `src/agent/commands/queries.js`: `scanBlocks` map limit raised from 2048 to 8192 blocks; the single shared legend across all Y layers is unchanged.
  - `src/agent/mindserver_proxy.js`: `capture-view` waits 2 ticks after turning to `look_at` or `yaw`/`pitch` before rendering the frame.

- Live-test fixes (stairs facing, placement verification, pit escape, chest cave guard, screenshot aim, stop status):
  - `src/agent/library/skills.js`: `placeBlock` accepts an optional `facing` (north/south/east/west) or a `facing=` block state in the type; it turns the bot's yaw to that direction and places with `forceLook: 'ignore'` so stairs ascend the requested way. After placing it checks `bot.blockAt` and returns false when the target is still air or the replaceable block that was there. The LOS ray also ignores carpets. `goToSurface` bounds the walk to the surface spot to 20s and, if still below it, pillars up to 4 blocks with dirt/cobble/stone/planks. `viewChest` without coordinates only picks chests within 4 blocks of the bot's height and, when the only chest is deeper, reports its coordinates as underground instead of walking down.
  - `src/agent/commands/actions.js`: `!placeBlockAt` takes an optional `facing` parameter.
  - `src/agent/mindserver_proxy.js`: `capture-view` accepts `look_at` as `[x, y, z]` or `{x, y, z}` and waits 3 ticks after turning before rendering.

- Sprint 1 root-cause fixes (underground mob guard, honest interrupted/failed command results, zombie goTo cleanup):
  - `src/agent/library/skills.js`: exported `hasLineOfSight(bot, entity)` using `clearLine`; wrapped `bot.pathfinder.goto(goal)` in `goToGoal` with a 100ms interrupt watcher that clears goal, stops pathfinder, and stops digging on `bot.interrupt_code`; `goToSurface` verifies sky exposure and height (`finalPos.y >= spot.y - 1 && skyClear && !bot.interrupt_code`) before returning true.
  - `src/agent/modes.js`, `src/agent/combat.js`: `cowardice` and `actOnCombat` (`self_preservation`, `self_defense`, `aggression`) ignore hostile mobs separated vertically by >= 4 blocks unless `skills.hasLineOfSight` is true.
  - `src/agent/action_manager.js`: `ActionManager.stop()` immediately clears pathfinder goal, stops pathfinder, and stops digging; `_executeAction` preserves `rawOutput` on interrupt and exposes `lastActionStatus`.
  - `src/agent/commands/actions.js`: `runAsAction` captures skill return values into `agent.actions.lastActionStatus`; `!collectBlocks`, `!placeBlockAt`, and `!goToSurface` return their skill boolean.
  - `src/agent/mindserver_proxy.js`: `run-command` returns an explicit `error` (plus `interrupted`/`timedout` flags) when an action fails, is interrupted, or returns null instead of reporting `error: null`.

- Sprint 3 root-cause fixes (successful actions reported as interrupted, pathfinder diving into ponds):
  - `src/agent/commands/actions.js`: `runAsAction` records `succeeded` when the action returned `true`; a succeeded action is reported as success (`interrupted: false`) and its output is returned even if `interrupt_code` was set at the end. `!craftRecipe`, `!smeltItem`, `!clearFurnace`, `!consume`, `!equip`, `!moveAway`, `!placeHere`, `!fillBlocks`, `!goToBed`, `!stay`, `!digDown`, `!viewChest`, and the entity/coordinate branches of `!follow` and `!useOn` return their skill boolean.
  - `src/agent/action_manager.js`: `_executeAction` resets `bot.interrupt_code = false` right before the new action function runs, so a stale interrupt cannot leak into it.
  - `src/agent/mindserver_proxy.js`: `run-command` does not report `Action interrupted` or `Action failed` when `lastActionStatus.succeeded` is true.
  - `src/agent/library/skills.js`: `goToGoal` sets `liquidCost = 50` on its non-destructive, destructive, intact, and traceless `Movements` whenever the goal is not in water, so land routes go around ponds.
  - `src/agent/modes.js`: the `self_preservation` drowning branch ("I am running out of air!") also requires `air != null && air <= 10`, and still requires the head to be in water.

- Sprint 4 root-cause fix (drowning mode cancelling the escape):
  - `src/agent/modes.js`: the `self_preservation` drowning branch ("I'm running out of air!") no longer interrupts a running `action:goToSurface`; it holds `jump` so the bot keeps swimming up while `goToSurface` brings it out of the water.

- Batch building & screenshot aim upgrade (look_at aiming, placeBlocks, breakBlocks):
  - `src/agent/mindserver_proxy.js`, `src/agent/vision/vision_interpreter.js`, `src/agent/vision/camera.js`: `capture-view` computes exact eye-to-target `yaw`/`pitch` from `(pos.x, pos.y + (bot.entity.eyeHeight ?? 1.62), pos.z)`, calls `bot.look(aim.yaw, aim.pitch, true)`, and passes `aim` through `getViewFrame` into `camera.render` so `prismarine-viewer` applies those exact angles at capture time.
  - `src/agent/library/skills.js`, `src/agent/commands/actions.js`: added `placeBlocks(bot, blocks, replace)` and `breakBlocks(bot, blocks)` skills plus `!placeBlocks` and `!breakBlocks` action commands to execute multi-block placement and demolition in one continuous Mineflayer loop with skip/interrupt tracking.


- Cowardice line-of-sight guard and batch summary parsing:
  - `src/agent/modes.js`: `cowardice` picks a hostile mob only if it is within 4 blocks or `skills.hasLineOfSight` is true, and ignores mobs farther than 12 blocks while an action is executing. This replaces the old check that required line of sight only when the vertical gap was >= 4.
  - `src/agent/library/skills.js`: `placeBlocks` and `breakBlocks` clear `bot.output` right before logging their final summary line, so per-block chatter cannot push the summary out. The summary still lists at most 5 failure entries.
  - `mcp/src/bridge/mindserver.ts`: `placeBlocks` and `breakBlocks` parsed counts with `(d+)` instead of `(\d+)`, so every count came back 0 and `ok` was false. The patterns now match digits.

- Survival combat/loot, support-aware multi-pass placeBlocks, and resilient smeltItem:
  - `src/agent/modes.js`: `cowardice` adds a 4 s flee cooldown (`fled_at`) to stop tick-by-tick thrashing at low HP, and yields to `self_defense` when `bot.health > 5`, `skills.hasMeleeWeapon(bot)` is true, and a hostile mob is within 5 blocks with line of sight.
  - `src/agent/library/skills.js`: `attackEntity` waits up to 450 ms for death drops, walks within 2 blocks of the target's last position if farther away, and then runs `pickupNearbyItems`.
  - `src/agent/library/skills.js`: `placeBlocks` sorts pending entries bottom-to-top and runs up to 4 support-aware passes prioritizing blocks with a face-adjacent solid neighbor, stopping when a pass places 0 blocks while keeping the cleared-output summary line.
  - `src/agent/library/skills.js`: `smeltItem` accounts for same-item input already in the furnace before inserting more, collects any finished `outputItem()` after `bot.interrupt_code` breaks the wait loop, and guards cleanup/close calls against interrupted-window errors.

- Chest inventory sync, broader furnace fuel, and retreat cooldown:
  - `src/agent/library/skills.js`: `putInChest` and `takeFromChest` call `syncInventory(bot)` after each chest close and again before returning, so inventory counts match what was deposited or withdrawn.
  - `src/utils/mcdata.js`: `getSmeltingFuel` also accepts wooden slabs, sticks, crafting tables, wood, fences, doors, trapdoors, and similar wooden fuels, preferring coal and charcoal first. `getFuelSmeltOutput` returns 1.5 for logs, wood, planks, and crafting tables, 0.75 for slabs, and 0.5 for sticks.
  - `src/agent/combat.js`: the `self_preservation` retreat does not start while health is above 5, a melee weapon is carried, and the hostile is within 5 blocks with line of sight, and a 4 s cooldown (`combat.fled_at`) stops the retreat from restarting every tick.


- Repo Engineering Sprint #3 (armed close-range defense, bounded flee, lit collectBlock candidates):
  - Diagnosis: Mateo uses base profile assistant, so aggression is off, self_defense is on, and cowardice is off. self_defense was not disabled. At the zombie hit health fell from 19 to 7, below RETREAT_HEALTH 8. The earlier close_armed check only skipped retreat; with aggression off the bot only struck in passing and never took over the action to equip the stone_sword and fight. Busy actions that kept restarting (goToSurface, flee goTo, collectBlocks) also returned early from combat. MCP reactToGameHurt issued flee goTo commands when health was <= 8, which interrupted work while the zombie was adjacent.
  - src/agent/combat.js: close_armed now covers a non-creeper hostile within 6 blocks with line of sight while health > 5 and a melee weapon is carried. That case no longer returns early while busy, and it starts defendSelf as self_defense, equipping the best weapon and fighting with retreat health 5. Aggression's defendSelf also uses retreat health 5 when armed and health > 5. Retreat distance is 12, or 16 for a far shooter.
  - src/agent/modes.js: cowardice flee distance is 12 instead of 24.
  - src/agent/library/skills.js: avoidEnemies records where a retreat chain began and stops once the bot is 16 blocks from that point within 20 s. collectBlock, when several non-liquid candidates exist, keeps those with skyLight > 0 or light >= 7; if none are lit it keeps candidates within 6 blocks vertically; if none of those exist it keeps the original list so underground mining still works.
  - mcp/src/bridge/reflexes.ts: ground-threat flee does not run when the bot carries a sword or axe and health > 5. Flee target distance default is 10 instead of 16.


- Repo Engineering Sprint #4 (craft inventory sync, starvation flee):
  - src/agent/library/skills.js: craftRecipe closes any crafting window left open, then calls syncInventory after a successful craft. If it placed a crafting table and picked it back up, it syncs inventory again.
  - mcp/src/bridge/reflexes.ts: reactToDamage does not flee from a nearby player when hunger is 0. reactToGameHurt does not flee when hunger is 0 or the hurt source is environment.
  - src/agent/modes.js: the low-health self_preservation moveAway does not run when food is 0 and no hostile is within 16 blocks.


- Repo Engineering Sprint #5 (retreat chain cap, wall trapdoor placement):
  - src/agent/library/skills.js: avoidEnemies stops a retreat chain at 16 blocks from its origin only when the nearest enemy is more than 8 blocks away. If that enemy is still within 8 blocks, the retreat continues.
  - src/agent/library/skills.js: placeBlock prefers a neighboring support that has no open property, so a block is not clicked onto a door, trapdoor, or fence gate, which toggles instead of placing. If the only support has an open property, it places against that support while sneaking. Sprint 29 broke oak_planks at (153, 74, -27) and then failed to place oak_trapdoor there and at (153, 74, -23), while the lower shutters at y=73 were already oak_trapdoor. The default bottom support was that lower trapdoor, so the click toggled it and the upper cell stayed air.


- Repo Engineering Sprint #6 (stuck on the terrace plank):
  - Diagnosis: Sprint 29 and Sprint 30 both failed with "Got stuck at (157, 70, -21)". That message is goToGoal's own detector after pathfinder emits path_reset "stuck" four times in the same spot. The path was found ("Found a path that breaks no blocks"), so this was not NoPath. Pathfinder marks a move stuck when the bot stands for 2 s with no walk, jump, or sprint that reaches the next node. Mateo stood at (157.5, 70, -20.5) on the single oak_planks block at (157, 69, -21). East and west of that plank, (156, 69, -21) and (158, 69, -21), are air above the y=68 floor. South is a bottom oak_slab at (157, 69, -20). The oak fence at y=72 is above head height. Default movements already allow sprinting, parkour, and a drop of 4, and the failed walks did not use no_dig. The unstuck mode could still move away, so the terrace was not sealed; goToGoal gave up after the repeated stuck resets without stepping onto a neighboring walkable block and trying again.
  - src/agent/library/skills.js: when goToGoal stops because of that stuck detector, NoPath, or a timeout that barely moved, it steps once toward the center of an adjacent walkable neighbor with two blocks of headroom for about 400 ms, clears controls, resets the stuck counter, and retries pathfinder once with the same movements.
