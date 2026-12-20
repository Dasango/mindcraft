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
- Verify step by step, in game, with David. (2026-12-16 21:17: David removed the final 15-minute evaluation; it is no longer needed.)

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

## Step 6 — Real knockback & 30 s+ fights (T07, T14) — `IMPLEMENTED, David: "bastante bien" (not committed on develop)`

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

Root causes found (measured live, 2026-12-16): (1) mineflayer divided the server's knockback velocity by 8000 a second
time (node-minecraft-protocol already gives blocks/tick) → a hit moved a bot 0.00 blocks, even a plain mineflayer
client; (2) the refusals were the brain prompt ("¡Ni loco! No voy a pegarte"), and `attack {entity_type:"beto"}` was
not a player target; (3) Mindcraft's `unstuck` mode took a fight in one spot for being stuck and walked the bot out at ~21 s.

What changed: `src/utils/mcdata.js` real velocity on the bot's own body; `src/agent/agent.js` hurt line carries bot and
attacker positions; `mcp/brain.js` instant dodge without a model (run ~5 blocks straight away from a player/bot
attacker, not while fighting), fight-friendly prompt ("never refuse"), bot names as entity types → player, no per-hit
reaction calls during a fight, `unstuck` off while an attack runs.

Live result (20:33–20:38 UTC-5, temporary player `tester_dv`): knockback 0.40 blocks at 116 ms, 0.62 at 242 ms, then the
dodge to ~3 blocks by 0.75 s (before: 0.00); "andy, attack me" → first hit 1.55 s, 58 hits in 35.5 s, stops 1.3 s after
"andy stop"; "andy y beto peleen entre ustedes" → mutual hits every ~0.8 s for 50 s+, both stop on "ya paren".
**David in game, 2026-12-16: "parece que está bastante bien"** — on branch `swarm/combined`, not yet committed on develop.
Known gaps: bare-fist bot-vs-bot never ends (regen at full food outpaces 1-damage hits); little movement in bot-vs-bot.

Refinements David asked for (later — "epic fights" at the end of the roadmap):
- **T07a** The brain must see its own bot's health and what is near it (items on the ground, weapons). David threw swords
  on the ground and said "fight": they fought bare-handed instead of picking them up first (later one picked one up by
  chance). Pick up nearby weapons/useful items before a fight, equip the best weapon (overlaps T14).
- **T07b** A lightweight, semi-continuous "system thinking process": a cheap model call only when something happens near
  the bot (items dropped nearby, things it hears, players/mobs approaching), so it reacts without being spoken to.
  Builds on T09/T21/T22.
- **T07c** Fights are decent but a bit dumb: at low health Mindcraft's self_preservation says "I'm dying" and both bots run
  away. Sometimes they should risk it and keep fighting (e.g. a per-fight courage, or fleeing only when clearly losing).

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

## Step 9 — Remaining polish — `IN_PROGRESS`

Swarm worker, branch `swarm/polish` (2026-12-16, 20:32–21:15 UTC-5). Unit-tested only (`mcp/tests/unit/polish*.test.js`);
**nothing below has been seen in game yet** — each is `IMPLEMENTED, awaiting David's in-game test`:
- **T10** `18f018d` — MCP bots start with `narrate_behavior: false` (no "Picking up item!", mode lines, "Exiting."/"Restarting.");
  brain chat gate drops junk ("The command has no name", "... is not a command"), lines starting with `!`/`/`, a bot repeating
  itself within 15 s, a second bot saying the same line within 6 s, and more than 3 lines per bot in 6 s.
- **T13** `339ce89` — brain memory per bot in `mcp/data/bots/<name>.json` (`meta.brain`): last 10 lines, last goal; after a
  restart these plus personality and notes go back into the model context. A last goal is context only, never auto-resumed.
- **T17** `2968685` — planner sees the measured inventory delta since the order each round, must not stop before a named count
  is met, and gets one VERIFY round after item work; the finished goal + real delta goes into memory.
