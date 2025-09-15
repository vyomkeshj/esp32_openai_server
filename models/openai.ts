import { Buffer } from "node:buffer";
import type {
	RawData,
	WebSocket as WSWebSocket,
	WebSocketServer as _WebSocketServer,
} from "npm:@types/ws";

import { RealtimeClient } from "../realtime/client.js";
import { RealtimeUtils } from "../realtime/utils.js";
// import { addConversation, getDeviceInfo } from "../supabase.ts";
import { encoder, FRAME_SIZE, isDev, openaiApiKey } from "../utils.ts";

const sendFirstMessage = (client: RealtimeClient, firstMessage: string) => {
	const event = {
		event_id: RealtimeUtils.generateId("evt_"), // Generate unique ID
		type: "conversation.item.create",
		previous_item_id: "root",
		item: {
			type: "message",
			role: "system",
			content: [
				{
					type: "input_text",
					text: firstMessage,
				},
			],
		},
	};

	client.realtime.send(event.type, event);
	client.realtime.send("response.create", {
		event_id: RealtimeUtils.generateId("evt_"), // Generate unique ID
		type: "response.create",
	});
};


export const connectToOpenAI = async (
	ws: WSWebSocket,
	payload: IPayload,
	connectionPcmFile: Deno.FsFile | null,
	firstMessage: string,
	systemPrompt: string,
) => {
	const { supabase } = payload;

	let currentItemId: string | null = null;
	let currentCallId: string | null = null;

	// === Response gating state ===
	let activeResponseId: string | null = null;
	let acceptingResponses = true;          // whether we allow new responses to stream to device
	let awaitingNewUserUtterance = false;   // set after INTERRUPT until next user transcription arrives

	// Track which response_ids we actually streamed audio for (to know when to send RESPONSE.COMPLETE)
	const streamedAudioFor = new Set<string>();

	// Instantiate new client
	console.log(`Connecting with key "${openaiApiKey.slice(0, 3)}..."`);
	const client = new RealtimeClient({ apiKey: openaiApiKey });

	// Best-effort cancel by response id
	const cancelResponseById = (responseId: string | null) => {
		if (!responseId) return;
		try {
			client.realtime.send("response.cancel", {
				event_id: RealtimeUtils.generateId("evt_"),
				type: "response.cancel",
				response_id: responseId,
			});
		} catch {
			// ignore
		}
	};

	// ADD TOOL CALLS HERE
	client.addTool(
		{
			type: "function",
			name: "end_session",
			description:
				'Call this if the user says bye or needs to leave or suggests they want to end the session. (e.g. "I gotta to go", "I have to work", "I have to sleep", "I have to do something else")',
			parameters: {
				type: "object",
				strict: true,
				properties: {
					reason: {
						type: "string",
						description: "Short reason for ending the session.",
					},
				},
				required: ["reason"],
			},
		},
		(args: any) => {
			console.log("end session", args);

			// Send your custom message to the client
			ws.send(JSON.stringify({ type: "server", msg: "SESSION.END" }));

			// Send the function result back to OpenAI
			const functionResult = {
				event_id: RealtimeUtils.generateId("evt_"),
				type: "conversation.item.create",
				item: {
					id: RealtimeUtils.generateId("item_"),
					type: "function_call_output",
					call_id: currentCallId,
					output: JSON.stringify({
						success: true,
						message: `Session ended: ${args.reason}`,
					}),
				},
			};

			client.realtime.send(functionResult.type, functionResult);

			// Return the result for the callback
			return { success: true, message: `Session ended: ${args.reason}` };
		},
	);

	// Relay: OpenAI Realtime API Event -> Browser Event
	client.realtime.on("server.*", async (event: any) => {
		// console.log(`Relaying "${event.type}" to Client`);

		// Top-level events
		if (event.type === "session.created") {
			console.log("session created", event);
			sendFirstMessage(client, firstMessage);
		} else if (event.type === "session.updated") {
			console.log("session updated", event);
		} else if (event.type === "error") {
			// Suppress benign cancellation noise
			const code = event?.error?.code;
			if (code === "response_cancel_not_active") {
				console.debug("response.cancel: no active response (expected sometimes)");
			} else {
				console.log("error", event);
			}
		} else if (event.type === "response.done") {
			const respId: string | undefined = event.response_id;

			// Notify device when the response we streamed (or the current active one) is done.
			const shouldNotify =
				!!respId &&
				acceptingResponses &&
				(streamedAudioFor.has(respId) || (activeResponseId !== null && respId === activeResponseId));

			if (shouldNotify) {
				streamedAudioFor.delete(respId!);
				try {
					ws.send(
						JSON.stringify({
							type: "server",
							msg: "RESPONSE.COMPLETE",
							volume_control: 100,
						}),
					);
				} catch {
					ws.send(JSON.stringify({ type: "server", msg: "RESPONSE.COMPLETE" }));
				}
			}

			// Clear active id if it matches
			if (respId && respId === activeResponseId) {
				activeResponseId = null;
			}
		} else if (event.type === "response.audio_transcript.done") {
			console.log("response.audio_transcript.done", event);
			// await addConversation(supabase, "assistant", event.transcript, user);
		} else if (event.type === "input_audio_buffer.committed") {
			ws.send(JSON.stringify({ type: "server", msg: "AUDIO.COMMITTED" }));

			
		} else if (event.type === "input_audio_buffer.speech_started") {
			ws.send(JSON.stringify({ type: "server", msg: "AUDIO.COMMITTED" }));

			console.log("------- input_audio_buffer.speech_started -------");
			console.log(event);
		} else if (event.type === "input_audio_buffer.speech_stopped") {
			console.log("------- input_audio_buffer.speech_stopped -------");
			console.log(event);
		}

		// EventProcessor-driven events
		if (event.type in client.conversation.EventProcessors) {
			try {
				switch (event.type) {
					case "response.created": {
						const respId = event?.response?.id;
						if (!acceptingResponses) {
							if (respId) cancelResponseById(respId); // don’t forward to device
							break;
						}
						if (respId) activeResponseId = respId;
						console.log("response.created", event);
						ws.send(JSON.stringify({ type: "server", msg: "RESPONSE.CREATED" }));
						break;
					}

					case "response.output_item.added": {
						// Track items only for the active/accepted response
						const belongsToActive =
							acceptingResponses &&
							event?.response_id &&
							activeResponseId &&
							event.response_id === activeResponseId;

						console.log("response.output_item.added", event);
						if (belongsToActive && event.item?.id) {
							console.log("foobar", event.item.id);
							currentItemId = event.item.id;
							currentCallId = event.item.call_id;
						}
						break;
					}

					case "response.audio.delta": {
						// Only forward audio for the current active response while accepting
						const respId = event?.response_id || event?.response?.id || null;
						if (!acceptingResponses || !activeResponseId || respId !== activeResponseId) {
							break; // gate
						}

						// Mark that we streamed audio for the CURRENT ACTIVE response id
						streamedAudioFor.add(activeResponseId);

						const { delta } = client.conversation.processEvent(event);
						try {
							if (delta?.audio?.buffer) {
								const pcmBuffer = Buffer.from(delta.audio.buffer);
								for (let offset = 0; offset < pcmBuffer.length; offset += FRAME_SIZE) {
									const frame = pcmBuffer.subarray(offset, offset + FRAME_SIZE);
									try {
										const encodedPacket = encoder.encode(frame);
										ws.send(encodedPacket);
									} catch {
										/* skip frame */
									}
								}
							}
						} catch (audioError) {
							console.error("Error processing audio delta:", audioError);
						}
						break;
					}

					case "conversation.item.created":
						console.log("user said: ", event.item);
						break;

					case "conversation.item.input_audio_transcription.completed": {
						console.log("user transcription:", event);
						// After INTERRUPT, first user transcription indicates a fresh turn; re-open gating
						if (awaitingNewUserUtterance) {
							awaitingNewUserUtterance = false;
							acceptingResponses = true;
							activeResponseId = null;
						}
						break;
					}
				}
			} catch (error) {
				console.error("Error processing event:", error);
				console.error("Event that caused the error:", event);
				ws.send(JSON.stringify({ type: "server", msg: "RESPONSE.ERROR" }));
			}
		}
	});

	client.realtime.on("close", () => ws.close());

	// Relay: Browser Event -> OpenAI Realtime API Event
	// Queue data (with binary flag) while connecting to OpenAI
	const messageQueue: { data: RawData; isBinary: boolean }[] = [];

	const messageHandler = async (data: any, isBinary: boolean) => {
		try {
			// Binary: PCM16 frames from device
			if (isBinary) {
				const base64Data = data.toString("base64");
				const evt = {
					event_id: RealtimeUtils.generateId("evt_"),
					type: "input_audio_buffer.append",
					audio: base64Data,
				};
				if (isDev && connectionPcmFile) {
					await connectionPcmFile.write(data);
				}
				client.realtime.send(evt.type, evt);
				return;
			}

			// Text: control messages
			const message = JSON.parse(data.toString("utf-8"));

			// Manual “end-of-speech” (used when turn_detection is null)
			if (message.type === "instruction" && message.msg === "end_of_speech") {
				console.log("end_of_speech detected");

				client.realtime.send("input_audio_buffer.commit", {
					event_id: RealtimeUtils.generateId("evt_"),
					type: "input_audio_buffer.commit",
				});

				client.realtime.send("response.create", {
					event_id: RealtimeUtils.generateId("evt_"),
					type: "response.create",
				});

				client.realtime.send("input_audio_buffer.clear", {
					event_id: RealtimeUtils.generateId("evt_"),
					type: "input_audio_buffer.clear",
				});
			}
			// Barge-in / interrupt
			else if (message.type === "instruction" && message.msg === "INTERRUPT") {
				console.log("interrupt detected", message);

				// Gate new responses until we hear a new user transcription
				awaitingNewUserUtterance = true;
				acceptingResponses = false;

				// Cancel the active response (best-effort) and clear streaming marks
				cancelResponseById(activeResponseId);
				activeResponseId = null;
				streamedAudioFor.clear();

				// Clear any currently buffered input on the OpenAI side
				client.realtime.send("input_audio_buffer.clear", {
					event_id: RealtimeUtils.generateId("evt_"),
					type: "input_audio_buffer.clear",
				});

				// We intentionally do NOT call conversation.item.truncate here (clock mismatch issues).
				// Server-side gating + cancel prevents any old audio from reaching the device.
			}
		} catch (e: unknown) {
			console.error((e as Error).message);
			console.log(`Error parsing event from client: ${data}`);
		}
	};

	ws.on("message", (data: any, isBinary: boolean) => {
		if (!client.isConnected()) {
			messageQueue.push({ data, isBinary });
		} else {
			messageHandler(data, isBinary);
		}
	});

	// Add error handler
	ws.on("error", (error: any) => {
		console.error("WebSocket error:", error);
		client.disconnect();
	});

	// Add more detailed close handling
	ws.on("close", async (code: number, reason: string) => {
		console.log(`WebSocket closed with code ${code}, reason: ${reason}`);
		client.disconnect();
		// IMPORTANT: Do NOT close connectionPcmFile here; main.ts owns it and closes it.
	});

	// Connect to the OpenAI Realtime API
	try {
		console.log(`Connecting to OpenAI...`);
		const sessionOptions = {
			model: "gpt-4o-realtime-preview-2025-06-03",
			// Keep semantic VAD. If you switch to host-controlled VAD, set this to null.
			turn_detection: {
				type: "server_vad",
			},
			// input_audio_noise_reduction: {
			// 	type: "near_field",
			// },
			voice: "ash",
			instructions: systemPrompt,
			input_audio_transcription: { model: "whisper-1" },
		};
		await client.connect(sessionOptions as any);
	} catch (e: unknown) {
		console.log(`Error connecting to OpenAI: ${e as Error}`);
		ws.close();
		return;
	}
	console.log(`Connected to OpenAI successfully!`);

	// Replay queued messages with preserved binary flag
	while (messageQueue.length) {
		const queued = messageQueue.shift()!;
		await messageHandler(queued.data, queued.isBinary);
	}
};
