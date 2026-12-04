import type { AcousticAnalyzer } from "./AcousticAnalyzer";
import type { FreeTalkbackEngine, TalkbackState } from "./FreeTalkbackEngine";
import type {
  GeminiLiveClient,
  GeminiVoiceName,
  LiveConnectionState,
} from "../brain/GeminiLiveClient";

export type VoiceEngineMode = "NONE" | "GEMINI_LIVE" | "FREE_TALKBACK";
export type UnifiedVoiceState =
  | "IDLE"
  | "LISTENING"
  | "THINKING"
  | "SPEAKING"
  | "INTERRUPTED"
  | "ERROR";

export interface VoiceOrchestratorCallbacks {
  onEngineChange?: (engine: VoiceEngineMode) => void;
  onUnifiedStateChange?: (state: UnifiedVoiceState) => void;
  onLog?: (message: string, amber?: boolean) => void;
}

/**
 * Coordinates exclusive microphone ownership and unified state across
 * Gemini Live (preferred realtime speech-to-speech), FreeTalkbackEngine
 * (STT -> streaming LLM -> Kokoro/fallback TTS), and AcousticAnalyzer.
 */
export class VoiceOrchestrator {
  private activeEngine: VoiceEngineMode = "NONE";
  private unifiedState: UnifiedVoiceState = "IDLE";
  private acoustic: AcousticAnalyzer;
  private geminiLive: GeminiLiveClient;
  private talkback: FreeTalkbackEngine;
  private callbacks: VoiceOrchestratorCallbacks;

  constructor(
    acoustic: AcousticAnalyzer,
    geminiLive: GeminiLiveClient,
    talkback: FreeTalkbackEngine,
    callbacks: VoiceOrchestratorCallbacks = {}
  ) {
    this.acoustic = acoustic;
    this.geminiLive = geminiLive;
    this.talkback = talkback;
    this.callbacks = callbacks;
  }

  public getActiveEngine(): VoiceEngineMode {
    return this.activeEngine;
  }

  public getUnifiedState(): UnifiedVoiceState {
    return this.unifiedState;
  }

  /**
   * Release any competing AcousticAnalyzer getUserMedia stream before
   * handing microphone ownership to Gemini Live or FreeTalkbackEngine.
   */
  public releaseVisualizerMic(): boolean {
    if (this.acoustic.isMicActive()) {
      this.acoustic.disableMic();
      return true;
    }
    return false;
  }

  public async toggleVisualizerMic(): Promise<boolean> {
    if (this.activeEngine !== "NONE" && this.unifiedState !== "IDLE") {
      this.callbacks.onLog?.(
        "MIC LOCKED BY ACTIVE VOICE ENGINE // STOP VOICE SESSION TO USE FFT MIC.",
        true
      );
      return false;
    }
    return this.acoustic.toggleMic();
  }

  public async startGeminiLive(
    apiKey: string,
    model: string,
    voice: GeminiVoiceName,
    systemInstruction?: string
  ): Promise<void> {
    this.stopFreeTalkback();
    this.releaseVisualizerMic();
    this.setActiveEngine("GEMINI_LIVE");
    await this.geminiLive.connect(apiKey, model, voice, systemInstruction);
  }

  public stopGeminiLive(): void {
    if (this.geminiLive.isConnected()) {
      this.geminiLive.disconnect();
    }
    this.acoustic.setExternalOutputAnalyser(null);
    if (this.activeEngine === "GEMINI_LIVE") {
      this.setActiveEngine("NONE");
      this.setUnifiedState("IDLE");
    }
  }

  public startFreeTalkback(): boolean {
    if (this.geminiLive.isConnected()) {
      this.stopGeminiLive();
    }
    this.releaseVisualizerMic();
    const started = this.talkback.startListening();
    if (started) {
      this.setActiveEngine("FREE_TALKBACK");
    } else {
      this.setUnifiedState("ERROR");
    }
    return started;
  }

  public stopFreeTalkback(): void {
    this.talkback.stopListening();
    if (this.activeEngine === "FREE_TALKBACK") {
      this.setActiveEngine("NONE");
      this.setUnifiedState("IDLE");
    }
  }

  public interrupt(resumeListening = true): void {
    if (this.activeEngine === "FREE_TALKBACK") {
      this.setUnifiedState("INTERRUPTED");
      this.talkback.interrupt(resumeListening);
      return;
    }
    if (this.activeEngine === "GEMINI_LIVE") {
      this.setUnifiedState("INTERRUPTED");
      if (resumeListening) {
        this.geminiLive.interruptPlayback();
      } else {
        this.stopGeminiLive();
      }
    }
  }

  public handleGeminiState(state: LiveConnectionState): void {
    if (state === "OFFLINE") {
      if (this.activeEngine === "GEMINI_LIVE") {
        this.setActiveEngine("NONE");
      }
      this.setUnifiedState("IDLE");
      return;
    }
    this.setActiveEngine("GEMINI_LIVE");
    if (state === "CONNECTING") {
      this.setUnifiedState("THINKING");
    } else if (state === "LISTENING") {
      this.setUnifiedState("LISTENING");
    } else if (state === "SPEAKING") {
      this.setUnifiedState("SPEAKING");
    }
  }

  public handleTalkbackState(state: TalkbackState): void {
    if (state === "IDLE") {
      if (this.activeEngine === "FREE_TALKBACK") {
        this.setActiveEngine("NONE");
      }
      this.setUnifiedState("IDLE");
      return;
    }
    this.setActiveEngine("FREE_TALKBACK");
    this.setUnifiedState(state);
  }

  private setActiveEngine(engine: VoiceEngineMode): void {
    if (this.activeEngine !== engine) {
      this.activeEngine = engine;
      this.callbacks.onEngineChange?.(engine);
    }
  }

  private setUnifiedState(state: UnifiedVoiceState): void {
    if (this.unifiedState !== state) {
      this.unifiedState = state;
      this.callbacks.onUnifiedStateChange?.(state);
    }
  }
}