- **T15** `e95858d` — cowardice (flee from mobs) on only after 15 s idle, off the moment any action fires; health/food in context;
  survival rule (keep the order, step away only at health <= 6, never path through lava). Gap: Mindcraft's own
  `self_preservation` still interrupts for lava/fire/drowning/low health (on purpose) and may still flee some enemies at night.
- **T03** `6c22c4a` — readable disconnect reasons (LAN closed, timeout, kicked by operator, duplicate name, invalid movement,
  port not open...), given to the bot that actually left (was: first spawned bot, twice, or "see bot log"). "No lost actions" not done.
- **T19** `fecad1b` — `mcp/data/running.json` lets a second MCP instance tail the running bots' log (new lines only); server connects
  at startup and every 5 s; brain lease `mcp/data/brain-lease.json` so only one instance answers chat (takeover after 10 s).
- **T02** `e6fea49` — every `fillBlocks` (brain, dynamic tools, run_command) goes through the bot-in-box guard with move_out;
  occupancy uses the body (±0.3 wide, 1.8 tall).

Still open in Step 9:
Each verified live on its own:
- **T01** Vision/surface awareness actually used for acting. — `IMPLEMENTED, awaiting David's in-game test` (3e969e4): every model call gets "Around you: standing on X, feet in Y, head in Z, above you: W / open sky" from the bot state, plus a rule to act on it (get out of water/lava first, goToSurface when roofed and asked to go out, never dig straight down). Gap: no picture/vision model; only the blocks at the bot and the column above it.
- **T02** `fillBlocks` must not disconnect the bot.
- **T03** Readable disconnect reasons; no lost actions.
- **T04** Death notification to the host → done as part of Step 5 (T22).
- **T05** Long actions do not block the host (async jobs). — `IMPLEMENTED, awaiting David's in-game test` (no new code): the host already has start-without-waiting commands with `job_id` + `job_status` and `run_parallel`; the brain fires actions without awaiting them, so a long job (building, collecting) never stops it from reading the next chat line, and a newer order cancels it. Check: order a house, then talk to the bot while it gathers.
- **T06** Multi-bot start and real coordination. — `IMPLEMENTED, awaiting David's in-game test` (efb37e9): start = `start_bot` per name on the same MindServer (the test holder starts andy+beto). Coordination: each bot's model sees "Other bots now: <bot> doing <action> (plan: ...), last said ..." and a rule to split multi-bot orders, not duplicate them, and to ask another bot by name. Gap: no central planner; splitting depends on the model.
- **T10** No junk in game chat ("The command has no name", echoes).
- **T12** Bots talking to each other + attribution of who hit/said what. — `IMPLEMENTED, awaiting David's in-game test` (efb37e9): when a bot names another bot in what it says, that bot hears it as bot chat and answers/acts through its own brain; at most 2 hops and one hop per pair every 4 s (no endless bot chatter); a bot line does not cancel the listener's current order unless it decides to act. Hit attribution is Step 5 (T22); per-player attribution stays T23. Unit tests: `mcp/tests/unit/bot_talk.test.js`.
- **T13** Per-bot persistence across sessions/days.
- **T14** Defend the player; PvP with best weapon.
- **T15** Smarter survival (flee, eat, avoid lava).
- **T16** Water-drop (MLG) — not implemented at all yet. Not reached on 2026-12-16 (needs a src skill: equip a water bucket and place it under the bot in the last ticks of a fall, then pick the water back up).
- **T17** Follows counts/instructions exactly (verified inventory deltas).
- **T19** A second MCP instance attaches to a running bot.
- **T23** (new, David 2026-12-16, refine at the end) **Per-bot / per-player awareness of who an action or
  message is for.** Example: David hits andy and then says "ven" → both bots come, because neither
  understands the hit was aimed at andy. With one bot this does not matter; with David + a friend + a bot,
  the bot must know when a hit or a message is meant for it (who hit whom, who is addressing whom, which
  player is talking to which bot). Overlaps with T22 (events reach the brain) but is about *attributing*
  events and messages per bot and per player in each bot's context. Low priority: basics first.

