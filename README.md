# Mindcraft MCP fork — Minecraft bots driven by any AI agent, zero API keys

This is a **harness-agnostic MCP fork of [Mindcraft](https://github.com/mindcraft-bots/mindcraft)**. It exposes Minecraft bots (for example **Mateo**, **Andy**, **Beto**) as an **MCP server**, so **Codex, Claude Code, OpenCode, Pi, Grok Bot, Cursor**, or any other MCP-compatible agent can play in your world.

**Zero API keys required.** In MCP mode the AI agent you already use *is* the brain: it reads the game through MCP tools and acts through MCP tools. You do **not** need `keys.json`, and nobody has to pay for a separate model API.

> **For AI agents:** if a user says something like *"Utiliza esta repo para unirte a mi mundo de Minecraft, está en el puerto 52976"*, follow the [Agent Playbook](#agent-playbook-read-this-first-ai-agents) below. Do **not** create `keys.json`, do **not** ask for API keys, and do **not** run `node main.js`.

## Quickstart (about 1 minute)

Requirements: Minecraft Java Edition with a world **open to LAN**, and **Node.js 20 LTS**.
Use **Node 20**, not Node 24+: Node 24 often breaks the native modules (`gl`/`canvas`) that `npm install` builds. Check with `node --version`.

```bash
# 1. install Mindcraft dependencies (repo root)
npm install

# 2. install and build the MCP server
cd mcp
npm install
npm run build
```

Open your Minecraft world to LAN and note the port shown in chat (for example `52976`).

## MCP server config

Register the MCP server in your harness. The command is `node <absolute path to repo>/mcp/server.js` (stdio):

```json
{
  "mcpServers": {
    "mindcraft": {
      "command": "node",
      "args": ["<absolute path to repo>/mcp/server.js"],
      "env": {
        "MINDCRAFT_BRAIN": "0",
        "MCP_KEEP_BOT_RUNNING": "1"
      }
    }
  }
}
```

Other common harness shapes:

- **Codex (`~/.codex/config.toml`):**

```toml
[mcp_servers.mindcraft]
command = "node"
args = ["<absolute path to repo>/mcp/server.js"]

[mcp_servers.mindcraft.env]
MINDCRAFT_BRAIN = "0"
MCP_KEEP_BOT_RUNNING = "1"
```

- **OpenCode (`~/.config/opencode/opencode.json`):**

```json
{
  "mcp": {
    "mindcraft": {
      "type": "local",
      "command": ["node", "<absolute path to repo>/mcp/server.js"],
      "environment": { "MINDCRAFT_BRAIN": "0", "MCP_KEEP_BOT_RUNNING": "1" },
      "enabled": true
    }
  }
}
```

On Windows use forward slashes or escaped backslashes in the path, e.g. `"C:/Users/me/mindcraft/mcp/server.js"`. If `node` on your PATH is not Node 20, put the full path to the Node 20 binary as `command`.

What the environment variables do:

- `MINDCRAFT_BRAIN=0` turns **off the built-in brain** (`mcp/brain.js`), which is the only part that would call a model with an API key. Your external agent then drives the bot directly, without a second brain fighting it and without anyone asking for API keys.
- `MCP_KEEP_BOT_RUNNING=1` keeps the bot in the game if the MCP server restarts; only an explicit `stop_bot` removes it.

Optional: `MCP_IDLE_WANDER=0` turns off the gentle zero-LLM idle wander (on by default with `MINDCRAFT_BRAIN=0`), and `MCP_ANTI_DROWN=0` turns off the zero-LLM anti-drowning rescue.

## Agent Playbook (read this first, AI agents)

When the user asks you to join their Minecraft world with this repo:

1. **Do NOT create `keys.json` and do NOT ask the user for API keys.** MCP mode needs none.
2. **Do NOT run `node main.js`** unless the user explicitly asks for the legacy upstream Mindcraft mode (that mode uses its own model and API keys).
3. Install if needed (`npm install` at the root, then `npm install && npm run build` in `mcp/`), with **Node 20**.
4. **Check if the `mindcraft` MCP tools (`start_bot`, `say`, `wait_for_chat`) are already loaded in your current session FIRST.**
   - **If they are NOT loaded in this session:** do **NOT** spawn `mcp/server.js` from a terminal/shell command to put the bot in game — that leaves a mute bot in Minecraft with nobody listening to chat! Instead, register the `mindcraft` MCP server in the harness's config file (`~/.codex/config.toml`, `~/.config/opencode/opencode.json`, `.mcp.json`, etc.) with `MINDCRAFT_BRAIN=0`, `MCP_KEEP_BOT_RUNNING=1`, and the Node 20 binary path, then tell the user plainly to **restart/reload the harness** and re-send their prompt so the MCP tools are live in the session.
5. Get the LAN port from the user if they did not give it (the port shown when the world is opened to LAN). Never guess a port.
6. Once the `mindcraft` MCP tools are loaded, join: call **`start_bot`** with `username="Mateo"`, `host="127.0.0.1"`, `port=<PORT>`, `auth="offline"`. Use the bot name the user asks for (e.g. `Andy`, `Beto`). If the bot is already in game, `start_bot` reuses it.
7. **Speak in game chat with `say`.** **NEVER use `send_chat` to talk**: `send_chat` injects a message *to* the bot as if a player spoke to it, while `say` makes the bot itself talk in Minecraft chat. (Equivalent: `run_command` with `name="say"` and `params={"message": "..."}`.)
8. **Stay alive in a continuous listening loop — DO NOT end your turn after greeting!** Immediately call **`wait_for_chat`** (`agent="<bot name>"`, `timeout_ms=50000`). If it returns `timed_out`, call `wait_for_chat` again right away. When a player writes in Minecraft chat, act with the MCP tools (`collectBlocks`, `goTo`, `attack`, `givePlayer`, ...), reply with `say`, and immediately return to `wait_for_chat`. Only stop the loop when the user explicitly tells you to stop or disconnect.
9. Be honest in chat: if a tool fails, report the real reason it returned; never invent excuses.

Example prompt from a user and what you do:

> "Utiliza esta repo para unirte a mi mundo de Minecraft, está en el puerto 52976"

→ install if needed → connect `mindcraft` MCP with `MINDCRAFT_BRAIN=0` → `start_bot(username="Mateo", host="127.0.0.1", port=52976, auth="offline")` → `say("¡Hola! Ya estoy aquí.")` → loop `wait_for_chat(agent="Mateo", timeout_ms=50000)`.

Useful tools: `start_bot`, `stop_bot`, `bot_status`, `list_agents`, `get_state` (includes `recent_block_changes`, `players_nearby`, `indoors`), `say`, `wait_for_chat` (includes `recent_block_changes`, `players_nearby`, `speaker_pos`, `active_jobs`), `break_block` (exact coordinates with post-dig verification), `enter_building` (walks through doors and verifies `indoors`), `remember` / `recall_memory` / `forget_memory` (persistent across sessions), `run_command` / `build_house` (pass `background: true` for interruptible tasks + `cancel_job`), plus one typed tool per bot command (`collectBlocks`, `goTo`, `attack`, `givePlayer`, `inventory`, ...). More detail: [AGENTS.md](AGENTS.md) and [mcp/README.md](mcp/README.md).

While idle in this mode, the bot does a gentle wander and swims up if it is left underwater, using no model calls and no tokens.

---

# Legacy / optional: standalone Mindcraft with its own model (API key)

The rest of this README is the original upstream Mindcraft documentation. It describes running the bots **standalone** with `node main.js`, where Mindcraft itself calls a model and therefore needs an API key in `keys.json` (or a signed-in Claude Code / local Ollama). You only need this if you want the bots to run without an external AI agent. In MCP mode you can also set `MINDCRAFT_BRAIN=1` to allow the optional built-in brain in `mcp/brain.js`, which likewise needs an API key.

<h1 align="center">🧠mindcraft⛏️</h1>
<h1 align="center">
  <a href="https://trendshift.io/repositories/14816" target="_blank"><img src="https://trendshift.io/api/badge/repositories/14816" alt="mindcraft-bots%2Fmindcraft | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>
</h1>

<p align="center">Crafting minds for Minecraft with LLMs and <a href="https://prismarinejs.github.io/mineflayer/#/">Mineflayer!</a></p>

<p align="center">
  <a href="https://github.com/mindcraft-bots/mindcraft/blob/main/FAQ.md">FAQ</a> | 
  <a href="https://discord.gg/mp73p35dzC">Discord Support</a> | 
  <a href="https://www.youtube.com/watch?v=gRotoL8P8D8">Video Tutorial</a> | 
  <a href="https://kolbynottingham.com/mindcraft/">Blog Post</a> | 
  <a href="https://mindcraft-minecollab.github.io/index.html">Paper Website</a> | 
  <a href="#minecollab">MineCollab</a>
</p>

> [!Caution]
Do not connect this bot to public servers with coding enabled. This project allows an LLM to write/execute code on your computer. The code is sandboxed, but still vulnerable to injection attacks. Code writing is disabled by default, you can enable it by setting `allow_insecure_coding` to `true` in `settings.js`. Ye be warned.

# Getting Started
## Requirements

- [Minecraft Java Edition](https://www.minecraft.net/en-us/store/minecraft-java-bedrock-edition-pc) (up to v1.21.11, recommend v1.21.6)
- [Node.js Installed](https://nodejs.org/) (Node v18 or v20 LTS recommended. Node v24+ may cause issues with native dependencies)
- At least one API key from a supported API provider. See [supported APIs](#model-customization). OpenAI is the default.

> [!Important]
> If installing node on windows, ensure you check `Automatically install the necessary tools`
>
> If you encounter `npm install` errors on macOS, see the [FAQ](FAQ.md#common-issues) for troubleshooting native module build issues

## Install and Run

1. Make sure you have the requirements above.

2. Download the [latest release](https://github.com/mindcraft-bots/mindcraft/releases/latest) and unzip it, or clone the repository.

3. Rename `keys.example.json` to `keys.json` and fill in your API keys (you only need one). The desired model is set in `andy.json` or other profiles. For other models refer to the table below.

4. In terminal/command prompt, run `npm install` from the installed directory

5. Start a minecraft world and open it to LAN on localhost port `55916`

6. Run `node main.js` from the installed directory

If you encounter issues, check the [FAQ](https://github.com/mindcraft-bots/mindcraft/blob/main/FAQ.md) or find support on [discord](https://discord.gg/mp73p35dzC). We are currently not very responsive to github issues. To run tasks please refer to [Minecollab Instructions](minecollab.md#installation)


# Configuration
## Model Customization

You can configure project details in `settings.js`. [See file.](settings.js)

You can configure the agent's name, model, and prompts in their profile like `andy.json`. The model can be specified with the `model` field, with values like `model: "gemini-2.5-pro"`. You will need the correct API key for the API provider you choose. See all supported APIs below.

<details>
<summary><strong>⭐ VIEW SUPPORTED APIs ⭐</strong></summary>

| API Name | Config Variable| Docs |
|------|------|------|
| `openai` | `OPENAI_API_KEY` | [docs](https://platform.openai.com/docs/models) |
| `google` | `GEMINI_API_KEY` | [docs](https://ai.google.dev/gemini-api/docs/models/gemini) |
| `anthropic` | `ANTHROPIC_API_KEY` | [docs](https://docs.anthropic.com/claude/docs/models-overview) |
| `claude-code` (your Claude plan, through a signed in [Claude Code](https://claude.com/claude-code) CLI) | n/a | `claude-code/sonnet`, `opus`, `haiku` |
| `xai` | `XAI_API_KEY` | [docs](https://docs.x.ai/docs) |
| `deepseek` | `DEEPSEEK_API_KEY` | [docs](https://api-docs.deepseek.com/) |
| `ollama` (local) | n/a | [docs](https://ollama.com/library) |
| `qwen` | `QWEN_API_KEY` | [Intl.](https://www.alibabacloud.com/help/en/model-studio/developer-reference/use-qwen-by-calling-api)/[cn](https://help.aliyun.com/zh/model-studio/getting-started/models) |
| `mistral` | `MISTRAL_API_KEY` | [docs](https://docs.mistral.ai/getting-started/models/models_overview/) |
| `replicate` | `REPLICATE_API_KEY` | [docs](https://replicate.com/collections/language-models) |
| `groq` (not grok) | `GROQCLOUD_API_KEY` | [docs](https://console.groq.com/docs/models) |
| `huggingface` | `HUGGINGFACE_API_KEY` | [docs](https://huggingface.co/models) |
| `novita` | `NOVITA_API_KEY` | [docs](https://novita.ai/model-api/product/llm-api?utm_source=github_mindcraft&utm_medium=github_readme&utm_campaign=link) |
| `openrouter` | `OPENROUTER_API_KEY` | [docs](https://openrouter.ai/models) |
| `hyperbolic` | `HYPERBOLIC_API_KEY` | [docs](https://docs.hyperbolic.xyz/docs/getting-started) |
| `vllm` | n/a | n/a |
| `cerebras` | `CEREBRAS_API_KEY` | [docs](https://inference-docs.cerebras.ai/introduction) |
| `mercury` | `MERCURY_API_KEY` | [docs](https://www.inceptionlabs.ai/) |

</details>

For more comprehensive model configuration and syntax, see [Model Specifications](#model-specifications).

For local models we support [ollama](https://ollama.com/) and we provide our own finetuned models for you to use. 
To install our models, install ollama and run the following terminal command:
```bash
ollama pull sweaterdog/andy-4:micro-q8_0 && ollama pull embeddinggemma
```

## Online Servers
To connect to online servers your bot will need an official Microsoft/Minecraft account. You can use your own personal one, but will need another account if you want to connect too and play with it. To connect, change these lines in `settings.js`:
```javascript
"host": "111.222.333.444",
"port": 55920,
"auth": "microsoft",

// rest is same...
```
> [!Important]
> The bot's name in the profile.json must exactly match the Minecraft profile name! Otherwise the bot will spam talk to itself.

To use different accounts, Mindcraft will connect with the account that the Minecraft launcher is currently using. You can switch accounts in the launcher, then run `node main.js`, then switch to your main account after the bot has connected.

## MineCollab

MineCollab, the benchmark of collaborative tasks from the [paper](https://mindcraft-minecollab.github.io/index.html), is no longer part of Mindcraft. Its tasks, evaluation scripts and the `--task_path` and `--task_id` options were removed after release v0.1.4, together with the bot-to-bot conversation commands they were built on.

To run MineCollab, use [release v0.1.4](https://github.com/mindcraft-bots/mindcraft/tree/v0.1.4), which is the last one that contains it, and follow the [instructions in that release](https://github.com/mindcraft-bots/mindcraft/blob/v0.1.4/minecollab.md).

## Docker Container

If you intend to `allow_insecure_coding`, it is a good idea to run the app in a docker container to reduce risks of running unknown code. This is strongly recommended before connecting to remote servers, although still does not guarantee complete safety.

```bash
docker build -t mindcraft . && docker run --rm --add-host=host.docker.internal:host-gateway -p 8080:8080 -e SETTINGS_JSON='{"profiles":["./profiles/gemini.json"],"host":"host.docker.internal"}' --volume ./keys.json:/app/keys.json --name mindcraft mindcraft
```
or simply
```bash
docker-compose up --build
```

When running in docker, if you want the bot to join your local minecraft server, you have to use a special host address `host.docker.internal` to call your localhost from inside your docker container. Put this into your [settings.js](settings.js):

```javascript
"host": "host.docker.internal", // instead of "localhost", to join your local minecraft from inside the docker container
```

To connect to an unsupported minecraft version, you can try to use [viaproxy](services/viaproxy/README.md)

# Bot Profiles

Bot profiles are json files (such as `andy.json`) that define:

1. Bot backend LLMs to use for talking, coding, and embedding.
2. Prompts used to influence the bot's behavior.
3. Examples help the bot perform tasks.

## Model Specifications

LLM models can be specified simply as `"model": "gpt-5.4"`, or more specifically with `"{api}/{model}"`, like `"openrouter/google/gemini-2.5-pro"`. See all supported APIs [here](#model-customization).

The `model` field can be a string or an object. A model object must specify an `api`, and optionally a `model`, `url`, and additional `params`. You can also use different models/providers for chatting, coding, vision, embedding, and voice synthesis. See the example below.

```json
"model": {
  "api": "openai",
  "model": "gpt-5.4",
  "url": "https://api.openai.com/v1/",
  "params": {
    "max_tokens": 1000,
    "temperature": 1
  }
},
"code_model": {
  "api": "openai",
  "model": "gpt-5.4-mini",
  "url": "https://api.openai.com/v1/"
},
"vision_model": {
  "api": "openai",
  "model": "gpt-5.4",
  "url": "https://api.openai.com/v1/"
},
"embedding": {
  "api": "openai",
  "url": "https://api.openai.com/v1/",
  "model": "text-embedding-3-small"
},
"speak_model": "openai/tts-1/echo"
```

`model` is used for chat, `code_model` is used for newAction coding, `vision_model` is used for image interpretation, `embedding` is used to embed text for example selection, and `speak_model` is used for voice synthesis. `model` will be used by default for all other models if not specified. Not all APIs support embeddings, vision, or voice synthesis.

All apis have default models and urls, so those fields are optional. The `params` field is optional and can be used to specify additional parameters for the model. It accepts any key-value pairs supported by the api. Is not supported for embedding models.

## Embedding Models

Embedding models are used to embed and efficiently select relevant examples for conversation and coding.

Supported Embedding APIs: `openai`, `google`, `replicate`, `huggingface`, `novita`

If you try to use an unsupported model, then it will default to a simple word-overlap method. Expect reduced performance. We recommend using supported embedding APIs.

## Voice Synthesis Models

Voice synthesis models are used to narrate bot responses and specified with `speak_model`. This field is parsed differently than other models and only supports strings formatted as `"{api}/{model}/{voice}"`, like `"openai/tts-1/echo"`. We only support `openai` and `google` for voice synthesis.

## Specifying Profiles via Command Line

By default, the program will use the profiles specified in `settings.js`. You can specify one or more agent profiles using the `--profiles` argument: `node main.js --profiles ./profiles/andy.json ./profiles/jill.json`


# Contributing

We welcome contributions to the project! We are generally less responsive to github issues, and more responsive to pull requests. Join the [discord](https://discord.gg/mp73p35dzC) for more active support and direction.

While AI generated code is allowed, please vet it carefully. Submitting tons of sloppy code and documentation actively harms development.

## Patches

Some of the node modules that we depend on have bugs in them. To add a patch, change your local node module file and run `npx patch-package [package-name]`

## Testing

None of the testing needs a model or an API key. There are two test suites, which say whether something is broken, and the challenges, which measure how well the bots get around, collect and fight.

- `npm test` runs the unit tests in `tests/unit`. They cover logic that does not need a Minecraft world, like command parsing and how generated code is prepared for execution.
- `npm run test:agent` runs the in-world tests in `tests/agent`, in two parts. The skill tests have a bot named `skill_tester` call skills like `placeBlock` and `collectBlock` directly, then check the blocks and its inventory. The agent tests start a real agent process through `main.js`, with the scripted `mock` model in place of a language model, and talk to it through the MindServer. That covers what the others can't: commands, the conversation loop, and writing and running code.
- `npm run test:all` runs both suites.
- The challenges in `tests/challenges` score the agent code with no model: courses built for one difficulty each (pathfinding, combat, and more), and a world suite that puts 40 bots in a real survival world and counts what they collect and how often they die. They need a dedicated server with RCON, not a LAN world. `npm run challenge` runs the pathfinder courses once a server is set up. See [tests/challenges/README.md](tests/challenges/README.md).

The in-world tests need a world open to LAN with cheats enabled, on the host and port in `settings.js`. They work on a platform that the test bot builds high in the air and removes afterwards, so the terrain is left alone. By default the platform is at y=200 above where the test bot joins, and the bot says in chat where that is. Use `--at x,z` or `--y` to move it, `--filter text` to run some of the tests, and `--only skills` or `--only agent` to run one part.

To add a test, add an entry to `tests/agent/skills.tests.js` or `tests/agent/agent.tests.js`. Each test gets an empty site and helpers that use coordinates relative to its corner. An agent test can also give rules for what the mock model answers, see `src/models/mock.js`.

To message a running agent from the terminal, use `node tests/talk.js <agent> "<message>"`. A message that contains a command, like `!stats`, runs that command directly without the model, which is handy for trying out commands.

Bots use commands by ending a response with a code block labeled `command` that holds JSON, like `{"name": "collectBlocks", "params": {"type": "oak_log", "num": 10}}`. Only these blocks run, so a bot can mention a command in its message without using it. Players type commands the short way, `!collectBlocks("oak_log", 10)`, with the arguments in the order the params are listed in `src/agent/commands`.

## Development Team
Thanks to all who contributed to the project, especially the official development team: [@MaxRobinsonTheGreat](https://github.com/MaxRobinsonTheGreat), [@kolbytn](https://github.com/kolbytn), [@icwhite](https://github.com/icwhite), [@Sweaterdog](https://github.com/Sweaterdog), [@Ninot1Quyi](https://github.com/Ninot1Quyi), [@riqvip](https://github.com/riqvip), [@uukelele](https://github.com/uukelele), [@mrelmida](https://github.com/mrelmida)


## Citation:
This work is published in the paper [Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning](https://arxiv.org/abs/2504.17950). Please use this citation if you use this project in your research:
```
@article{mindcraft2025,
  title = {Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning},
  author = {White*, Isadora and Nottingham*, Kolby and Maniar, Ayush and Robinson, Max and Lillemark, Hansen and Maheshwari, Mehul and Qin, Lianhui and Ammanabrolu, Prithviraj},
  journal = {arXiv preprint arXiv:2504.17950},
  year = {2025},
  url = {https://arxiv.org/abs/2504.17950},
}
```

## Contributors

Thanks to everyone who has submitted issues on and off Github, made suggestions, and generally helped make this a better project.

![Contributors](https://contrib.rocks/image?repo=mindcraft-bots/mindcraft)
