# AGENTS.md — MindCraft MCP Guide for AI Agents

## Quick launch for AI agents (zero API keys, any harness)

If the user asks you to join their Minecraft world with this repo (e.g. *"Utiliza esta repo para unirte a mi mundo de Minecraft, está en el puerto 52976"*):

1. **Never create `keys.json` and never ask for API keys.** MCP mode needs none: the external agent (Codex, Claude Code, OpenCode, Pi, Grok Bot, Cursor, ...) is the brain.
2. **Do not run `node main.js`** unless the user explicitly wants legacy standalone Mindcraft.
3. Setup if needed, with **Node 20 LTS** (not Node 24): `npm install` at the root, then `cd mcp && npm install && npm run build`.
4. **Check if the `mindcraft` MCP tools (`start_bot`, `say`, `wait_for_chat`) are already loaded in your session FIRST.** If not, do **not** spawn `mcp/server.js` from a shell command (that leaves a mute bot nobody listens to); instead register `mindcraft` in the harness config (`~/.codex/config.toml`, `~/.config/opencode/opencode.json`, `.mcp.json`) with `MINDCRAFT_BRAIN=0`, `MCP_KEEP_BOT_RUNNING=1`, and Node 20, and ask the user to restart/reload the harness.
5. Once the MCP tools are loaded, call `start_bot` with `username="Mateo"` (or the requested name, e.g. `Andy`, `Beto`), `host="127.0.0.1"`, `port=<PORT>`, `auth="offline"`.
6. Talk in game chat with **`say`**. **Never `send_chat`** to talk: `send_chat` sends a message *to* the bot as if a player spoke to it; `say` makes the bot speak in Minecraft chat.
7. **Do not end your turn after greeting:** immediately loop on **`wait_for_chat`** (`agent`, `timeout_ms=50000`); on `timed_out` call it again, on player chat act with MCP tools, reply with `say`, and return to `wait_for_chat` until the user explicitly asks to stop.

With `MINDCRAFT_BRAIN=0` the server runs zero-LLM idle reflexes (gentle idle wander after ~20 s idle, anti-drowning rescue when left underwater). `MCP_IDLE_WANDER=0` / `MCP_ANTI_DROWN=0` turn them off. Set `MCP_VISION=0` for text-only harnesses (e.g. OpenCode) to disable `take_screenshot`; leave unset for vision-capable harnesses (e.g. Codex). Use `set_scenario` (`general` | `combat` | `building`) to trim tool schemas; urgent combat events switch to `combat` automatically.


## Table of Contents