## Step 10 — Thinking, memory and ambiguous tasks (David's in-game test, 2026-12-16 21:00–21:17) — `PENDING`

David tested the united `develop` build with andy and beto. Dance and wander themselves are fine
("el baile y eso, ya está bien", "el wander en sí sí está bien"). What fails is thinking: multi-step
orders, ambiguous goals, seeing what is around, and coordination. Nothing here is fixed yet.
Recorded only, to fix later, one item at a time, verified by David in game.

- **T24 Remember the whole order across several actions.** `vengan acá a bailar`: andy started dancing where it
  stood and never came (reflex chose `dance` with `plan:false`, so the `come` part was dropped); beto went first.
  When an order has two or more parts, the bot must keep all of them until each is done, in a sensible order.
- **T25 A thinking module for ambiguous, creative decisions.** Minecraft is ambiguous: a goal like `traigan
  materiales para hacer una casa` can be done many ways, and every world and situation is different. Bots should
  weigh several possible actions at once, given the surroundings, instead of following one fixed recipe.
  Observed: they collected some wood and then stopped and stood still, forgetting the task; told only to bring
  materials, beto decided on its own to build a house, and kept building one without being asked; andy stood
  still for no clear reason. Long-context agent frameworks already deal with this kind of planning; look at how
  before designing it. The bot must never be left idle with an unfinished goal.
  **David, 21:23: this is NOT one step.** It is very hard and must be thought through very carefully, then
  broken into smaller pieces before any of it is built. What it has to handle:
  - **Changing, active, reactive.** The task can change at any moment, and the bots must adapt right then,
    not finish an old plan.
  - **Negotiate a plan together.** "Let's make a house": while they work out how, one may decide to make a
    furnace and a pickaxe and build it of stone, while the other goes to chop wood. They must talk to each
    other and agree (stone and wood? who does what?) instead of each following its own idea.
  - **React to David changing his mind mid-task.** While they build, he may say the spot is not nice, or point
    somewhere else. A bot should be able to suggest ("I'll go over here"), and another to say what it will do
    meanwhile ("I'll stay here and chop wood, tell me when you are ready").
  - **Own subgoals found on the way.** Sent to get lava in a bucket, a bot finds diamonds: it may mine them
    "while I'm here" and save a future goal for itself (make a chestplate), without dropping the lava task.
  Observed again at 21:23: one bot made about 30 doors, forgot it was making doors, and built a house; the
  other came and built its own house. David had said HE would make the house, and they forgot about him.
  Communication between them is very bad.
- **T26 Use what is already there (nearby items and materials).** David had left a pile of dark oak wood right in
  front of them; they went off for oak wood instead and did not see it. He put wood down and they went elsewhere.
  Before gathering, check inventory and nearby dropped items / placed blocks / chests, and use any wood type that
  works. Extends T07a (brain sees nearby items) and T01 (vision).
- **T27 Use the right tool.** A bot chopped wood with a stick instead of an axe. Equip the best tool for the job
  (axe for logs, pickaxe for stone); craft one if it has the materials and it is worth it.
- **T28 Ask or look instead of assuming, and talk less.** Told to bring materials to help him, beto said `ahora que
  tengo los materiales, continuaré con la construcción de la casa` and built its own house. It should have asked
  where the house is, or come to David and seen what he was building: he was building with wool and wanted them
  to take the wool out and put in the materials they gathered. Bots talk too much and narrate nonsense
  (`voy al colector que entre dos troncos`); a short line like `voy a traer materiales` is enough.
- **T29 Notice items the player gives.** David gave beto the wood it had asked for, and beto stood still: nothing
  told the brain it had received items. Same gap as hits before T22. Inventory pickups (items thrown or handed
  over by a player) must reach the brain as events, so it continues the task. Related to T07b.
- **T30 Never stand idle: wander by default.** A bot with nothing to do should wander like a real player who just
  joined, not freeze. Seen: andy idle, beto idle while waiting for wood andy went to get, beto idle after being
  given wood. Wander itself is fine.
