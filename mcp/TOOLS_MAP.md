# Mindcraft MCP — Tools Map

This document maps every MCP tool exposed by `mindcraft-mcp`, which pack loads it (`core` vs on-demand `load_skill`), and how it parallelizes with `send_chat` and `batch_actions`.

## Pack Summary

| Pack | Static Tools | Dynamic In-Game Tools | Total Added | Purpose |
|---|---:|---:|---:|---|
| **`core`** (always loaded) | 11 | 3 | **14** (11 before join) | Lightweight default: connect, perceive, chat, move/follow/stop, GOAP solver, parallel batch, and `load_skill` menu |
| **`combat`** | 4 | 4 | **8** | Fighting, defense, weapons, guarding, fleeing, healing, combat modes |
| **`building`** | 10 | 6 | **16** | Parametric 3D DSL, blueprints, structural verification, shelter check, placing/breaking/filling/scanning blocks, jobs |
| **`gathering`** | 2 | 12 | **14** | Collecting/mining blocks, crafting, smelting, farming, digging, villager trading, jobs |
| **`inventory`** | 0 | 7 | **7** | Chests (view/put/take), giving/discarding items, equipping, eating |
| **`exploration`** | 8 | 8 | **16** | Vision screenshots, 6-tier memory, social/movement commands (dance, wander, sleep, lookAt), bot history/ops |
| **`all`** | 32 | 35+ | **all gameplay tools** | Enables all 5 skill packs and every non-hidden dynamic MindCraft command |

> Note: Some tools belong to two overlapping packs (`job_status`/`cancel_job` in `building` and `gathering`; `set_mode` in `combat` and `exploration`; `equip`/`consume` in `combat` and `inventory`; `moveAway` in `combat` and `exploration`; `goToSurface` in `gathering` and `exploration`). Calling `load_skill({ skill: "core" })` unloads all skill packs back to the 11–14 tool lightweight core.

---

## Parallelism: Speaking + Acting in the Same Turn

`send_chat` is always parallelizable with movement and gameplay actions in two ways:
1. **Parallel MCP tool calls:** The host agent can emit `send_chat` and `goTo` / `follow` / `solve_goal` / `collectBlocks` in the same assistant turn; `McpServer` executes them concurrently.
2. **Inside `batch_actions`:** Pass `{ agent, command: "send_chat", params: { message: "..." } }` alongside movement/gameplay items in one `batch_actions` call. All items run concurrently via `Promise.all`.

Outgoing chat passes through `ChatCadenceGuard` (`mcp/src/bridge/human_polish.ts`, disable with `MCP_CHAT_CADENCE=0`) to prevent duplicate or rapid-fire spam without blocking parallel actions.

---

## Complete Tool Table

### Core Pack (Always Loaded)

| Tool | Source | Pack | Description | Parallel with `send_chat` / `batch_actions` |
|---|---|---|---|---|
| `start_bot` | Static | `core` | Start or reuse a Minecraft bot, join a LAN world, and load casual personality from `profiles/<name>.json`. | No (lifecycle setup) |
| `bot_status` | Static | `core` | Process and in-game status plus compact log tail. | Yes (read-only) |
| `stop_bot` | Static | `core` | Stop the bot and any spawned MindCraft process. | No (lifecycle teardown) |
| `list_agents` | Static | `core` | List known bots and their in-game status. | Yes (read-only) |
| `get_state` | Static | `core` | Position, health, hunger, inventory, nearby entities/blocks, `nearest_place`, and current action. | Yes (parallel & in `batch_actions`) |
| `send_chat` | Static | `core` | Send a public Minecraft chat message via `!say` with cadence/duplicate guard. | Yes (parallel & in `batch_actions`) |
| `wait_for_chat` | Static | `core` | Wait for player chat (always prioritized first) or urgent wake events (`bot_disconnected`, `bot_restarted`, `bot_died`, `action_finished`, `stalled_idle`). | No (blocking waiter) |
| `solve_goal` | Static | `core` | System 1 zero-token GOAP prerequisite planner/executor and Behavior Tree status. | Yes (parallel with `send_chat`) |
| `batch_actions` | Static | `core` | Run multiple actions concurrently in one call (including `send_chat`, any command, `execute_plan`, `save_plan`, `get_state`, `equip_best_weapon`). | Yes (orchestrates parallel calls) |
| `run_command` | Static | `core` | Universal escape hatch to run any MindCraft command by name with structured params (supports `background: true`). | Yes (parallel with `send_chat`) |
| `load_skill` | Static | `core` | Load/unload on-demand skill packs (`combat`, `building`, `gathering`, `inventory`, `exploration`, `all`, `core`) with always-visible menu; defaults to additive `mode: "add"`. | Yes |
| `goTo` | Dynamic | `core` | Move to coordinates or a target player/location. | Yes (parallel & in `batch_actions`) |
| `follow` | Dynamic | `core` | Follow a named player. | Yes (parallel & in `batch_actions`) |
| `stop` | Dynamic | `core` | Stop the bot's current action immediately. | Yes (parallel & in `batch_actions`) |

