import { GeminiLiveAudioEngine } from "../audio/GeminiLiveAudioEngine";

export type GeminiVoiceName = "Charon" | "Fenrir" | "Puck" | "Kore";
export type LiveConnectionState = "OFFLINE" | "CONNECTING" | "LISTENING" | "SPEAKING";

export interface LiveToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface GeminiLiveCallbacks {
  onStateChange: (state: LiveConnectionState) => void;
  onInputTranscript: (text: string) => void;
  onOutputTranscript: (text: string) => void;
  onLog: (message: string, amber?: boolean) => void;
  onToolCall: (call: LiveToolCall) => Promise<Record<string, unknown>>;
  onMicLevel?: (rms: number) => void;
}

const AEGIS_SYSTEM_INSTRUCTION = `You are A.E.G.I.S. (Autonomous Executive Guardrail & Intelligence System), Nick's intelligent, sharp, concise tactical desktop co-pilot.
Answer real questions directly, naturally, and concisely without filler or generic boilerplate.
When the user asks to open apps, open URLs, adjust volume, mute, lock the workstation, run workflow macros, inspect system diagnostics, or analyze their screen, invoke the declared tools immediately and verbally confirm the result.`;

const AEGIS_FUNCTION_DECLARATIONS = [
  {
    name: "execute_os_action",
    description:
      "Execute an allowlisted Windows OS action such as launching an app (vscode, chrome, terminal, notepad, calculator), opening an approved URL (github, analytics), setting volume (0-100), muting/unmuting, or locking the workstation.",
    parameters: {
      type: "OBJECT",
      properties: {
        directive: {
          type: "STRING",
          description:
            "Normalized directive string, e.g. 'open vscode', 'open github', 'volume 30', 'mute', 'unmute', 'lock'.",
        },
      },
      required: ["directive"],
    },
  },
  {
    name: "run_workflow_macro",
    description:
      "Execute a multi-step allowlisted workflow macro such as 'work mode', 'focus mode', or 'system lockdown'.",
    parameters: {
      type: "OBJECT",
      properties: {
        macro_name: {
          type: "STRING",
          description: "Name of the macro: 'work mode', 'focus mode', or 'system lockdown'.",
        },
      },
      required: ["macro_name"],
    },
  },
  {
    name: "get_system_diagnostics",
    description: "Retrieve live Windows CPU, RAM, active process count, and guardrail status.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "analyze_active_screen",
    description:
      "Perform an on-demand zero-trust optical scan of the user's active screen or foreground window.",
    parameters: {
      type: "OBJECT",
      properties: {
        question: {
          type: "STRING",
          description: "What to inspect or analyze on the screen.",
        },
      },
      required: ["question"],
    },
  },
];

export class GeminiLiveClient {
  private ws: WebSocket | null = null;
  private audioEngine: GeminiLiveAudioEngine;
  private callbacks: GeminiLiveCallbacks;
  private state: LiveConnectionState = "OFFLINE";
  private speakingMonitor: number | null = null;
  private setupComplete = false;

  constructor(audioEngine: GeminiLiveAudioEngine, callbacks: GeminiLiveCallbacks) {
    this.audioEngine = audioEngine;
    this.callbacks = callbacks;
  }

  public getState(): LiveConnectionState {
    return this.state;
  }