- **T31 Wander radius error.** In game: `radius of wander must be in 3 to 32, but was given 50`. The planner asked
  for `wander` radius 50 (21:09:35) and 30 is also over the max. Clamp the radius (and any other bounded
  parameter) before calling, and tell the model the limits.
- **T32 Crafting errors and losing the plan.** In game: `Invalid item type blanks` (probably `planks`) and
  `craftRecipe` `num` `must be in 1 to 9007199254740991, but was given 0`. Builder logs show
  `craft oak_planks x0` when it had no logs. Afterwards beto lost track of what it wanted: it made about seven
  doors and a pile of planks that were not part of the house. Later David counted about 30 doors; it forgot
  it was making doors and built a house. Do not craft with count 0 or an invalid item name,
  and do not craft extras (doors, furnace) that the task does not need.
- **T33 Real coordination between bots on a shared task.** Told to make a house and help him, they did not
  coordinate. Beto ran out of wood and stood still while andy went to get more. Andy came back, did not notice
  the house beto had built, and built a different house somewhere else. Bots should share one goal and one site,
  see what the other already built, and split the work. They must also keep David's own role: he said he
  would make the house, and they forgot about him and each built their own. Except when the situation calls for separate work:
  not every case is the same. Builds on T06.
- **T34 Long-term memory and personality, cheap in tokens.** Persistent memory is still weak (T13 keeps only the
  last 10 lines and last goal). It should let bots keep goals, places, what was built, and preferences over time
  (for example a bot that likes building). Personality must not be re-sent in full on every decision: keep the
  per-decision context small so it costs almost nothing.
- **T23 (add to the end, as already noted)** Global chat: sometimes both bots answer when it is obvious who David
  is talking to (e.g. `quieres madera` and `dale terminala` were answered by both). Refine who a message is for
  from context (who he just gave items to, who he is looking at, who is doing the task), not only from names.

### Follow-up issues from David's single-bot test with Mateo (2026-12-17 22:37–22:49, port 61678, uncommitted T24/T26-T32 build)

Most of T26–T32 worked better, but these concrete bugs remain (all logged from live test + `scratch/brain.log`):
- **T35 Suppress ALL raw errors/logs in Minecraft chat + clamp `goTo.closeness`.** In game chat still showed
  `Param 'closeness' of goTo must be in [0, Infinity), but was given -0.001`. No command validation error, stack,
  or internal log must ever print to Minecraft chat; clamp `closeness >= 0` (and every numeric param) before sending.
- **T36 "Stop" / task cancellation must actually stop the running Mindcraft action.** When David said `ya para de
  recolectar` (and when he corrected `solo era una mesa de crafteo y un horno`), reflex answered in chat with
  `action: null`, which left the previous `collectBlocks` running so Mateo kept chopping trees. Saying stop or
  cancelling/changing a task must send `!stop` to Mindcraft.
- **T37 Self-pickup event loop.** `bot_pickup` fired while Mateo was collecting logs inside `buildHouse` and right
  after crafting a furnace (`Mateo picked up: 1 furnace`), triggering reflex calls that cancelled/restarted
  `buildHouse` 6 times in a row and hijacked active plans. Suppress pickup events for items gained from the bot's
  own running/just-finished actions (collecting, crafting, building).
- **T38 Do not hallucinate completed actions (verify placement/inventory).** Told to place the crafting table and
  furnace, Mateo said "¡Aquí tienes, ya los puse para ti!" when nothing was placed. Also asked how much stone he
  had (`cuántas rocas tenía`) and gave no answer at all.
- **T39 Smooth `wander` movement.** Wander works, but looks laggy/jerky (step-pause-step instead of fluid walking).
- **T40 Creative-mode awareness in combat (brain).** Hit by a player in Creative mode, Mateo kept swinging back
  endlessly without realizing the player cannot take damage.
- **T24 still failing on mid-task changes:** switching from "house" to "just crafting table and furnace" still made
  Mateo lose track and keep chopping wood (tied to T36/T37 and the upcoming T25 thinking module).