- [Project overview](#project-overview)
- [Branch rules](#branch-rules)
- [Environment and commands](#environment-and-commands)
- [MCP architecture map](#mcp-architecture-map)
- [Ledger of minimal src/ modifications](#ledger-of-minimal-src-modifications)
- [Binding engineering rules](#binding-engineering-rules)
- [Completed and in-progress milestones (T01–T44)](#completed-and-in-progress-milestones-t01t44)
- [Open work](#open-work)
- [Where to read more](#where-to-read-more)

## Project overview

MindCraft MCP is a **keyless MCP server** in `mcp/` that lets any MCP host agent (Claude Code, OpenCode, etc.) drive Minecraft bots through native, schema-validated tool calls. No model API keys are required for the MCP layer: the bot runs MindCraft's keyless `mock` model.

The optional built-in bot "brain" lives in `mcp/src/brain/`: a persistent loop owned by the MCP server process when enabled. `mcp/src/bridge/` talks to the MindCraft MindServer over socket.io and spawns/tails the bot process (`main.js`) when needed.

Read only the section you need. The open TODO list is the local, git-ignored `mcp/TODOS.md`; the refactor design is `mcp/REFACTOR_PLAN.md`.

## Branch rules

- Work on branch `develop`.
- One focused commit per step.
- **Never `git push` without David.**
- Do not commit or push unless explicitly asked.

## Environment and commands

- **Node 20.18.1** is required for the MCP server and the bot process (native deps `gl`/`canvas` are built for Node 20):
  `C:\Users\Desk\.local\node-v20.18.1-win-x64\node.exe`
  (The system `node` may be v24; use the Node 20 path or set `MINDCRAFT_NODE_EXE`.)
- Unit tests — from `mcp/`:
  - `npm test` from `mcp/` (builds the TypeScript in `mcp/src/` with `tsc`, then runs every `tests/unit/*.test.js`; do not use `node --test "tests/unit/*.test.js"`, whose glob does not expand in PowerShell).
  - Put Node 20 first on PATH (`C:\Users\Desk\.local\node-v20.18.1-win-x64`), because `npm test` uses whatever `node` is on PATH and the system `node` may be v24.
- Start the MCP server: `node server.js` from `mcp/` with Node 20 (normally spawned by the MCP host). `MINDCRAFT_BRAIN=0` turns the built-in brain off so an external agent can drive the bot alone.
- Do not start a bot unless David asks for an in-game test.
- Integration/agent tests: `npm run test:agent` from `mcp/`.
- Test world: Minecraft Java (roadmap recorded 1.21.4; recent Mateo tests ran on 1.21.11), survival, cheats allowed for test setup only, world open to LAN (`127.0.0.1:<port>`).

## MCP architecture map

All paths relative to `mcp/`:

- `server.js` — Minimal stdio entrypoint (12 lines) that imports and runs `dist/server/main.js` so host configs (`node mcp/server.js`) keep working without changes.
- `src/server/` — MCP stdio server (`create.ts` registers lifecycle, memory, vision, builder, and dynamic MindCraft command tools; `main.ts` wires stdio, bridge, optional brain, and zero-LLM idle reflexes; `mode.ts` resolves `MINDCRAFT_BRAIN`).
- `src/bridge/` — Bridge to a running MindServer over socket.io (`mindserver.ts`, `helpers.ts`, `config.ts`, `events.ts`, `reflex_loop.ts`): spawns/stops `node main.js` with the keyless mock model, tails bot logs, routes chat/game events, runs zero-LLM idle wander and anti-drowning reflexes, and owns async jobs and bot state.
- `src/brain/` — Optional model-driven brain (`loop.ts`, `helpers.ts`, `prompts.ts`, `guardrails.ts`, `reflex.ts`, `planner.ts`, `thinking.ts`).
- `src/builder/` — Block-by-block wooden house builder (`house.ts`) and persistent blueprints (`plans.ts`, saved to `mcp/data/bots/<name>.plans.json`). Harnesses should use `save_plan` + `execute_plan` for multi-block builds or excavations instead of calling `placeBlockAt` repeatedly.
- `src/live/` — Pure helpers for parsing bot logs (chat, structured game/death events), disconnect reasons, scanBlocks/surface profiles, health transitions and flee targeting.
- `src/world/` — Structured world/mining event parsers and rolling `RecentBlockChanges` buffer (`events.ts`).
- `src/combat/` — Pure combat helpers (`helpers.ts`): best weapon selection, nearby dropped gear, and fight courage.
- `src/schemas/` — Zod schemas for brain replies (`brain.ts`) and MindCraft command-to-MCP tool definitions (`tools.ts`).
- `src/store/` — Per-bot persistent JSON storage in `mcp/data/bots/<name>.json` (`index.ts`, atomic writes, no in-memory cache).
- `src/memory/`, `src/state/`, `src/perception/`, `src/execution/`, `src/types/` — Three-layer persistent memory, task state machine, honest error classification, block visibility & inventory-first perception, execution runner, and shared TypeScript types.
- `dist/` — Compiled JavaScript output from `npm run build` (`tsc`).
- `data/` — Runtime state and persisted bot data: `bots/<name>.json`, `bots/<name>.memory.json`, `running.json`, `brain-lease.json`.
- `tests/` — `tests/unit/*.test.js` (Node test runner with fake sockets/worlds, no in-game proof) and `tests/agent/` (`client.js`, `mcp.tests.js`, `run.js` — MCP client integration tests).

Also: `package.json` (scripts/dependencies), `tsconfig.json`, `scripts/run-tests.mjs`, `README.md` (setup and host config), `TODOS.md` (local engineering roadmap, git-ignored).

## Ledger of minimal src/ modifications

`src/` is only touched when something is impossible or broken to fix inside `mcp/`; every edit is minimal and logged:

- **Pre-roadmap** — `src/agent/agent.js`: MCP-issued commands do not announce/echo themselves in game chat. `src/process/agent_process.js`: `windowsHide: true`.
- **Step 2 (T11)** — `src/agent/agent.js`: prints `<bot> chat-in public|whisper <user> : <text>` for every incoming player message before the multi-agent gate (agent behavior otherwise unchanged).
- **Step 4 (T21)** — `src/agent/commands/actions.js`: `!say` command so a bot can speak in game chat without interrupting its current action.
- **Step 5 (T22/T04/T12)** — `src/agent/agent.js`: `game-event hurt <attacker> : health N` and `game-event respawn` log lines from mineflayer damage events.
- **Step 6 (T07)** — `src/utils/mcdata.js`: restores real knockback velocity on the bot's own body. `src/agent/agent.js`: hurt line also includes bot and attacker positions.
- **Step 7 (T08a/T08b/T09)** — `src/agent/library/moves.js` and `src/agent/commands/actions.js`: `!dance(seconds, style)`, `!wander(seconds, radius)`, and instant `!glance(player_name)` (only the bot process owns sneak/jump/strafe/swing/look control states).
- **Step 8 (T18)** — `src/agent/commands/actions.js`: `!placeBlockAt(type,x,y,z)` places one block at exact coordinates from inventory (dontCheat); `"air"` breaks it.
- **Step 9 (T10)** — `src/agent/agent.js`: `cleanKill` prints "Exiting."/"Restarting." only when `narrate_behavior` is on (MCP bots run with it off).
- **T41** — `src/agent/library/full_state.js`: fast palette-based nearby notable-blocks scan with short cache (replaces costly per-tick block scan). `src/utils/mcdata.js`: position-packet throttle keeps the newest position/look instead of dropping packets.
- **On-demand vision** — `src/agent/vision/vision_interpreter.js`, `src/agent/mindserver_proxy.js`, and `src/mindcraft/mindserver.js`: optional JPEG quality parameter on `getViewFrame(quality)` and on-demand `capture-view` socket event with optional `look_at`/`yaw`/`pitch` so `take_screenshot` captures a compact JPEG without continuous rendering.
- **T48** — `src/agent/agent.js`: prints `<bot> game-event player-died - : <json>` (structured `{ translate, victim, killer, message }` from Minecraft's `jsonMsg.with` so death attribution is 100% language-agnostic), and a throttled `<bot> world-event block_placed|block_broken <name> <x>,<y>,<z>` line for placed/broken blocks within 8 blocks (max 5 lines/s, liquids/plants/leaves ignored).
- **T46** — new `src/agent/library/surface_filter.js` (pure surface / underwater / line-of-sight filter) and `src/agent/library/skills.js`: `collectBlock` skips buried and underwater candidates and prefers visible ones when gathering surface materials (dirt, sand, gravel...), and logs "No visible surface <block> nearby." instead of digging down to buried blocks. Ores, logs and stone keep the old search.
- **T46 (shoreline fix)** — `src/agent/library/surface_filter.js`: surface candidates are also rejected when water/lava/waterlogged touches any of their 6 orthogonal neighbours (shoreline/riverbank/riverbed), or when a horizontal neighbour is open with water above it (the bot would stand in water beside it); candidates deeper than the ground the bot stands on (`y < floor(bot.y) - 1`) are dropped when ground-level candidates exist, so it does not dig under itself. `skills.js` unchanged.
- **Obsidian & door entry** — `src/agent/library/skills.js`: `breakBlockAt` now approaches within 2 blocks (`GoalNear(..., 2)`), equips the best tool via `equipBestToolForBlock`, and verifies the block actually changed after `bot.dig`; `goToGoal` enables `canOpenDoors = true` on pathfinder movements.
- **Structured vision & indoors state** — `src/agent/library/full_state.js`: adds `nearby.playerPositions` (`[{ name, pos, distance }]`) and `surroundings.indoors` (roof + walls check) so MCP tools receive exact player coordinates and honest indoor status.
- **Non-destructive navigation (`no_dig`)** — `src/agent/library/skills.js` and `src/agent/commands/actions.js`: adds optional `no_dig` flag to `!goTo`, `goToPosition`, and `goToGoal` so indoor navigation refuses destructive fallback paths instead of breaking walls or furnaces.

## Binding engineering rules

From the Working Rules and David's rules in `mcp/TODOS.md`:

1. **Logic lives in `mcp/`.** Touch `src/` only when genuinely impossible/broken inside `mcp/`; keep every edit minimal, explain it in the commit message, and add it to the src/ ledger.
2. **Live in-game verification with David before marking anything done.** Unit tests with fake sockets are not evidence. Status values: `PENDING` · `IN_PROGRESS` · `VERIFIED_LIVE` (seen in the real game by a temporary test player) · `DONE` (David saw it on his own screen). Test in game before committing when David wants to review.
3. **Every player message goes through a model.** No keyword fast paths, no hardcoded "simple orders" — orders can come in any language and be multi-step.
4. **Chat routing:** public chat naming nobody goes to every bot; naming one bot goes to that bot; whispers (`/msg`) go only to the recipient. David must never have to come to the host chat to say "I wrote in Minecraft".
5. **Orders are general, not fixed phrases** ("fight", "hit the pig", "perrea" etc. understood by meaning).
6. **Fights are real:** 30 s+ ordered fights, visible knockback measured via bot movement, both sides moving/hitting/taking damage.
7. **Building means placing blocks like a player**, never an instant `/fill`.
8. **Test world:** Minecraft Java (roadmap recorded 1.21.4; recent Mateo tests ran on 1.21.11), survival, cheats allowed for test setup only — never as a substitute for the behavior being tested.
9. **One step at a time, clean commits on `develop`**, no `git push` without David, do not start the next step before the current one is solid.
10. **Verify step by step in game with David** (the old final 15-minute evaluation was removed on 2026-12-16).
11. **Honesty over polish.** Never claim progress or hide failures; write down what does not work.
12. **Zero comments in code.** Never write `//`, `/* */`, or JSDoc comments in any new or edited code file.
13. **100% language-agnostic code.** Never parse human chat or decide bot behavior with natural-language keyword regexes (Spanish, English, or any other language). Rely strictly on structured Minecraft/Mineflayer events, coordinates, inventory/world state, and typed MCP tool schemas/results.

## Completed and in-progress milestones (T01–T44)

Legend: **DONE** = approved by David in game; **VERIFIED_LIVE** = seen live by agent test player only; **IMPLEMENTED** = code + unit tests, awaiting David's in-game test; **PENDING** = open.

| ID | Milestone | Status |
|---|---|---|
| T01 | Vision/surface awareness (block under feet/above, act on it; no vision model) | IMPLEMENTED, awaiting David |
| T02 | `fillBlocks` never disconnects the bot (bot-in-box guard, move_out) | IMPLEMENTED, awaiting David |
| T03 | Readable disconnect reasons | IMPLEMENTED, awaiting David; "no lost actions" not done |
| T04 | Death notification to host | DONE (part of Step 5 / T22) |
| T05 | Long actions do not block the host (async jobs) | IMPLEMENTED, awaiting David |
| T06 | Multi-bot start and coordination context | IMPLEMENTED, awaiting David (no central planner) |
| T07 | Bot-vs-bot and vs-player fights with real knockback | IMPLEMENTED, on `develop`; David: "parece que está bastante bien"; refinements T07a–c and T14 open |
| T08a | Dance (crouch-spam, swings, hops, spin) | IMPLEMENTED, on `develop`; David said dance is fine in the Step 10 test, not formally marked DONE |
| T08b | Wander (continuous casual walking, never breaks/places blocks) | IMPLEMENTED, on `develop`; David said wander itself is fine in the Step 10 test, not formally marked DONE |
| T09 | Bot does not stand frozen while model thinks | IMPLEMENTED (`!glance`); formal sign-off unclear |
| T10 | No junk in game chat (narrate off, chat gate filters) | IMPLEMENTED, awaiting David |
| T11 | Two-way chat, public/whisper routing with 2+ bots | DONE (approved 2026-12-16) |
| T12 | Bot-to-bot chat + hit/say attribution | IMPLEMENTED, awaiting David (hit attribution in T22) |
| T13 | Per-bot persistence across sessions (brain memory in data/bots) | IMPLEMENTED, awaiting David |
| T14 | Defend player; PvP with best weapon | PENDING (overlaps T07a) |
| T15 | Smarter survival (flee, eat, avoid lava) | IMPLEMENTED, awaiting David |
| T16 | Water-drop (MLG) | PENDING — not implemented |
| T17 | Exact counts/instructions via verified inventory deltas | IMPLEMENTED, awaiting David |
| T18 | Block-by-block building with plan and verification | IMPLEMENTED, on `develop`, awaiting David |
| T19 | Second MCP instance attaches to running bots (running.json, brain lease) | IMPLEMENTED, awaiting David |
| T20 | General order understanding, no fixed-phrase keyword paths | DONE (approved 2026-12-16) |
| T21 | Brain loop: immediate first action + planner refining while acting | DONE (approved 2026-12-16) |
| T22 | Game events (hurt/death/respawn/disconnect) pushed into brain | DONE (approved 2026-12-16) |
| T23 | Per-bot / per-player awareness of who an action/message is for | PENDING (low priority) |
| T24 | Remember whole multi-part order across actions | Partially fixed in foundations build; still fails on mid-task changes |
| T25 | Thinking module for ambiguous/creative decisions | PENDING — design first, break into pieces |
| T26–T32 | Use nearby items/materials, right tool, ask/look, notice gifts, idle wander, clamp params, safe crafting | Improved in foundations build; not individually approved; residual bugs T35–T40 |
| T33 | Real coordination between bots on shared task | PENDING |
| T34 | Long-term memory and personality, cheap in tokens | PENDING |
| T35–T40 | Clamp params/raw errors, stop cancels action, self-pickup loop, no hallucinated actions, smooth wander, creative-mode combat awareness | Implemented/committed on `develop`; no explicit David approval recorded |
| T41 | Fix laggy/choppy movement (palette scan + packet throttle) | DONE (approved 2026-12-19) |
| T42 | Rethink item pickup triggers (no unprompted pickup reflexes) | DONE (approved 2026-12-19) |
| T43 | Come here/follow moving player until attention + item delivery | DONE (approved 2026-12-19) |
| T44 | Memory hygiene (timestamps, TTLs, completed facts, lifecycle) | DONE (approved 2026-12-19) |

Step status: Step 1 (baseline) VERIFIED_LIVE; Steps 2–5 (T11, T20, T21, T22) DONE/approved; Steps 6–8 implemented, awaiting David; Step 9 IN_PROGRESS; Step 10 (thinking/ambiguity) PENDING.

## Open work

See `mcp/TODOS.md` (local, git-ignored) for the current open list, by priority: docs cleanup + refactor (P0), T45, T46, T47, T25, T34, T33, T24, T23, T07a–c, T14, T16, the implemented-but-unapproved items (T01–T03, T05–T10, T12, T13, T15, T17–T19, T26–T32, T35–T40), and the Final Challenge (send `beto` and `andy` to beat the Ender Dragon from scratch, measuring token cost).

## Where to read more

- `mcp/README.md` — MCP setup and host configuration.
- `mcp/REFACTOR_PLAN.md` — planned modular TypeScript architecture and 3-layer memory.
- `mcp/TODOS.md` — open TODOs only (local, git-ignored).
- Old full roadmap with verification logs: `git show 2f27c93:mcp/TODOS.md`.
- Working with OpenCode: use it to run tests or read the repo, but always verify its `git diff`, `git status` and the test results yourself; never trust its self-report.

## Recent src/ & Host Notes

- src/agent/library/skills.js (goToGoal): when no_dig: true, also set intactMovements.allow1by1towers = false and intactMovements.scafoldingBlocks = [] so non-destructive fleeing/navigation never places scaffolding pillars.
- Host behavior: trust nearest_place.at_place in get_state/wait_for_chat before claiming to be at a saved location; call inspect_shelter after building or editing a shelter to fix roof_holes and wall_gaps; when wait_for_chat returns idle_hint with no active task, proactively pick or suggest a concrete survival, building, or decorating activity instead of staying idle.