  public isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private async resolveLiveEndpointAndModel(
    apiKey: string,
    preferredModel: string
  ): Promise<{ apiVersion: "v1beta" | "v1alpha"; model: string } | { error: string }> {
    const normalize = (m: string) => (m.startsWith("models/") ? m : `models/${m}`);

    for (const apiVersion of ["v1beta", "v1alpha"] as const) {
      try {
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/${apiVersion}/models?key=${encodeURIComponent(apiKey)}`
        );
        if (!resp.ok) {
          const errJson = (await resp.json().catch(() => ({}))) as {
            error?: { message?: string };
          };
          if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
            return {
              error:
                errJson.error?.message ||
                `Gemini API key rejected (HTTP ${resp.status}). Use a Google AI Studio key (AIza...).`,
            };
          }
          continue;
        }

        const data = (await resp.json()) as {
          models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
        };
        const liveModels = (data.models ?? []).filter((m) =>
          m.supportedGenerationMethods?.includes("bidiGenerateContent")
        );

        if (liveModels.length > 0) {
          const prefNorm = normalize(preferredModel);
          const exact = liveModels.find((m) => m.name === prefNorm);
          const nativeAudio = liveModels.find((m) => m.name?.includes("native-audio"));
          const chosen = exact?.name || nativeAudio?.name || liveModels[0].name!;
          return { apiVersion, model: chosen };
        }
      } catch {
        // Try next version
      }
    }

    return { apiVersion: "v1beta", model: normalize(preferredModel) };
  }

  public async connect(
    apiKey: string,
    modelName: string,
    voiceName: GeminiVoiceName
  ): Promise<void> {
    this.disconnect();

    const cleanKey = apiKey.trim();
    if (!cleanKey) {
      this.callbacks.onLog(
        "GEMINI_API_KEY MISSING // CLICK [ SET GEMINI KEY ] TO CONFIGURE LIVE LINK.",
        true
      );
      return;
    }

    this.setupComplete = false;
    this.setState("CONNECTING");
    this.callbacks.onLog("UPLINK.HANDSHAKE // RESOLVING GEMINI LIVE MODEL...", true);

    const resolved = await this.resolveLiveEndpointAndModel(cleanKey, modelName);
    if ("error" in resolved) {
      this.callbacks.onLog(`LIVE.AUTH_ERROR // ${resolved.error}`, true);
      this.cleanup();
      return;
    }

    const normalizedModel = resolved.model;
    this.callbacks.onLog(`UPLINK.HANDSHAKE // CONNECTING ${normalizedModel} (${resolved.apiVersion})...`, true);

    const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${resolved.apiVersion}.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(cleanKey)}`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      const setupPayload = {
        setup: {
          model: normalizedModel,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName,
                },
              },
            },
          },
          systemInstruction: {
            parts: [{ text: AEGIS_SYSTEM_INSTRUCTION }],
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [
            {
              functionDeclarations: AEGIS_FUNCTION_DECLARATIONS,
            },
          ],
        },
      };

      ws.send(JSON.stringify(setupPayload));
    };

    ws.onmessage = async (event: MessageEvent) => {
      try {
        const rawText =
          event.data instanceof Blob ? await event.data.text() : String(event.data);
        const msg = JSON.parse(rawText) as Record<string, unknown>;
        await this.handleServerMessage(msg);
      } catch (err) {
        this.callbacks.onLog(`LIVE.PARSE_ERROR // ${String(err)}`, true);
      }
    };

    ws.onerror = () => {
      this.callbacks.onLog(
        "LIVE.UPLINK_ERROR // WEBSOCKET CONNECTION FAILED. VERIFY API KEY & MODEL.",
        true
      );
    };

    ws.onclose = (ev: CloseEvent) => {
      const reason = ev.reason ? ` (${ev.reason})` : "";
      if (this.state !== "OFFLINE") {
        this.callbacks.onLog(`LIVE.LINK CLOSED // CODE ${ev.code}${reason}`, true);
      }
      this.cleanup();
    };
  }

  private async handleServerMessage(msg: Record<string, unknown>): Promise<void> {
    if ("error" in msg && msg.error && typeof msg.error === "object") {
      const errObj = msg.error as { code?: number; message?: string; status?: string };
      this.callbacks.onLog(
        `LIVE.SERVER_ERROR (${errObj.code ?? "?"}) // ${errObj.message ?? JSON.stringify(errObj)}`,
        true
      );
      return;
    }

    if ("setupComplete" in msg && !this.setupComplete) {
      this.setupComplete = true;
      try {
        await this.audioEngine.start(
          (base64Pcm, rms) => {
            this.callbacks.onMicLevel?.(rms);
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              this.ws.send(
                JSON.stringify({
                  realtimeInput: {
                    mediaChunks: [
                      {
                        mimeType: "audio/pcm;rate=16000",
                        data: base64Pcm,
                      },
                    ],
                  },
                })
              );
            }
          },
          () => {
            if (this.state === "SPEAKING") {
              this.setState("LISTENING");
              this.callbacks.onLog("BARGE-IN DETECTED // AUDIO BUFFER FLUSHED.");
            }
          }
        );

        this.setState("LISTENING");
        this.startSpeakingMonitor();
        this.callbacks.onLog("LIVE.AUDIO // CONNECTED. LISTENING...");
      } catch (err) {
        this.callbacks.onLog(`MIC INIT FAILED // ${String(err)}`, true);
        this.disconnect();
      }
      return;
    }

    if ("toolCall" in msg && msg.toolCall && typeof msg.toolCall === "object") {
      const toolCall = msg.toolCall as { functionCalls?: LiveToolCall[] };
      const calls = toolCall.functionCalls ?? [];
      if (calls.length > 0) {
        const functionResponses = [];
        for (const call of calls) {
          this.callbacks.onLog(`TOOL.EXEC >> ${call.name.toUpperCase()}`, true);
          const result = await this.callbacks.onToolCall(call);
          functionResponses.push({
            id: call.id,
            name: call.name,
            response: { result },
          });
        }
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(
            JSON.stringify({
              toolResponse: {
                functionResponses,
              },
            })
          );
        }
      }
    }

    if ("serverContent" in msg && msg.serverContent && typeof msg.serverContent === "object") {
      const sc = msg.serverContent as {
        interrupted?: boolean;
        turnComplete?: boolean;
        inputTranscription?: { text?: string };
        outputTranscription?: { text?: string };
        modelTurn?: {
          parts?: Array<{
            text?: string;
            inlineData?: { mimeType?: string; data?: string };
          }>;
        };
      };

      if (sc.interrupted) {
        this.audioEngine.flushPlayback();
        this.setState("LISTENING");
      }

      if (sc.inputTranscription?.text) {
        this.callbacks.onInputTranscript(sc.inputTranscription.text);
      }

      if (sc.outputTranscription?.text) {
        this.callbacks.onOutputTranscript(sc.outputTranscription.text);
      }

      const parts = sc.modelTurn?.parts ?? [];
      for (const part of parts) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/pcm")) {
          if (this.state !== "SPEAKING") {
            this.setState("SPEAKING");
          }
          this.audioEngine.enqueuePcm24kBase64(part.inlineData.data);
        }
      }
    }
  }

  public sendTextTurn(text: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [{ text }],
            },
          ],
          turnComplete: true,
        },
      })
    );
    return true;
  }

  private startSpeakingMonitor(): void {
    this.stopSpeakingMonitor();
    this.speakingMonitor = window.setInterval(() => {
      if (this.state === "SPEAKING" && !this.audioEngine.isPlayingAudio()) {
        this.setState("LISTENING");
      }
    }, 120);
  }

  private stopSpeakingMonitor(): void {
    if (this.speakingMonitor !== null) {
      window.clearInterval(this.speakingMonitor);
      this.speakingMonitor = null;
    }
  }

  private setState(next: LiveConnectionState): void {
    this.state = next;
    this.callbacks.onStateChange(next);
  }

  public disconnect(): void {
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close(1000, "User disconnected");
      } catch {
        // Ignore close errors
      }
    }
    this.cleanup();
  }

  private cleanup(): void {
    this.stopSpeakingMonitor();
    this.audioEngine.stop();
    this.setupComplete = false;
    if (this.state !== "OFFLINE") {
      this.setState("OFFLINE");
    }
  }
}