### Combat Skill Pack (`load_skill({ skill: "combat" })`)

| Tool | Source | Pack | Description | Parallel with `send_chat` / `batch_actions` |
|---|---|---|---|---|
| `equip_best_weapon` | Static | `combat` | Equip the strongest carried weapon (swords > axes > bow). | Yes (parallel & in `batch_actions`) |
| `guard_player` | Static | `combat` | Guard a player with best weapon equipped and combat modes enabled. | Yes (parallel with `send_chat`) |
| `flee_from` | Static | `combat` | Evade away from a threat position or player onto dry ground without digging. | Yes (parallel with `send_chat`) |
| `set_mode` | Static | `combat`, `exploration` | Toggle a bot behavior mode (`self_preservation`, `self_defense`, `item_collecting`, etc.). | Yes (parallel with `send_chat`) |
| `attack` | Dynamic | `combat` | Attack a nearby entity or player. | Yes (parallel & in `batch_actions`) |
| `equip` | Dynamic | `combat`, `inventory` | Equip a carried item or armor piece. | Yes (parallel & in `batch_actions`) |
| `consume` | Dynamic | `combat`, `inventory` | Eat food or drink a potion from inventory. | Yes (parallel & in `batch_actions`) |
| `moveAway` | Dynamic | `combat`, `exploration` | Move a given distance away from the current spot. | Yes (parallel & in `batch_actions`) |

### Building Skill Pack (`load_skill({ skill: "building" })`)

| Tool | Source | Pack | Description | Parallel with `send_chat` / `batch_actions` |
|---|---|---|---|---|
| `build_architecture` | Static | `building` | Compile a parametric 3D architectural DSL into bottom-up layers with terrain grounding, BOM, support checks, and scaffold teardown. | Yes (parallel with `send_chat`) |
| `verify_structure` | Static | `building` | Deterministic 3D verifier comparing a saved `plan_id` or DSL spec against live world blocks. | Yes (read-only) |
| `save_plan` | Static | `building` | Save a building/excavation blueprint to disk for 0-token local execution. | Yes (parallel & in `batch_actions`) |
| `execute_plan` | Static | `building` | Execute a saved blueprint bottom-up at 0 LLM tokens with layer failure gating. | Yes (parallel & in `batch_actions`) |
| `list_plans` | Static | `building` | List saved blueprints and their progress. | Yes (read-only) |
| `inspect_shelter` | Static | `building` | Shape-agnostic 3D flood-fill shelter inspection (enclosed, roof holes, openings, doors, lighting). | Yes (read-only) |
| `break_block` | Static | `building` | Break a block at integer `(x, y, z)` with the best tool and verify removal. | Yes (parallel with `send_chat`) |
| `enter_building` | Static | `building` | Walk through doors to a walkable air spot near `(x, y, z)` without digging. | Yes (parallel with `send_chat`) |
| `job_status` | Static | `building`, `gathering` | Poll an async background job's status and result. | Yes (read-only) |
| `cancel_job` | Static | `building`, `gathering` | Cancel a running background job and stop the bot. | Yes (parallel with `send_chat`) |
| `placeHere` | Dynamic | `building` | Place a block at or next to the bot's current position. | Yes (parallel & in `batch_actions`) |
| `placeBlockAt` | Dynamic | `building` | Place a block at specific coordinates. | Yes (parallel & in `batch_actions`) |
| `fillBlocks` | Dynamic | `building` | Fill a 3D region with a block type. | Yes (parallel & in `batch_actions`) |
| `scanBlocks` | Dynamic | `building` | Scan a 3D volume of blocks around the bot. | Yes (read-only) |
| `blockAt` | Dynamic | `building` | Query the block at a specific coordinate. | Yes (read-only) |
| `describeBlocks` | Dynamic | `building` | Summarize nearby block composition. | Yes (read-only) |

### Gathering Skill Pack (`load_skill({ skill: "gathering" })`)