### Planned next fixes from David's test with Mateo (2026-12-19 10:29, port 49204, after T35–T40)

Order when we resume (start with T41 on its own):
- **T41 Investigate and fix laggy / choppy bot movement everywhere (top priority next).** The bot stutters between
  steps not only during `wander` (T39) but also during normal walking. Diagnose the real root cause before
  guessing: check Mindcraft/Mineflayer tick loop, `full_state` / `state-update` polling cost (e.g. nearby block
  scanning inside `full_state.js` running on every state tick!), pathfinder replanning frequency, physics tick rate,
  or socket/network overhead.
  - **DONE (approved by David in game 2026-12-19 ~18:50 UTC-5, port 59665: "okey bastante bien").** Root causes, measured live:
    1. Main cause: the T26 nearby-notable-blocks scan inside `getFullState` (`src/agent/library/full_state.js`) used
       `getNearbyBlockTypes`/`findBlocks` over every non-air block within 16 blocks and took ~300-360 ms per call. The MindServer
       state stream polls it every second on the bot's main thread, so physics froze ~350-400 ms once per second.
       Fix: `getNearbyNotableBlocks` reads chunk section palettes, skips sections without notable blocks and reads raw
       state ids otherwise (~3-7 ms), caches the result for 5 s while the bot stays within 4 blocks, and falls back to
       `findBlocks` if the chunk format has no readable sections. Same data as before.
    2. Secondary: the 50 ms position-packet throttle in `src/utils/mcdata.js` dropped packets while walking and turning
       (12 dropped in 8 s) and resent the older packet captured when the timer was set. Fix: keep the newest
       position/position_look and the newest look, and flush them together (merged into `position_look` when both wait).
    src/ touched: `src/agent/library/full_state.js`, `src/utils/mcdata.js` (the work runs inside the bot process, so mcp/ cannot do it).
    Test: `mcp/tests/unit/stutter_t41.test.js`. Note: its "fast" test (avg < 25 ms) is timing-sensitive and can fail
    (25-27 ms) when all unit files run in parallel under load; alone it passes.
- **T42 Rethink item pickup triggers (no unprompted pickup reflexes).** Picking up an item off the ground must NOT
  blindly trigger a brain reflex on every pickup — otherwise every broken or stray block causes unwanted reactions.
  Observed: David threw a block without saying anything; Mateo said "Claro, aquí tienes" and threw it right back.
  Only react to a pickup when the player asked for/gave items in context, or the bot itself decided/needed to
  collect it (otherwise silently record it in inventory/context without firing an unsolicited action).
