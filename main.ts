// main.ts
import { createServer } from "node:http";
import { WebSocketServer } from "npm:ws";
import type {
    WebSocket as WSWebSocket,
    WebSocketServer as _WebSocketServer,
} from "npm:@types/ws";

import { isDev } from "./utils.ts";
import { connectToOpenAI } from "./models/openai.ts";

// ------------------------
// Minimal app types (no auth / no DB)
// ------------------------
type IUser = {
    user_id: string;
    personality?: {
        provider?: "openai";
        oai_voice?: string;
        pitch_factor?: number;
        key?: string | null;
    } | null;
    device?: {
        volume?: number;
        is_ota?: boolean;
        is_reset?: boolean;
    } | null;
};

type IPayload = {
    user: IUser;
    supabase: unknown; // not used; passed as harmless null-ish
    timestamp: string;
};

// ------------------------
// Simple per-connection VAD (PCM16LE energy-based)
// ------------------------
type ConnState = {
    // VAD buffers/state
    accum: Uint8Array;
    speech: boolean;
    vadFramesLoud: number;
    lastSpeechMs: number;
    interval?: number;
};

const BYTES_PER_SAMPLE = 2;        // PCM16LE
const FRAME_MS = 20;               // 20 ms frames
const SAMPLE_RATE = 16000;         // ESP config should match server expectations
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000; // 320 samples
const FRAME_BYTES = FRAME_SAMPLES * BYTES_PER_SAMPLE;  // 640 bytes

// A reasonable energy threshold for indoor speech (tune if needed)
const RMS_THRESHOLD = 1200;  // amplitude (0..32767)
// require N consecutive loud frames for speech start
const START_FRAMES = 3;      // ~60 ms
// speech considered ended after this much silence
const SPEECH_HANG_MS = 600;

// ------------------------
// Utilities
// ------------------------
function pickArduinoProtocol(protocols: unknown): string | false | undefined {
    try {
        if (protocols && typeof (protocols as any).has === "function") {
            if ((protocols as Set<string>).has("arduino")) return "arduino";
            return false;
        }
        if (Array.isArray(protocols)) {
            return (protocols as string[]).includes("arduino") ? "arduino" : false;
        }
        if (typeof protocols === "string") {
            const list = protocols.split(",").map((s) => s.trim());
            return list.includes("arduino") ? "arduino" : false;
        }
    } catch {}
    return undefined;
}

function rmsInt16LE(buf: Uint8Array): number {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let sumSq = 0;
    let count = 0;
    for (let i = 0; i + 1 < buf.length; i += 2) {
        const s = view.getInt16(i, true);
        sumSq += s * s;
        count++;
    }
    if (!count) return 0;
    return Math.sqrt(sumSq / count);
}

// ------------------------
// Server + WS
// ------------------------
const server = createServer();

const wss: _WebSocketServer = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => pickArduinoProtocol(protocols),
});

wss.on("connection", async (ws: WSWebSocket) => {
    // --- connection-local state ---
    const state: ConnState = {
        accum: new Uint8Array(0),
        speech: false,
        vadFramesLoud: 0,
        lastSpeechMs: 0,
    };

    // Optional raw PCM capture in dev
    let connectionPcmFile: Deno.FsFile | null = null;
    if (isDev) {
        const filename = `debug_audio_${Date.now()}.pcm`;
        connectionPcmFile = await Deno.open(filename, {
            create: true,
            write: true,
            append: true,
        });
    }

    // No auth, minimal payload
    const payload: IPayload = {
        user: {
            user_id: "anon",
            personality: {
                provider: "openai",
                oai_voice: "ash",
                pitch_factor: 1,
                key: null,
            },
            device: {
                volume: 70,
                is_ota: false,
                is_reset: false,
            },
        },
        supabase: null,
        timestamp: new Date().toISOString(),
    };

    // Initial config push
    ws.send(
        JSON.stringify({
            type: "auth",
            volume_control: payload.user.device?.volume ?? 70,
            is_ota: payload.user.device?.is_ota ?? false,
            is_reset: payload.user.device?.is_reset ?? false,
            pitch_factor: payload.user.personality?.pitch_factor ?? 1,
        }),
    );

    // ---- Server-side VAD on incoming PCM from the device ----
    // We don't block/modify forwarding to OpenAI; this runs alongside openai.ts handlers.
    ws.on("message", (data: any, isBinary: boolean) => {
        if (!isBinary) return;

        // Accumulate until at least 1 frame
        const chunk = new Uint8Array(data as ArrayBuffer | Uint8Array);
        const combined = new Uint8Array(state.accum.length + chunk.length);
        combined.set(state.accum, 0);
        combined.set(chunk, state.accum.length);
        state.accum = combined;

        while (state.accum.length >= FRAME_BYTES) {
            const frame = state.accum.slice(0, FRAME_BYTES);
            state.accum = state.accum.slice(FRAME_BYTES);

            // Optional: dump raw PCM (dev)
            if (connectionPcmFile) connectionPcmFile.write(frame);

            const e = rmsInt16LE(frame);

            if (e >= RMS_THRESHOLD) {
                state.vadFramesLoud++;
                if (!state.speech && state.vadFramesLoud >= START_FRAMES) {
                    // Rising edge: speech started
                    state.speech = true;
                    state.lastSpeechMs = Date.now();
                    // Tell device to immediately enter listening & flush output
                    try {
                        ws.send(JSON.stringify({ type: "server", msg: "USER.SPEECH.START" }));
                    } catch {}
                } else {
                    state.lastSpeechMs = Date.now();
                }
            } else {
                state.vadFramesLoud = 0;
            }
        }
    });

    // Periodic hangover check
    state.interval = setInterval(() => {
        if (state.speech && Date.now() - state.lastSpeechMs > SPEECH_HANG_MS) {
            state.speech = false;
            state.vadFramesLoud = 0;
        }
    }, 200) as unknown as number;

    ws.on("close", async () => {
        if (state.interval) clearInterval(state.interval);
        if (connectionPcmFile) {
            try {
                connectionPcmFile.close();
            } catch {}
        }
    });

    // --- Simple prompts (no history/DB) ---
    const firstMessage =
        "You are connected. Greet the user briefly and ask how you can help. ";
    const systemPrompt =
        "You are a low-latency voice assistant. Keep responses short and conversational. " +
        "Acknowledge speech quickly and avoid long monologues. Only talk in english";

    // Bridge to OpenAI Realtime
    await connectToOpenAI(
        ws as unknown as WebSocket,
        payload,
        connectionPcmFile,
        firstMessage,
        systemPrompt,
    );
});

// Fast, unconditional upgrade
server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws);
    });
});

// Bind to all interfaces
// ---- Bind safely (trim CRLF/whitespace, default to all-ifaces) ----
const host = (Deno.env.get("HOST") ?? "0.0.0.0").trim();   // trims \r, spaces
const port = Number(Deno.env.get("PORT") ?? "8000");

console.log(`host: ${host}, port: ${port}`);

server.listen({ port, host, ipv6Only: false }, () => {
  const shownHost = host === "0.0.0.0" ? "localhost" : host;
  console.log(`Audio capture server running on ws://${shownHost}:${port}`);
});