| Tool | Source | Pack | Description | Parallel with `send_chat` / `batch_actions` |
|---|---|---|---|---|
| `job_status` | Static | `building`, `gathering` | Poll an async background job's status and result. | Yes (read-only) |
| `cancel_job` | Static | `building`, `gathering` | Cancel a running background job and stop the bot. | Yes (parallel with `send_chat`) |
| `collectBlocks` | Dynamic | `gathering` | Gather blocks of a given type (auto-crafts/equips basic tools when possible). | Yes (parallel & in `batch_actions`) |
| `craftRecipe` | Dynamic | `gathering` | Craft an item and verify inventory delta. | Yes (parallel & in `batch_actions`) |
| `smeltItem` | Dynamic | `gathering` | Smelt items in a nearby furnace. | Yes (parallel & in `batch_actions`) |
| `clearFurnace` | Dynamic | `gathering` | Take finished items out of a furnace. | Yes (parallel & in `batch_actions`) |
| `getCraftingPlan` | Dynamic | `gathering` | Compute a crafting dependency plan for a target item. | Yes (read-only) |
| `digDown` | Dynamic | `gathering` | Dig downward safely to a target depth. | Yes (parallel & in `batch_actions`) |
| `goToSurface` | Dynamic | `gathering`, `exploration` | Navigate upward to the surface/sky. | Yes (parallel & in `batch_actions`) |
| `sow` | Dynamic | `gathering` | Plant seeds on farmland. | Yes (parallel & in `batch_actions`) |
| `till` | Dynamic | `gathering` | Till dirt/grass into farmland with a hoe. | Yes (parallel & in `batch_actions`) |
| `useOn` | Dynamic | `gathering` | Use an item on a target block or entity. | Yes (parallel & in `batch_actions`) |
| `showVillagerTrades` | Dynamic | `gathering` | Inspect available trades of a nearby villager. | Yes (read-only) |
| `tradeWithVillager` | Dynamic | `gathering` | Execute a trade with a nearby villager. | Yes (parallel & in `batch_actions`) |

### Inventory Skill Pack (`load_skill({ skill: "inventory" })`)

| Tool | Source | Pack | Description | Parallel with `send_chat` / `batch_actions` |
|---|---|---|---|---|
| `putInChest` | Dynamic | `inventory` | Deposit items into a nearby chest. | Yes (parallel & in `batch_actions`) |
| `takeFromChest` | Dynamic | `inventory` | Withdraw items from a nearby chest. | Yes (parallel & in `batch_actions`) |
| `viewChest` | Dynamic | `inventory` | Inspect contents of a nearby chest. | Yes (read-only) |
| `givePlayer` | Dynamic | `inventory` | Give carried items to a player. | Yes (parallel & in `batch_actions`) |
| `equip` | Dynamic | `combat`, `inventory` | Equip a carried item or armor piece. | Yes (parallel & in `batch_actions`) |
| `consume` | Dynamic | `combat`, `inventory` | Eat food or drink a potion from inventory. | Yes (parallel & in `batch_actions`) |
| `discard` | Dynamic | `inventory` | Drop unwanted items from inventory. | Yes (parallel & in `batch_actions`) |

### Exploration, Memory & Ops Skill Pack (`load_skill({ skill: "exploration" })`)

| Tool | Source | Pack | Description | Parallel with `send_chat` / `batch_actions` |
|---|---|---|---|---|
| `take_screenshot` | Static | `exploration` (vision) | On-demand compact first-person JPEG screenshot (disabled when `MCP_VISION=0`). | Yes (read-only) |
| `remember` | Static | `exploration` | Save a 6-tier TTL memory (`permanent`..`ephemeral`) for a bot. | Yes (parallel with `send_chat`) |
| `recall_memory` | Static | `exploration` | Recall persisted bot memories by query, category, or tier. | Yes (read-only) |
| `forget_memory` | Static | `exploration` | Delete a bot memory by key or id. | Yes (parallel with `send_chat`) |
| `get_bot_memory` | Static | `exploration` | Bot persistent profile, task, notes, and events (compact by default). | Yes (read-only) |
| `get_history` | Static | `exploration` | Recent turns and history for debugging. | Yes (read-only) |
| `stop_agent` | Static | `exploration` | Stop one bot by name while other bots keep playing. | No (lifecycle) |
| `set_mode` | Static | `combat`, `exploration` | Toggle a bot behavior mode. | Yes (parallel with `send_chat`) |
| `lookAt` | Dynamic | `exploration` | Look at a player or coordinates. | Yes (parallel & in `batch_actions`) |
| `dance` | Dynamic | `exploration` | Perform a short dance animation (watchdog emits `action_finished` when it stops). | Yes (parallel & in `batch_actions`) |
| `wander` | Dynamic | `exploration` | Wander around the local area. | Yes (parallel & in `batch_actions`) |
| `stay` | Dynamic | `exploration` | Hold position without wandering. | Yes (parallel & in `batch_actions`) |
| `moveAway` | Dynamic | `combat`, `exploration` | Move away from the current location. | Yes (parallel & in `batch_actions`) |
| `goToBed` | Dynamic | `exploration` | Find and sleep in a nearby bed. | Yes (parallel & in `batch_actions`) |
| `goToSurface` | Dynamic | `gathering`, `exploration` | Navigate upward to the surface. | Yes (parallel & in `batch_actions`) |
| `say` | Dynamic | `exploration` | Direct MineCraft `!say` command (prefer `send_chat` in core for cadence protection). | Yes (parallel & in `batch_actions`) |