- **T43 Upgrade "come here" / follow-until-attention / item delivery.** Currently `goTo` walks to where the player
  was and stops; if the player keeps walking, the bot gets left behind, and when asked to bring dirt blocks Mateo
  came back and just stared without handing them over. Upgrade this so the bot follows the moving player until it
  actually gets their attention (talking in chat, or a gentle nudge/push depending on bot personality/aggressiveness)
  and completes the delivery (`givePlayer` / handoff) instead of staring.
  - **T42 DONE (approved by David in game 2026-12-19, port 59665: "todo bien, todo lo de ahí pasó"; 107/107 unit tests pass).** `mcp/brain.js`: a pickup is always
    recorded (world events + bot memory), but it wakes the brain only if the bot has an active plan, is busy with a
    non-idle action, or a player talked to it in the last 30 s; otherwise it is logged as "pickup recorded silently".
    When it does wake the brain, the event text says the item was picked up from the ground and is not necessarily a gift
    or a request to give it back, and the reflex rule says the same. T37 self-pickup suppression unchanged. No src/ change.
  - **T43 DONE (approved by David in game 2026-12-19, port 59665; 107/107 unit tests pass).** Log of 18:47:18: "ven porfa" -> reflex
    said "¡Voy para allá!" and ran `goTo` player with plan false; nothing ran after arrival (next lines are idle wander).
    `goToPlayer` already uses `GoalFollow`, so it tracks a moving player (no src/ change).
    Now, when a goTo-player finishes successfully (reflex "come" with no plan, the reflex's first action of a plan, or a
    plan step without its own say) and no givePlayer comes right after, the bot looks at the player and a small model call
    writes the arrival line; if the last order was to bring/deliver items and the bot has them, the model returns them and
    the bot runs givePlayer, saying the line only after the handover. Reflex/planner rules ask for collect -> goTo player
    -> givePlayer on bring/deliver orders, with the spoken line on the givePlayer step. No src/ change.
  - **T44 DONE (approved by David in game 2026-12-19: "Parece que ... se arregló. Así que ya podemos hacer el commit"; 107/107 unit tests pass).** Memory hygiene: completed tasks stay completed, tiered short-term memory with forgetting, 2026-12-19. From David's 19:13-19:15 test (port 59665):
    - Sand 3x: every delivery plan handed the sand over TWICE. After the givePlayer step succeeded, the T17 VERIFY round asked the planner again and it re-planned collectBlocks -> goTo -> givePlayer (bot log: 6 givePlayer calls for "dame un bloque de arena", "dame otro" and the hit). Then the hit at 19:14:36 made the reflex answer "¡Claro! Voy a buscarte un poco de arena." with collectBlocks + plan, because Recent (last 10 untimestamped lines) still showed the sand request/delivery as if pending.
    - Stale dance: b.history is a flat list of the last 10 strings with NO timestamps, persisted to mcp/data/bots/Mateo.json across restarts. Hits at 18:48-18:59 (and deaths) re-read "baila" / "did dance" as if current, so Mateo kept answering "a bailar" / "sigamos bailando".
    - Fix (mcp/brain.js only): (1) memory lines carry timestamps; the active context shows only fresh lines with their age (chat 4 min, events 2 min, other actions 3 min, momentary actions dance/goTo/wander/look/stop 75 s); restored untimestamped lines from older sessions count as forgotten. (2) New bounded notable-facts memory (last 10): successful givePlayer ("gave 1 sand to Alejo28mil"), deaths, finished builds; shown as "Past completed facts (already done, do NOT repeat unless asked again)" and persisted. Momentary actions are never facts. (3) Lifecycle: finished plans clear plan and prev_plan; prev_plan is stamped when interrupted and expires after 2 min, and interrupted momentary-only plans are not shown as active. (4) Verify round after a successful handover drops a re-planned repeat of the same givePlayer; the same givePlayer is never run twice in one plan. (5) Delivery state: after a handover for the current player order, a hit/death/pickup reaction cannot restart collect/give for it, and the T43 arrival hook will not hand over again; a NEW player message starts a new order and works normally. (6) A hit/death does not re-run a finished momentary action (dance, goTo...) unless the player spoke again after it ended; the dodge hop does not count as an action. (7) Reflex/planner rules: events while idle react to the event only, never resume finished actions or redo completed facts. Tests: mcp/tests/unit/fixes_t44_memory.test.js (8). No src/ change.
  - **T44 follow-up fixes (same commit), 2026-12-19.** (a) After a hit/death, the model answered the old request instead of the
    event (silent on the hit, "Claro, voy por ella" on the death): event turns now state that nobody spoke, mark answered requests
    and finished deliveries, and a repeated/ghost line tied to a blocked action is replaced by a reaction to the event only. The
    context shows the bot's own last 3 chat lines separately so movement lines cannot bury them. (b) A pickup 26 s after a
    finished dirt delivery woke the brain through the 30 s chat window and produced "¡Aquí tienes tu tierra, amigo!" without
    giving anything: a pickup now wakes the brain through recent chat only if that chat was about items AND the request is still
    open; on pickup turns givePlayer/plans are blocked without an active request and ghost handover lines are repaired/suppressed.

### Planned next from David's test with Mateo (2026-12-19 ~20:05, port 59665, after T42-T44)

