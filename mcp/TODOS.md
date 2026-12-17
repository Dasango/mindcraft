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

## Step 4 — Fast, cheap, persistent brain loop (T21, new) — `PENDING`

- **T21** David's feedback: replies are too slow and a long-running host chat session burns his credits.
  Bots must react within ~2 s, with a minimal per-message context, from a persistent lightweight brain
  loop that lives in `mcp/` (not a long chat session).
  - Fast paths with no model call for simple orders (come, follow, stop, go to X, give, collect N).
  - Short-context model calls for the rest: last few messages + compact bot state, not the whole history.
  - Batch messages that arrive together; one call can address both bots.
  - A supported way for the brain to speak as a bot in game chat (today: the temporary `[[say]]` relay
    in the mock model, uncommitted; needs a clean design — e.g. a `say` command/tool).
  - Do not wait on command acks: fire the command and read progress from state.

Live verification: David sends 10+ mixed orders; median bot reaction (chat or movement) ≤2–3 s,
no host chat session open, and the model cost per message stays small (log tokens per message).

## Step 5 — Two-way events to the brain (T22, new; with T04) — `PENDING`

- **T22** When David kills or hits a bot, the brain never finds out. Push death, damage (with attacker),
  respawn and disconnect events to the brain/host as they happen (same channel as chat), so it can react
  ("¿por qué me matas?", come back, defend). Includes **T04** (death notification) and feeds Step 6 (T07).

Live verification: David hits a bot and kills another; within ~2 s the brain gets damage/death/respawn
events with the right attacker and the bots react visibly.

## Step 6 — Real knockback & 30 s+ fights (T07) — `PENDING`

- **T07** Fights bot-vs-bot and against any target; visible knockback.

Live verification:
- A mineflayer client hits a bot; the bot's position changes measurably right after the hit.
- Bot-vs-bot fight lasts ≥30 s with both bots moving and taking damage.

## Step 7 — Visible dance, wander, idle behavior (T08, T09) — `PENDING`

- **T08** Wander/dance (incl. sneak "shifting").
- **T09** Bot stands still while the host model thinks.

Live verification: a player watching sees crouch/uncrouch dance, real wandering, and idle life.

## Step 8 — Block-by-block building (T18) — `PENDING`

- **T18** Construction with a plan and verification; no instant cheat fill as "building".

Live verification: on a spoken order, bots build a wooden house with a crafting table and
furnace by placing blocks; the result is checked block by block.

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
- From earlier work (pre-roadmap): `src/agent/agent.js` — MCP-issued commands do not announce
  themselves / echo results in game chat. `src/process/agent_process.js` — `windowsHide: true`.
