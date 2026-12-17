# MindCraft MCP — Engineering Roadmap

This file replaces the old failure inventory (commit `7650fbb`, still readable with
`git show 7650fbb:mcp/TODOS.md`). Every original ID **T01–T20** is kept below so nothing is lost.

## Working Rules

1. **Logic lives in `mcp/`.** `src/` is touched only when something is genuinely impossible
   or broken to solve inside `mcp/`; every such edit is minimal, explained in its commit message
   and listed in the "src/ changes" section at the bottom of this file.
2. **Live in-game verification before anything is marked verified.** Unit tests against fake
   sockets are not evidence. A step is `VERIFIED_LIVE` only after it was observed in the real
   world (LAN, `127.0.0.1:<port>`) — by a temporary mineflayer test player and/or by David.
   It is `DONE` only after David has seen it on his own screen.
3. **Test world:** Minecraft Java 1.21.4, survival mode, cheats allowed (bots may use
   cheat commands for test setup only — never as a substitute for the behavior being tested).
4. **One step at a time, clean commits.** Each step gets its own focused commit(s) on `develop`.
   No `git push` without David. Do not start a step before the previous one is solid.
5. **Honesty over polish.** If something does not work, write it down here as it is.

Status values: `PENDING` · `IN_PROGRESS` · `VERIFIED_LIVE` (seen working in game by the agent's
test player) · `DONE` (David saw it working).

## Rules David gave (still binding)

- Chat: public chat that names nobody goes to every bot; public chat naming one bot goes to that
  bot; whispers (`/msg`) go only to the recipient. David must not have to come back to the host
  chat to say "I wrote in Minecraft".
- Orders are general, not fixed phrases ("fight" today, "hit the pig" tomorrow, "perrea" after).
- Fights last 30 s+ and are real fights. Knockback is measured by hitting a bot with a mineflayer
  client and measuring how far its body moved.
- Building means bots placing blocks like players, not an instant `/fill`.
- Final check is an independent mineflayer evaluator, ~15 real minutes, that never reads the code.

---

## Step 1 — Baseline & clean startup — `VERIFIED_LIVE`

Ports, logs, survival + cheats config, spawning `andy` and `beto`.

Live verification:
- LAN port reachable; MindServer port `8080` free (or reused cleanly); MCP server starts on Node 20.18.1.
- `andy` and `beto` both join and stay connected (no join/leave loop) for several minutes.
- Spawn logs read; spam/errors recorded (see T10).

Result (2026-12-16, 18:40–18:43 UTC-5, world on `127.0.0.1:1024`, Java 1.21.4):
- Port 1024 LISTENING (javaw); 8080 free before start. MCP server ran on Node 20.18.1 (35 tools).
- `start_bot andy` → spawned `main.js` (MindServer on 8080), andy in game at ~36 s.
  `start_bot beto` → joined the same MindServer via `create-agent` ~6 s later.
- Both stayed `in_game` for 2 min of polling; Minecraft log shows clean joins (18:40:50, 18:40:59)
  and clean leaves only at `stop_bot` (18:43:00). No join/leave loop.
- Spawn log: only "Error with embedding model, using word-overlap instead" (expected: keyless mock
  model has no embeddings; harmless). No "The command has no name" in an idle session — the
  "Unknown or incomplete command" lines in earlier Minecraft logs came from old test scripting.
- Cheats: bots start with mode `cheat: false` (profile `assistant`). For test setup use
  `set_mode {mode:"cheat", on:true}` per bot; the world must have cheats allowed. No code change needed.
- How to reproduce: `scratch/harness.mjs --scenario=baseline` (git-ignored temporary harness, run with
  Node 20.18.1) or any MCP host calling `start_bot` with `lan_address: "127.0.0.1:<port>"` for
  `andy` then `beto`.

## Step 2 — Two-way chat with 2+ bots (T11) — `DONE`

- **T11** Chat MC ↔ host/bots, global and whisper, with routing.

Live verification (temporary mineflayer test player):
- a) Public chat with no bot name → reaches BOTH `andy` and `beto` in the MCP inbox.
- b) Public chat naming `andy` → routed to `andy` only.
- c) `/msg beto …` → only `beto`, never `andy`.
- d) `/msg andy …` → only `andy`, never `beto`.

