# ESP32 ↔ OpenAI Realtime Bridge (Deno)

A minimal, low-latency WebSocket bridge that connects a device (ESP32 or any WS client) to OpenAI's Realtime API. It forwards device PCM16 audio up to the model and streams synthesized PCM16 audio back to the device.

- Runtime: Deno
- WebSocket stack: `npm:ws` with `npm:@types/ws`
- Audio: 16 kHz, 16-bit PCM, 20 ms frames (640 bytes)

## Features

- Realtime bridge to OpenAI Realtime API using your API key
- Binary PCM16 downstream audio streaming to devices
- Simple JSON control messages for session/response events
- Optional semantic VAD flow with clear console markers
- Clean types via `types.d.ts` and Deno `compilerOptions.types`

## Architecture

- `main.ts`: HTTP + WebSocket server, per-connection state, lightweight energy-based VAD
- `models/openai.ts`: bridges device <-> OpenAI Realtime; handles audio frames, control messages, and event processing
- `realtime/*`: lightweight Realtime client, event bus, conversation utilities
- `types.d.ts`: global interfaces for payloads and data models
- `utils.ts`: helpers (Opus encoder, constants, environment)

## Quick Start

### 1) Requirements
- Deno 1.45+
- OpenAI API key with Realtime access

### 2) Configure environment
Copy the example and set your key:
```bash
cp .env.example .env
```
Required variables:
- `OPENAI_API_KEY` (required)
- `HOST` (optional; default `0.0.0.0`)
- `PORT` (optional; default `8000`)

### 3) Run
```bash
deno run -A --env-file=.env main.ts
```
You should see logs like:
```
host: 0.0.0.0, port: 8000
Audio capture server running on ws://localhost:8000
```
Connect your device to `ws://<host>:<port>`.

## Device Protocol

The server sends JSON control messages and binary PCM16 audio frames to the device.

### Server → Device (JSON)
- `{ type: "auth", volume_control, is_ota, is_reset, pitch_factor }` — initial config
- `{ type: "server", msg: "RESPONSE.CREATED" }` — model started a new response
- `{ type: "server", msg: "RESPONSE.COMPLETE", volume_control? }` — model response finished
- `{ type: "server", msg: "AUDIO.COMMITTED" }` — upstream audio committed
- `{ type: "server", msg: "USER.SPEECH.START" }` — hint to enter listening mode immediately
- `{ type: "server", msg: "SESSION.END" }` — tool-call signaled session end
- `{ type: "server", msg: "CLEAR_BUFFER" }` — hint to clear any local audio buffer

### Server → Device (binary)
- PCM16 frames are sent directly via `ws.send(<Uint8Array>)`. The client should play these samples as they arrive.

### Device → Server
- Binary 16 kHz PCM16 frames via WebSocket `message` (`isBinary = true`).
- JSON control messages, e.g.:
```json
{ "type": "instruction", "msg": "end_of_speech" }
{ "type": "instruction", "msg": "INTERRUPT" }
```

## Realtime Events & Logging

`models/openai.ts` listens to OpenAI events and logs important ones:
- `session created/updated`, `response.created`, `response.audio_transcript.done`
- VAD markers with separators:
  - `------- input_audio_buffer.speech_started -------`
  - `------- input_audio_buffer.speech_stopped -------`

These logs help you coordinate device behavior (e.g., interrupt TTS when speech starts).

## Audio Format
- Sample rate: 16 kHz
- Format: PCM16LE
- Frame length: 20 ms → 320 samples → 640 bytes
- The server encodes outbound frames and sends them as binary WebSocket messages.

## Docker
Build and run using the included `Dockerfile`:
```bash
docker build -t esp32-openai-server .
docker run --env-file .env -p 8000:8000 esp32-openai-server
```

## Configuration & Types
Ensure `deno.json` includes the project types:
```json
{
  "compilerOptions": {
    "lib": ["deno.window", "deno.ns"],
    "types": ["./types.d.ts"]
  }
}
```

## Development
- Type check: `deno check main.ts`
- Lint/format: `deno task lint` / `deno task fmt`
- Run (watch): `deno task dev`

## Troubleshooting
- If VS Code shows `WebSocket.on` type errors, ensure you are using `npm:@types/ws` for server-side sockets (not the DOM type).
- If audio is choppy, confirm 16 kHz, PCM16, 20 ms frames from the device.
- If no downstream audio, watch logs for `response.audio.delta` handling and verify your device plays raw PCM16.
- If VAD fires too often, tune thresholds in `main.ts`.

## License
MIT