- **T45 Honest error handling: zero hallucinated progress or excuses.** David said "pon el bloque de diamante y picalo" (place the
  diamond block and mine it). Mateo ran placeHere, equip netherite_pickaxe, then useOn {tool: netherite_pickaxe, target:
  diamond_block}, and said "¡Bloque picado, Alejo!". useOn only right-clicks the block (activateBlock), it never digs, so nothing
  was mined. Asked again ("picalo dije no picaste nada", "picaloooo", "porque no lo picas?", "picalo") it kept using useOn and
  answered "¡Perdón, voy a darle otra vez!", "¡Ya voy, no me pegues!", "¡Es que es durísimo, dame un segundo!", "¡Estoy en ello,
  ten paciencia!" while idle-wandering. It had a netherite pickaxe, so the tool was not the problem. Rules: a bot must NEVER lie,
  make excuses, or claim to be working on something that failed or is not running. Needed: mining must use a digging action
  (breakBlockAt / collectBlocks), not useOn; action results (success/failure and the real reason) must reach the brain and be
  checked against the world/inventory before any "done" line; a step "say" must not claim completion of an unverified step; when
  it cannot do something, say so plainly and why.
- **T46 Realistic surface / line-of-sight block perception (no X-ray, no digging straight down, no drowning under rivers) + check
  inventory first.** Asked for sand, Mateo dug straight down through dirt toward a buried sand block; asked for dirt, it went
  underwater in a river (bot log: collectBlocks dirt at 29.5,61,-67.6 "in:water", digging sand/sandstone down to y 60, then David
  killed it there). Cause found so far: collectBlock (src/agent/library/skills.js) looks up candidates with
  world.getNearestBlocksWhere -> bot.findBlocks within 64 blocks, a 3D search that includes buried and underwater blocks, and
  wanted() only filters type, crop ripeness, earlier failures, plugs, recent deaths and liquid-release danger. There is no
  exposed/air-adjacent/line-of-sight/surface filter, and blocks under water are allowed (danger is 0 when water does not flow out;
  it only surfaces for air). The pathfinder then digs toward the chosen block. Also, collectBlock counts only what is gained
  during the call (have() - have_before), so it never skips mining because the bot already has the item; the brain has
  prompt rules "check Inventory ... first" (T26/T32) but no code check before collectBlocks. Plan: investigate and redesign block
  selection/perception so bots only "see" exposed/surface blocks a real player could see (line of sight / air- or water-surface
  exposed, avoiding underwater/drowning traps); if none are visible, explore/search instead of X-ray mining underground; verify the
  bot checks its own inventory before mining items it already has. Big item: design it together with the bigger brain/vision work
  (Step 10, T25 thinking/memory).