Root cause (confirmed live before the fix, 18:47 UTC-5): with 2 bots in game, public chat produced
**no inbox entry at all**; whispers did. `src/agent/agent.js` drops open chat with
`if (serverProxy.getNumOtherAgents() > 0) return;` *before* `respondFunc`, the only place that printed
the message, and the MCP watcher (`bridge._pollSpawnLog`) only sees what agents print. The MindServer
never receives incoming chat either, so there was nothing to observe from `mcp/` without a 3rd player.

Fix:
- `src/agent/agent.js` (minimal, behavior unchanged): each agent prints every incoming player message
  once, tagged with its channel, before any gate: `<bot> chat-in public|whisper <user> : <text>`.
- `mcp/live.js` `parseChatInLine`; `mcp/bridge.js` `_routeChat`: one inbox entry per message with
  `channel`, `routed_to`, `heard_by`, `addressed`. Public: first line creates it, the other bots' lines
  add to `heard_by`; names a bot → routed to it, names none → routed to every bot in game. Whisper →
  only the recipient. Name match = exact word or edit distance 1 (was 2, which made "best" match "beto").
- The old "received message from" line now only feeds system / MCP / bot-to-bot entries (no duplicates).

Live result (18:52 UTC-5, temporary mineflayer player `tester_dv` on `127.0.0.1:1024`, andy + beto in game):

| Sent by tester | Inbox entry |
|---|---|
| public "hello everyone, step two test one" | channel public, routed_to [andy, beto], heard_by [beto, andy] ✅ |
| public "andy can you hear me" | routed_to [andy] ✅ |
| public "beto come look at this" | routed_to [beto] ✅ |
| public "this is the best day" | routed_to [andy, beto] (no false "beto" match) ✅ |
| `/msg beto secret for beto only` | channel whisper, routed_to [beto], heard_by [beto] only ✅ |
| `/msg andy secret for andy only` | channel whisper, routed_to [andy], heard_by [andy] only ✅ |

**Approved by David in game on 2026-12-16** (public, named and whispered chat routed correctly).

## Step 3 — Real order understanding (T20) — `DONE`

- **T20** General intent from in-game chat, no exact-phrase cases.

Live verification:
- Unknown chatter does NOT make bots run `come`/follow.
- Every player message reaches the MCP host (inbox / events) so the host model is the brain.

What changed (`mcp/` only):
- Removed `parseIntent` (Spanish keyword regexes) and the watcher that auto-ran actions, including the
  `come` fallback that made unknown chat send the bots to the player.
- Player chat is surfaced only: inbox entry + `player_chat` event + new tool `wait_for_chat`
  (returns as soon as a player speaks, or `timed_out` after ≤55 s). The host model decides.
- `set_chat_watch` now only toggles the MCP-side reflex "step away from a human who hits you" (Step 6).

