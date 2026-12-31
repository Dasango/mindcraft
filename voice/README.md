# Mindcraft Voice Call Module (`voice/`)

Real-time voice call module for talking with **Mateo** like a friend on a Discord call while he plays in your Minecraft world.

## Architecture

- **Separate process & folder:** Lives in `voice/` with its own `package.json`, completely decoupled from upstream Mindcraft and from `mcp/` gameplay code.
- **Bridge-only integration:** Talks to Mateo strictly through `mcp/scripts/mcp-bridge.mjs` (`GET /health`, `GET /tools`, `GET /events?since=`, `POST /call`).
- **Single-listener safe:** Never calls `wait_for_chat` (excluded from declarations and blocked in `BridgeClient`), so the dedicated in-game agent remains the only chat listener.
- **Engine:** Gemini Live API (`models/gemini-2.5-flash-native-audio-latest`, bidirectional 16 kHz / 24 kHz PCM audio streaming with function calling and interruptions).
- **Resilience:** If the Minecraft bot or HTTP bridge goes down, the voice call stays alive, Mateo tells you out loud that his game connection dropped, and it automatically reconnects when the bridge comes back.
- **Proactive game events:** Polls `GET /events?since=` so Mateo speaks up on his own when hurt, disconnected, restarted, or finished with a task.

## Setup

```bash
cd voice
npm install
```

Set your Gemini API key in the environment:

- **Windows PowerShell:**
  ```powershell
  $env:GEMINI_API_KEY = "your-api-key"
  ```
- **Linux / macOS:**
  ```bash
  export GEMINI_API_KEY="your-api-key"
  ```

## Running With Your LAN World (Windows)

1. Start the persistent MCP HTTP bridge (Node 20.18.1):
   ```powershell
   C:\Users\Desk\.local\node-v20.18.1-win-x64\node.exe D:\git\learning_case\mindcraft\mcp\scripts\mcp-bridge.mjs --port 8765
   ```
2. Join Mateo to your LAN world (via your normal in-game agent or `POST http://127.0.0.1:8765/call` with `start_bot`).
3. Start the voice server in a second terminal:
   ```powershell
   cd D:\git\learning_case\mindcraft\voice
   C:\Users\Desk\.local\node-v20.18.1-win-x64\node.exe src\server.mjs --port 8090 --bridge http://127.0.0.1:8765 --agent Mateo --player Alejo28mil
   ```
4. Open [http://localhost:8090](http://localhost:8090) in your browser and click **Start Call**.

## CLI Flags & Environment Variables

| Flag | Env Var | Default |
|---|---|---|
| `--host` | `VOICE_HOST` | `127.0.0.1` |
| `--port` | `VOICE_PORT` | `8090` |
| `--bridge` | `MCP_BRIDGE_URL` | `http://127.0.0.1:8765` |
| `--agent` | `VOICE_AGENT_NAME` | `Mateo` |
| `--player` | `VOICE_PLAYER_NAME` | `Alejo28mil` |
| `--voice` | `GEMINI_VOICE_NAME` | `Puck` |
| `--model` | `GEMINI_LIVE_MODEL` | `models/gemini-2.5-flash-native-audio-latest` |

## Headless Testing (No Microphone Needed)

Feed WAV files as user speech and capture Mateo's audio replies as WAV files plus a full JSON transcript (including tool calls and first-audio latency):

```bash
node src/headless.mjs --bridge http://127.0.0.1:8765 --out-dir ./headless-out --wav turn1.wav --wav turn2.wav
```

You can also pass `--manifest turns.json` and `--kill-bridge-after <index>` to verify that the voice call survives a bridge outage.

## Unit Tests

```bash
cd voice
npm test
```