- **T47 Agent-agnostic MCP via opencode (free model as Mateo's brain and test runner).** Connect OpenCode with a free model as an
  external AI client/brain over our MCP server, to run unit tests and play as Mateo, saving tokens and validating that the
  Mindcraft MCP is genuinely agent-agnostic. Checked 2026-12-19: opencode-ai 1.19.4 installed via npm; this version has no
  --yolo flag, the equivalent is --auto (auto-approve permissions not explicitly denied); ~/.config/opencode/opencode.json
  already registers a local "mindcraft" MCP (node mcp/server.js, MCP_KEEP_BOT_RUNNING=1) and opencode mcp list shows it
  connected. Open point: our built-in brain turns on whenever an OpenRouter key is reachable (keys.json), so an OpenCode-driven
  session must run the MCP server with MINDCRAFT_BRAIN=0, otherwise two brains answer the same chat.

## Final challenge — beat the Ender Dragon (David, 2026-12-16 21:23) — `PENDING`, at the very end

Send beto and andy to beat the Ender Dragon, by themselves, starting from scratch. See whether they can do it,
measure how many tokens it costs, and use that to evaluate coordination and everything above. Give them a hand
so the run does not burn an enormous number of tokens (keep decisions cheap). Only after the steps above.

Removed: the old Step 10 (final 15-minute independent evaluation). David said on 2026-12-16 that it was for
something else and is no longer needed; we verify step by step.

---

## Live test log

(Exact observations per step, newest last.)

- 2026-12-16 21:00–21:17 UTC-5, David in game, andy + beto, develop dd164a5: dance and wander OK. Failures recorded as T24–T34 and T23 note in Step 10: multi-part orders forgotten, ambiguous house/materials task abandoned or turned into an unrequested house, nearby dark oak ignored, stick instead of axe, too much talk, items given not noticed, idle standing, wander radius 50 error, craft num 0 / invalid item, extra doors, bots not coordinating (second house).
- 2026-12-16 21:23 UTC-5, David: the ambiguous-thinking module (T25) is not one step and must be designed carefully (changing task, negotiation, own subgoals). About 30 doors crafted. Communication very bad; they forgot David said he would build the house. Final challenge added: beat the Ender Dragon from scratch, measuring tokens.

- 2026-12-17 22:37–22:49 UTC-5, David in game, Mateo solo (port 61678), uncommitted T24/T26–T32 build: most basics improved, wander works but feels laggy/jerky. New bugs recorded as T35–T40: raw `goTo.closeness` error still printed in MC chat, "para" / task change returned `action:null` leaving `collectBlocks` running, `bot_pickup` fired on own wood/crafted furnace causing loops, hallucinated placing crafting table, no answer to "cuántas rocas", endless hitting player in Creative. Mateo stopped cleanly.

- 2026-12-19 10:10–10:29 UTC-5, David in game, Mateo solo (port 49204), T35–T40 build: bot still stutters/lags while walking (not just wander -> T41); throwing a block unprompted made Mateo say "Claro, aquí tienes" and throw it back (-> T42); asked to bring dirt blocks, Mateo came back and stared without giving them, and `come` loses a moving player (-> T43). World closed; T35–T40 + T41–T43 plan committed on develop.
- 2026-12-19 ~18:45-18:50 UTC-5, David in game, Mateo solo (port 59665), T41 build: movement much smoother, David approved ("okey bastante bien"). He followed David and stopped when he caught up, but said nothing on arrival (-> T43).
- 2026-12-19 ~18:50-20:07 UTC-5, David in game, Mateo solo (port 59665), T42-T44 build: T42/T43 approved; sand delivered 3 times after a hit and stale dance resumed after hits (-> T44); after T44 fixes, memory OK. Later: asked to place and mine a diamond block, Mateo only right-clicked it with useOn and claimed/excused progress (-> T45); asked for sand it dug down to buried sand, asked for dirt it went under the river (-> T46). David asked to stop Mateo (token cost) and use OpenCode with a free model as the brain (-> T47). Mateo stopped cleanly via scratch/STOP.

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
- Step 9 (T10, swarm/polish): `src/agent/agent.js` — `cleanKill` says "Exiting."/"Restarting." only when `narrate_behavior` is on
  (MCP bots run with it off). The line is printed by the agent process itself on exit; nothing in `mcp/` can stop it.
- Step 5: `src/agent/agent.js` — `game-event hurt <attacker>` / `game-event respawn` log lines. Who hit the bot
  is only known inside the agent process (mineflayer `damage_event` source); nothing printed or emitted it.
- From earlier work (pre-roadmap): `src/agent/agent.js` — MCP-issued commands do not announce
  themselves / echo results in game chat. `src/process/agent_process.js` — `windowsHide: true`.
- Step 6 (T07): `src/utils/mcdata.js` — after login, sets the real knockback velocity on the bot's own body (mineflayer divided it by 8000 twice; only the bot process can fix its own physics). `src/agent/agent.js` — the hurt line also carries the bot's and the attacker's positions (the MCP has no other way to know where a human attacker stands).
- T41: `src/agent/library/full_state.js` - fast palette-based nearby notable-blocks scan with short cache (the old scan blocked the bot's physics ~1/3 s every second). `src/utils/mcdata.js` - position-packet throttle keeps the newest position and look instead of dropping packets. Both run inside the bot process; mcp/ cannot reach them.