Live result:
- 18:52 UTC-5, temporary player `tester_dv`: "hola", "ven aca", `/msg beto veni pa aca`, "bailen",
  "andy the weather is nice" all arrived routed correctly; andy moved 0.00 blocks after each (beto only
  moved from Mindcraft's own mob reflexes: fighting zombies, fleeing a creeper, one death).
- 19:16–19:26 UTC-5, David played while an external brain (the agent, by hand) read `wait_for_chat`-style
  chat and drove the bots: understood Spanish and French by meaning ("vengan", "allez suis-moi",
  "métete en algún cuerpo de agua", "ve donde andy", "corre de beto", "vengan ambos, dile a beto"), routed
  public/whisper correctly, and the bots moved and answered in chat. **Approved by David in game on
  2026-12-16** ("responden bien"). The in-chat replies used a temporary, uncommitted relay in
  `src/models/mock.js` (see Step 4).

## Step 4 — Brain loop: immediate first action, then think and refine while acting (T21) — `DONE`

- **T21** David's definition (2026-12-16, corrected): **every message goes through a model** — never
  hardcoded "simple orders" or keyword fast paths, because orders come in any language and can be
  multi-step (David tested in French on purpose so nothing is test-maxed). When an order arrives:
  1. **The first action is immediate, like a quick thought.** A fast, cheap model with a tiny context
     (the message, the bot's name, position, nearby players/entities, a short recent history, a compact
     command list) returns one first action + a short reply. It runs at once, without waiting for the
     command's result. Target: first movement/command ≤ ~2 s after the message.
  2. **Then the model keeps refining while the bot is already acting:** a planner call (same or stronger
     model) turns the order into a multi-step plan and the loop executes it step by step, adjusting as
     new chat or state arrives. Example: "ven aquí, sígueme, vamos a construir una casa" → the bot starts
     walking to the player immediately, then follows, then works on the house, refining as it goes.
  3. **A new order interrupts or replans** ("para", "stop", "arrête", or a different order).
  4. **Fast and cheap:** small per-message context, no long chat session, model configurable. The last live
     session took 9–12 s per reply and burned David's credits.
  5. **Two-way:** the bots answer in game chat as themselves (a clean "say as bot" path, replacing the
     temporary `[[say]]` relay in `src/models/mock.js`), and David never has to come to the host chat
     to say "I wrote in Minecraft" (his original T11 wording: "debe leerse y reaccionarse desde Minecraft,
     sin venir a este chat a avisar"; compound intents "se ejecutan en orden").
  - Related originals: **T05** (long actions must not block: answer at once, keep acting, collect the
    result later) and **T09** (the bot must not stand still while the AI thinks).
  - The persistent loop lives in `mcp/`, owned by the MCP server process.

Live verification: David sends 10+ orders in Spanish, English and French — single, multi-step, and an
interrupting "para"/"stop" — by public chat and whisper. The first visible action starts in ~2 s or less
(measured), the reply appears in chat, multi-step orders progress step by step, "stop" stops at once,
and the model cost per message stays small (tokens logged per call).

Built (`mcp/brain.js`, wired in `mcp/server.js`; `mcp/bridge.js` chat listeners + 250 ms log tail):
- Persistent loop inside the MCP server process. Each routed player message → **reflex** call (fast model,
  ~850–1000 prompt tokens: message, bot name/pos/hp/activity, nearby players/bots/entities, inventory,
  last 6 history lines, one-line command list) → reply via `say` + first command fired at once (no ack wait).
  If `plan: true` → **planner** call → ≤6 steps executed in order (after the first action ends or 25 s),
  replanned after a failure or when the planner asks to continue (≤4 rounds). A new message bumps the bot's
  generation: any old plan stops. No keyword fast paths: every message goes through the model.
- Model: OpenAI-compatible endpoint, default OpenRouter `google/gemini-3.1-flash-lite` for reflex and planner
  (`MINDCRAFT_BRAIN_MODEL`, `MINDCRAFT_PLANNER_MODEL`, `MINDCRAFT_BRAIN_ENDPOINT`, `MINDCRAFT_BRAIN=0` to
  disable). Key from env or `keys.json` (`OPENROUTER_API_KEY`), never logged. Tools: `brain_status`, `set_brain`.
- `src/agent/commands/actions.js`: new `!say` command (instant, not an action, does not interrupt) — the only
  way for an external brain to speak as the bot; replaces the temporary `[[say]]` relay in `mock.js`.

Live result (19:41–19:48 UTC-5, temporary player `tester_dv`, measured from the player's side): chat reply
0.92–1.82 s; first visible movement 1.39–2.44 s; "stop" → bot stopped moving 1.5 s later; Spanish/English/French,
multi-step ("vengan, síganme y luego hagan una casita") and interrupts worked; whispers reached only their bot.
Cost ≈ $0.0003 per reflex call. **Approved by David in game on 2026-12-16** ("mejoró bastante la velocidad").
Known gaps: a bot already next to the player does not visibly "come"; both bots may say the same line;
Mindcraft's own reflexes (mobs, self-preservation) can pull a bot off an order; building is Step 8.

## Step 5 — Two-way events to the brain (T22; with T04, T12) — `DONE`

- **T22** Bilateral communication also means the game talks to the brain, not only chat: when David kills
  or hits a bot, the brain currently never finds out. Push death, damage (with attacker), respawn and
  disconnect events into the same brain loop as chat, as they happen, so the bots can react ("¿por qué me
  matas?", come back, defend, flee). Includes **T04** ("si el bot muere nadie se entera" → a `bot_died`
  event without having to ask) and **T12** attribution ("el daño queda atribuido a sus posibles fuentes");
  feeds Step 6 (T07).

Live verification: David hits one bot and kills another; within ~2 s the brain gets damage/death/respawn
events with the right attacker and the bots react visibly and say something about it.

What changed:
- `src/agent/agent.js`: two tagged log lines, `<bot> game-event hurt <attacker> : health N` (mineflayer
  `entityHurt` + the 1.20+ `damage_event` source) and `<bot> game-event respawn`. Deaths were already logged
  with the killer (`Agent died: ...`).
- `mcp/live.js` `parseGameEventLine`; `mcp/bridge.js` turns them into `game_hurt` / `game_died` / `game_respawn`
  events (+ `bot_disconnected`) and calls in-process event listeners.
- `mcp/brain.js`: last 45 s of game events of every bot go into each model call as "Recent game events";
  a hit by a player/bot or a death triggers a reflex call marked "GAME EVENT, not chat" (throttled: one line per
  type/bot/attacker per 3 s, one reaction per bot per 6 s; the hit that kills is folded into the death).
- `mcp/server.js`: the old MCP "hit → step away" reflex is off while the brain is on.

Live result (20:05–20:07 UTC-5, temporary player `tester_dv`, 2 bots and 1 bot): hit → the hit bot complains in
1.2–1.8 s, the other bot stays silent; `/damage ... by tester_dv` kill → one death complaint in 1.2–1.4 s, respawn
seen; reply language follows the last order (French). **Approved by David in game on 2026-12-16** ("funciona
bastante bien"). Known gaps: on a hit the bot only talks — it stands still, does not look at the attacker
(→ Step 6); a public order right after a hit on one bot is still answered by both (→ T23); after a kill it
sometimes answers with a generic "I don't want to fight" instead of a complaint about being killed (polish).

## Step 6 — Real knockback & 30 s+ fights (T07, T14) — `PENDING`

- **T07** Fights bot-vs-bot and against any target; visible knockback.
- David's feedback after Step 5 (2026-12-16, in game): "le pego y se queda ahí quieto y no me ve y no hace
  nada". The fast-thought idea applies to events too: on being hit the bot must react **physically and at once,
  without waiting for the model** (knockback that actually moves it, turn to the attacker, start to run / step
  back), while the brain call runs in the background and then decides (complain, flee, fight back...). Old notes
  (`git show 7650fbb:mcp/TODOS.md`, failure 7) already said: a reaction that arrives 12 s later "no es knockback",
  and the suspected root is that pathfinder/pvp cancel the hit velocity at once — never measured.
- **PVP is broken** (David): "a veces son pacifistas, elijo que pegue y no quieren pegar, el PVP no está
  funcionando, se rehúsan a pelear". Ordered fights ("pégale a beto", "andy, attack me", bot vs bot) must
  start and last 30 s+ like a real fight (both move, hit, take damage), not one command that ends in 4 s.

Live verification:
- A mineflayer client hits a bot; the bot's position changes measurably right after the hit.
- Bot-vs-bot fight lasts ≥30 s with both bots moving and taking damage.

## Step 7 — Dance, wander, idle behavior (T08a, T08b, T09) — `IMPLEMENTED, awaiting David's in-game test`

Two separate behaviors (David, 2026-12-16), plus idle:
- **T08a Dance** — what a player does when dancing: spam sneak/shift (crouch toggle over and over), click/swing at the
  air, jump around. Must look like that. Old note: "No bailan (ese shifteo salvaje)"; "bailen" hoy, "perrea" mañana —
  understood by meaning (model), not keywords.
- **T08b Wander** — walk around casually to pass time: sometimes in circles, an occasional jump or crouch. **A wandering
  player never breaks blocks: wander must never mine, break or place anything.** The old wander (go to one spot, then
  another, stop) is not it.
- **T09** The bot must not stand frozen while the model thinks.

Live verification: a player watching sees the crouch-spam dance with clicks and hops; a bot told to wander walks around
continuously (circles/curves, look-arounds, a jump or crouch now and then) and no block changes; a bot turns to whoever
talks to it at once.

Built on branch `swarm/dance` (not merged, not tested in game yet):
- `src/agent/library/moves.js` + 3 commands in `src/agent/commands/actions.js`. src/ was necessary: sneak, jump,
  strafe, swing and look are mineflayer control states no command exposed, and only the bot process owns the body.
  - **`!dance(seconds=15, style=mix|shift|jump|spin)`** (T08a) — faces the nearest player. `shift` = crouch toggled
    every 120 ms with an arm swing every crouch and head bobbing; `jump` = hops in random directions (only where the
    landing is safe, else on the spot) with swings and mid-air crouches; `spin` = quick turn swinging + crouch; `mix`
    = shift, jump, shift, spin, shift, jump... Real action: `!stop` / a new order ends it; pauses the `unstuck` mode;
    releases every key at the end. Only presses keys: breaks nothing.
  - **`!wander(seconds=60, radius=10)`** (T08b) — loops without stopping: pathfinder strolls to spots around the
    start (digging, towering, scaffolding and parkour **off**), free walking in small circles or lazy curves (walk keys +
    turning; steps up 1 block, turns away from walls, 2+ block drops, water and lava), short look-arounds (sometimes at
    a player); between segments sometimes a jump or a few crouches. Goes back toward the start when past the radius.
  - `!glance(player_name)` (T09) — instant, not an action (like `!say`): turns the head without interrupting.
- `mcp/brain.js`: dance and wander are in the model's command list; one rule line says dancing in any language/slang
  (perreo/twerk/shifting) is `dance` (style `shift` for perreo) and casual walking around / passing time is `wander`,
  a different thing. The model decides — no keyword path. **T09:** when a message (or a hit by a player) arrives the bot
  glances at the speaker *before* the model answers, then the first action follows as before. `glance` is hidden from
  the model's list.
- `mcp/bridge.js` / `mcp/server.js`: the `dance` (new `style` param) and `wander` MCP tools and the idle-wander timer
  run the bot-side commands.
- Idle life: Mindcraft's own `idle_staring` mode (on by default, not overridden by mcp) makes an idle bot look at nearby
  entities; `set_idle_wander` makes it wander when idle.
- Unit tests `mcp/tests/unit/moves.test.js` (fake bot: crouch spam + swings, interrupt, circle walking with keys, never
  digs/places, step-up/wall/drop/lava detection, glance before the model call). Not in-game proof.

Known gaps: whether other players see the 120 ms crouch toggles smoothly is unmeasured; free circle walking checks only
the block straight ahead (it can brush a corner); while following/walking the pathfinder overrides the glance; an idle
bot does not walk on its own unless `set_idle_wander` is on (by design).

## Step 8 — Block-by-block building (T18) — `IMPLEMENTED, awaiting David's in-game test`

- **T18** Construction with a plan and verification; no instant cheat fill as "building".

Live verification: on a spoken order, bots build a wooden house with a crafting table and
furnace by placing blocks; the result is checked block by block.

Implementation (2026-12-16, branch swarm/build, NOT tested in game yet — unit tests with a fake world only):
- `mcp/builder.js`: `planWoodenHouse` (5x5 outside, 3-high walls, flat roof, door in the middle of the wall
  facing the player, crafting table + furnace inside; order = walls bottom-up corners first, roof from the edges
  inwards, so every block has support), `materialsFor`, and `buildHouse`: site 3 blocks east of the player who
  asked -> wood type (inventory or nearest tree) -> foundation planks where the ground has holes -> collect logs ->
  craft planks / crafting table / door -> wooden pickaxe + 8 stone -> furnace -> clear the inside -> place every
  block with `!placeBlockAt` (by hand, never /setblock) and read it back with `!blockAt` (1 retry) -> final
  read-back of every block -> report {built, placed, verified_at_end, missing_by_role, failures}.
- Brain: `buildHouse(wood?)` is an mcp-side command offered to the reflex and the planner. The reflex fires it as the
  first action (the bot starts gathering at once); any newer order (e.g. "paren") cancels it between blocks; at the
  end the bot says one honest line in the order's language built from the real report. `fillBlocks` and
  `placeBlockAt` are hidden from the models so they cannot "build" with /fill or with 6 loose steps.
- MCP tool `build_house` (same builder). The old `buildDirtHouse` (cheat mode + /fill) is removed.
- Known gaps: flat roof, one fixed size; no terrain levelling beyond filling holes (trees/slopes in the footprint are
  broken/filled block by block); the pathfinder may dig through a wall if the bot gets boxed in; from scratch it needs
  ~22 logs + 8 stone (several minutes); the furnace is skipped (and reported) if no stone is reachable; with 2 bots
  both may start building (T23) — test with one bot named.

## Step 9 — Remaining polish — `PENDING`

Each verified live on its own:
- **T01** Vision/surface awareness actually used for acting.
- **T02** `fillBlocks` must not disconnect the bot.
- **T03** Readable disconnect reasons; no lost actions.
- **T04** Death notification to the host → done as part of Step 5 (T22).
- **T05** Long actions do not block the host (async jobs).
- **T06** Multi-bot start and real coordination.
- **T10** No junk in game chat ("The command has no name", echoes).
- **T12** Bots talking to each other + attribution of who hit/said what.
- **T13** Per-bot persistence across sessions/days.
- **T14** Defend the player; PvP with best weapon.
- **T15** Smarter survival (flee, eat, avoid lava).
- **T16** Water-drop (MLG) — not implemented at all yet.
- **T17** Follows counts/instructions exactly (verified inventory deltas).
- **T19** A second MCP instance attaches to a running bot.
- **T23** (new, David 2026-12-16, refine at the end) **Per-bot / per-player awareness of who an action or
  message is for.** Example: David hits andy and then says "ven" → both bots come, because neither
  understands the hit was aimed at andy. With one bot this does not matter; with David + a friend + a bot,
  the bot must know when a hit or a message is meant for it (who hit whom, who is addressing whom, which
  player is talking to which bot). Overlaps with T22 (events reach the brain) but is about *attributing*
  events and messages per bot and per player in each bot's context. Low priority: basics first.

## Step 10 — Final 15-minute independent live evaluation — `PENDING`

A fresh mineflayer evaluator (not the bridge, does not read the code) joins, talks to the bots
by public chat and whisper, orders the wooden house, measures knockback, watches a 30 s+ fight
and grades every item above as a player would. Under ~15 minutes means something is faked.
If it fails: honest write-up here, nothing marked done.

---

## Live test log

(Exact observations per step, newest last.)

## src/ changes (and why)

- Step 2: `src/agent/agent.js` — `logChatIn`: prints `<bot> chat-in <public|whisper> <user> : <text>` for
  every incoming player message before the multi-agent gate. Needed because the gate drops open chat
  before anything is printed or emitted, so `mcp/` cannot see it (the only alternative was a 3rd player
  in the world). The agent's own answering behavior is unchanged.
- Step 4: `src/agent/commands/actions.js` — `!say` command (instant, does not interrupt the current action).
  Nothing in `mcp/` can make a bot speak in game chat.
- Step 8: `src/agent/commands/actions.js` — `!placeBlockAt(type,x,y,z)`: places one block at exact coordinates
  from the inventory (`skills.placeBlock(..., dontCheat=true)`); "air" breaks it. No existing command could place at
  coordinates (`!placeHere` = own feet, `!fillBlocks` = /fill), so block-by-block building from `mcp/` was impossible.
- Step 5: `src/agent/agent.js` — `game-event hurt <attacker>` / `game-event respawn` log lines. Who hit the bot
  is only known inside the agent process (mineflayer `damage_event` source); nothing printed or emitted it.
- From earlier work (pre-roadmap): `src/agent/agent.js` — MCP-issued commands do not announce
  themselves / echo results in game chat. `src/process/agent_process.js` — `windowsHide: true`.
