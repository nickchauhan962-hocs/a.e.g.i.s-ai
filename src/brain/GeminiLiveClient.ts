import { invoke } from "@tauri-apps/api/core";
import { GeminiLiveAudioEngine } from "../audio/GeminiLiveAudioEngine";
import { VoiceLatencyTracker } from "../audio/VoiceLatencyTracker";

export interface GeminiVadConfig {
  silenceDurationMs: number;
  prefixPaddingMs: number;
  speechRmsThreshold: number;
}

const DEFAULT_VAD_CONFIG: GeminiVadConfig = {
  silenceDurationMs: 450,
  prefixPaddingMs: 120,
  speechRmsThreshold: 0.025,
};

export interface GeminiEphemeralSession {
  token: string;
  model: string;
}

export async function fetchGeminiEphemeralToken(): Promise<GeminiEphemeralSession> {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return invoke<GeminiEphemeralSession>("create_gemini_ephemeral_token");
  }

  const resp = await fetch("/api/gemini-token", {
    method: "POST",
    credentials: "include",
  });
  const data = (await resp.json().catch(() => ({}))) as {
    token?: string;
    model?: string;
    error?: string;
  };
  if (!resp.ok || !data.token) {
    throw new Error(data.error || `Ephemeral token error (${resp.status})`);
  }
  return {
    token: data.token,
    model: data.model || "gemini-3.8-live",
  };
}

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
  onInputTurnComplete?: (fullTranscript: string) => void;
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
  {
    name: "manage_executive_workspace",
    description:
      "Query or update Nick's executive workspace: daily briefing, priority recommendation, active projects, pending/blocked tasks, goals, decisions, and blockers.",
    parameters: {
      type: "OBJECT",
      properties: {
        operation: {
          type: "STRING",
          description:
            "One of: 'daily_briefing', 'recommend_priority', 'list_projects', 'list_tasks', 'list_blockers', 'add_task', 'complete_task'.",
        },
        title: {
          type: "STRING",
          description: "Task title or query when adding or completing a task.",
        },
        project_name: {
          type: "STRING",
          description: "Optional associated project name.",
        },
      },
      required: ["operation"],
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
  private latency = new VoiceLatencyTracker("GEMINI_LIVE");
  private vadConfig: GeminiVadConfig = { ...DEFAULT_VAD_CONFIG };
  private eosTimer: number | null = null;
  private bargeInSuppressingAudio = false;
  private bargeInSuppressTimer: number | null = null;
  private pendingInputTranscript = "";

  public setVadConfig(partial: Partial<GeminiVadConfig>): void {
    this.vadConfig = { ...this.vadConfig, ...partial };
  }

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

  public async connect(
    ephemeralToken: string,
    modelName: string,
    voiceName: GeminiVoiceName,
    systemInstructionOverride?: string
  ): Promise<void> {
    this.disconnect();

    const cleanToken = ephemeralToken.trim();
    if (!cleanToken) {
      this.callbacks.onLog(
        "GEMINI EPHEMERAL TOKEN MISSING // CONFIGURE GEMINI_API_KEY IN BACKEND .ENV.",
        true
      );
      return;
    }

    this.setupComplete = false;
    this.setState("CONNECTING");

    const normalizedModel = modelName.startsWith("models/")
      ? modelName
      : `models/${modelName}`;

    this.callbacks.onLog(
      `UPLINK.HANDSHAKE // CONNECTING ${normalizedModel} (EPHEMERAL TOKEN)...`,
      true
    );

    const wsUrl = `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${encodeURIComponent(cleanToken)}`;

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
            parts: [
              {
                text: systemInstructionOverride?.trim()
                  ? systemInstructionOverride
                  : AEGIS_SYSTEM_INSTRUCTION,
              },
            ],
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          realtimeInputConfig: {
            automaticActivityDetection: {
              disabled: false,
              startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
              endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
              prefixPaddingMs: this.vadConfig.prefixPaddingMs,
              silenceDurationMs: this.vadConfig.silenceDurationMs,
            },
          },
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
        this.latency.markMicCaptureStart();
        await this.audioEngine.start(
          (base64Pcm, rms) => {
            this.callbacks.onMicLevel?.(rms);
            if (this.state === "SPEAKING") {
              this.latency.recordPlaybackMicRms(rms);
            }
            if (this.state === "LISTENING" && rms > this.vadConfig.speechRmsThreshold) {
              this.latency.markSpeechActivity();
              if (this.eosTimer !== null) {
                window.clearTimeout(this.eosTimer);
              }
              this.eosTimer = window.setTimeout(() => {
                this.eosTimer = null;
                this.latency.markEndOfSpeech();
              }, this.vadConfig.silenceDurationMs);
            }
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
              this.latency.markFinalAudioFrameTx();
            }
          },
          (stoppedSources) => {
            if (this.state === "SPEAKING") {
              this.handleLocalBargeIn(stoppedSources);
            }
          },
          () => {
            this.latency.markFirstAudiblePlayback();
          },
          () => {
            if (this.state === "SPEAKING") {
              this.setState("LISTENING");
            }
          },
          (active, rms) => {
            if (active) {
              this.latency.markBargeInOnset(rms);
            } else {
              this.latency.clearBargeInOnset();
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
        const hadLocalBargeIn = this.bargeInSuppressingAudio;
        this.clearBargeInSuppression();
        if (!hadLocalBargeIn && (this.state === "SPEAKING" || this.audioEngine.isPlayingAudio())) {
          this.latency.markBargeInDetected("server_interrupted");
          const stopped = this.audioEngine.flushPlayback();
          this.latency.markPlaybackStopped(stopped, !this.audioEngine.isPlayingAudio());
          this.latency.resetTurn(false);
          if (this.state !== "LISTENING") {
            this.setState("LISTENING");
          }
          this.latency.markListeningResumedAfterBargeIn();
        } else {
          this.audioEngine.flushPlayback();
          this.latency.resetTurn();
          if (this.state !== "LISTENING") {
            this.setState("LISTENING");
          }
        }
      }

      if (sc.inputTranscription?.text) {
        this.pendingInputTranscript += sc.inputTranscription.text;
        this.callbacks.onInputTranscript(sc.inputTranscription.text);
      }

      if (sc.outputTranscription?.text && !this.bargeInSuppressingAudio) {
        this.callbacks.onOutputTranscript(sc.outputTranscription.text);
      }

      const parts = sc.modelTurn?.parts ?? [];
      if (parts.length > 0 && this.pendingInputTranscript.trim()) {
        const completedInput = this.pendingInputTranscript.trim();
        this.pendingInputTranscript = "";
        this.callbacks.onInputTurnComplete?.(completedInput);
      }

      for (const part of parts) {
        if (part.inlineData?.data && part.inlineData.mimeType?.startsWith("audio/pcm")) {
          if (this.bargeInSuppressingAudio) {
            // Drop stale audio chunks from the interrupted server turn
            continue;
          }
          this.latency.markFirstServerResponse();
          this.latency.markFirstAudioChunk();
          if (this.state !== "SPEAKING") {
            this.setState("SPEAKING");
          }
          this.audioEngine.enqueuePcm24kBase64(part.inlineData.data);
        }
      }

      if (sc.turnComplete) {
        if (this.pendingInputTranscript.trim()) {
          const completedInput = this.pendingInputTranscript.trim();
          this.pendingInputTranscript = "";
          this.callbacks.onInputTurnComplete?.(completedInput);
        }
        if (this.bargeInSuppressingAudio) {
          this.clearBargeInSuppression();
        } else {
          this.latency.markResponseComplete();
        }
      }
    }
  }

  public isSuppressingStaleAudio(): boolean {
    return this.bargeInSuppressingAudio;
  }

  /**
   * Public message handler entry point (used by WebSocket onmessage and unit tests).
   */
  public async processServerMessage(msg: Record<string, unknown>): Promise<void> {
    return this.handleServerMessage(msg);
  }

  public interruptPlayback(): boolean {
    if (this.state !== "SPEAKING" && !this.audioEngine.isPlayingAudio()) {
      return false;
    }
    this.latency.markBargeInDetected("local_vad");
    const stopped = this.audioEngine.flushPlayback();
    this.latency.markPlaybackStopped(stopped, !this.audioEngine.isPlayingAudio());
    this.enableBargeInSuppression();
    this.latency.resetTurn(false);
    this.setState("LISTENING");
    this.latency.markListeningResumedAfterBargeIn();
    this.callbacks.onLog("BARGE-IN // PLAYBACK INTERRUPTED. LISTENING...");
    return true;
  }

  private handleLocalBargeIn(stoppedSources = 0): void {
    this.latency.markBargeInDetected("local_vad");
    this.latency.markPlaybackStopped(stoppedSources, !this.audioEngine.isPlayingAudio());
    this.enableBargeInSuppression();
    this.latency.resetTurn(false);
    this.setState("LISTENING");
    this.latency.markListeningResumedAfterBargeIn();
    this.callbacks.onLog("BARGE-IN DETECTED // AUDIO BUFFER FLUSHED.");
  }

  private enableBargeInSuppression(): void {
    this.bargeInSuppressingAudio = true;
    if (this.bargeInSuppressTimer !== null) {
      clearTimeout(this.bargeInSuppressTimer);
    }
    this.bargeInSuppressTimer = setTimeout(() => {
      this.bargeInSuppressTimer = null;
      this.bargeInSuppressingAudio = false;
    }, 2500) as unknown as number;
  }

  private clearBargeInSuppression(): void {
    this.bargeInSuppressingAudio = false;
    if (this.bargeInSuppressTimer !== null) {
      clearTimeout(this.bargeInSuppressTimer);
      this.bargeInSuppressTimer = null;
    }
  }

  public sendContextUpdate(contextNote: string): boolean {
    const trimmed = contextNote.trim();
    if (!trimmed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [{ text: trimmed }],
            },
          ],
          turnComplete: false,
        },
      })
    );
    return true;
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
    if (this.eosTimer !== null) {
      clearTimeout(this.eosTimer);
      this.eosTimer = null;
    }
    this.clearBargeInSuppression();
    this.pendingInputTranscript = "";
    this.latency.resetTurn();
    this.stopSpeakingMonitor();
    this.audioEngine.stop();
    this.setupComplete = false;
    if (this.state !== "OFFLINE") {
      this.setState("OFFLINE");
    }
  }
}
