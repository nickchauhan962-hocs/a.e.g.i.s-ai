import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AcousticAnalyzer } from "./audio/AcousticAnalyzer";
import { BrowserVoiceFallback } from "./audio/BrowserVoiceFallback";
import {
  FreeTalkbackEngine,
  type KokoroStatus,
  type TalkbackLang,
  type TalkbackState,
  type TtsEngineMode,
} from "./audio/FreeTalkbackEngine";
import { VoiceOrchestrator } from "./audio/VoiceOrchestrator";
import { GeminiLiveAudioEngine } from "./audio/GeminiLiveAudioEngine";
import {
  getStoredHfToken,
  saveStoredHfToken,
  streamBrainReply,
} from "./brain/HuggingFaceBrain";
import { AegisIntelligenceCore } from "./intelligence/AegisIntelligenceCore";
import {
  fetchGeminiEphemeralToken,
  GeminiLiveClient,
  type GeminiVoiceName,
  type LiveConnectionState,
  type LiveToolCall,
} from "./brain/GeminiLiveClient";
import { AegisHologram, type BrainMode } from "./engine/AegisHologram";
import { ExecutiveDashboard } from "./ui/ExecutiveDashboard";
import type { KokoroVoiceId } from "./workers/tts.worker";

interface AegisTelemetryPayload {
  cpu_usage_percent: number;
  ram_used_gb: number;
  ram_total_gb: number;
  active_processes: number;
  guardrail_status: string;
  brain_mode: string;
}

interface DirectiveResult {
  allowed: boolean;
  mode: string;
  action: string;
  message: string;
}

interface AegisVoiceStateEvent {
  state: "IDLE" | "LISTENING" | "SPEAKING";
  mode: string;
}

interface TtsAmplitudeEvent {
  amplitude: number;
}

interface TtsFallbackEvent {
  text: string;
}

interface VisionScanEvent {
  windowTitle: string;
}

const isTauriEnv = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

class AegisApp {
  private hologram: AegisHologram;
  private acoustic: AcousticAnalyzer;
  private browserVoice: BrowserVoiceFallback | null = null;
  private intelligence: AegisIntelligenceCore;
  private dashboard: ExecutiveDashboard;
  private talkback: FreeTalkbackEngine;
  private orchestrator: VoiceOrchestrator;
  private geminiAudio: GeminiLiveAudioEngine;
  private geminiLive: GeminiLiveClient;

  private hudLayer = document.getElementById("hud-layer") as HTMLElement;
  private cpuValue = document.getElementById("cpu-value") as HTMLElement;
  private cpuBar = document.getElementById("cpu-bar") as HTMLElement;
  private ramValue = document.getElementById("ram-value") as HTMLElement;
  private ramBar = document.getElementById("ram-bar") as HTMLElement;
  private procValue = document.getElementById("proc-value") as HTMLElement;
  private guardrailBadge = document.getElementById("guardrail-badge") as HTMLElement;
  private modeIndicator = document.getElementById("mode-indicator") as HTMLElement;
  private btnLocalCore = document.getElementById("btn-local-core") as HTMLButtonElement;
  private btnCloudUplink = document.getElementById("btn-cloud-uplink") as HTMLButtonElement;
  private btnLiveLink = document.getElementById("btn-live-link") as HTMLButtonElement;
  private btnTalkbackToggle = document.getElementById("btn-talkback-toggle") as HTMLButtonElement;
  private btnTalkbackInterrupt = document.getElementById("btn-talkback-interrupt") as HTMLButtonElement;
  private kokoroStatusBadge = document.getElementById("kokoro-status-badge") as HTMLElement;
  private kokoroVoiceSelect = document.getElementById("kokoro-voice-select") as HTMLSelectElement;
  private sttLangSelect = document.getElementById("stt-lang-select") as HTMLSelectElement;
  private ttsModeSelect = document.getElementById("tts-mode-select") as HTMLSelectElement;
  private btnCloudAuth = document.getElementById("btn-cloud-auth") as HTMLButtonElement;
  private cloudAuthModal = document.getElementById("cloud-auth-modal") as HTMLElement;
  private cloudAuthStatusDesc = document.getElementById("cloud-auth-status-desc") as HTMLElement;
  private cloudAuthEmail = document.getElementById("cloud-auth-email") as HTMLInputElement;
  private cloudAuthSecret = document.getElementById("cloud-auth-secret") as HTMLInputElement;
  private btnCloudLogout = document.getElementById("btn-cloud-logout") as HTMLButtonElement;
  private btnCancelCloudAuth = document.getElementById("btn-cancel-cloud-auth") as HTMLButtonElement;
  private btnSubmitCloudAuth = document.getElementById("btn-submit-cloud-auth") as HTMLButtonElement;
  private btnSetGeminiKey = document.getElementById("btn-set-gemini-key") as HTMLButtonElement;
  private btnSetHfToken = document.getElementById("btn-set-hf-token") as HTMLButtonElement;
  private hfTokenModal = document.getElementById("hf-token-modal") as HTMLElement;
  private hfTokenInput = document.getElementById("hf-token-input") as HTMLInputElement;
  private btnCancelHfToken = document.getElementById("btn-cancel-hf-token") as HTMLButtonElement;
  private btnSaveHfToken = document.getElementById("btn-save-hf-token") as HTMLButtonElement;
  private voiceSelect = document.getElementById("voice-select") as HTMLSelectElement;
  private btnMicArmed = document.getElementById("btn-mic-armed") as HTMLButtonElement;
  private btnVoiceToggle = document.getElementById("btn-voice-toggle") as HTMLButtonElement;
  private btnVisionToggle = document.getElementById("btn-vision-toggle") as HTMLButtonElement;
  private btnMicToggle = document.getElementById("btn-mic-toggle") as HTMLButtonElement;
  private geminiKeyModal = document.getElementById("gemini-key-modal") as HTMLElement;
  private geminiKeyInput = document.getElementById("gemini-key-input") as HTMLInputElement;
  private btnCancelGeminiKey = document.getElementById("btn-cancel-gemini-key") as HTMLButtonElement;
  private btnSaveGeminiKey = document.getElementById("btn-save-gemini-key") as HTMLButtonElement;
  private btnSettingsToggle = document.getElementById("btn-settings-toggle") as HTMLButtonElement;
  private btnCloseSettings = document.getElementById("btn-close-settings") as HTMLButtonElement;
  private settingsModal = document.getElementById("settings-modal") as HTMLElement;
  private floatingCaption = document.getElementById("floating-caption") as HTMLElement;
  private acousticMeter = document.getElementById("acoustic-meter") as HTMLElement;
  private stageEl = document.getElementById("hologram-stage") as HTMLElement;
  private captionTimer: number | null = null;

  private currentMode: BrainMode = "LOCAL_CORE";
  private micArmed = true;
  private voiceEnabled = true;
  private visionEnabled = true;
  private voiceState: "IDLE" | "LISTENING" | "SPEAKING" = "IDLE";
  private lastTelemetry: AegisTelemetryPayload = {
    cpu_usage_percent: 14.2,
    ram_used_gb: 9.4,
    ram_total_gb: 32.0,
    active_processes: 184,
    guardrail_status: "ALLOWLIST_ENFORCED",
    brain_mode: "LOCAL_CORE",
  };

  constructor() {
    this.hologram = new AegisHologram(this.stageEl);
    this.acoustic = new AcousticAnalyzer();
    this.intelligence = new AegisIntelligenceCore();
    void this.initIntelligenceAndAuth();
    this.dashboard = new ExecutiveDashboard(this.intelligence, (summary) => {
      this.showCaption(`A.E.G.I.S.: ${summary}`, true);
      if (this.geminiLive.isConnected()) {
        this.geminiLive.sendTextTurn(`Read this briefing concisely: ${summary}`);
      } else {
        this.browserVoice?.speakBrowserFallback(summary, this.voiceEnabled);
      }
    });
    this.geminiAudio = new GeminiLiveAudioEngine();
    this.talkback = new FreeTalkbackEngine({
      onStateChange: (state) => this.handleTalkbackStateChange(state),
      onKokoroStatus: (status, progress) =>
        this.handleKokoroStatus(status, progress),
      onInterimTranscript: (text) => {
        this.showCaption(`USER: ${text}...`);
      },
      onFinalTranscript: (text) => {
        this.showCaption(`USER: ${text}`);
        this.appendLog(`USER >> ${text}`);
      },
      onAssistantToken: (fullText) => {
        this.showCaption(`A.E.G.I.S.: ${fullText}`, true);
      },
      onAmplitude: (amp, speaking) => {
        this.acoustic.setTtsAmplitude(amp, speaking);
      },
      onLog: (msg, amber) => this.appendLog(msg, amber),
      onTokenMissing: () => this.openHfTokenModal(),
      intelligence: this.intelligence,
    });
    this.geminiLive = new GeminiLiveClient(this.geminiAudio, {
      onStateChange: (state) => this.handleLiveStateChange(state),
      onInputTranscript: (chunk) => {
        this.appendLog(`USER >> ${chunk}`);
      },
      onInputTurnComplete: (fullTranscript) => {
        void this.syncLiveSessionMemory(fullTranscript);
      },
      onOutputTranscript: (chunk) => this.appendLog(`A.E.G.I.S. >> ${chunk}`, true),
      onLog: (msg, amber) => this.appendLog(msg, amber),
      onToolCall: (call) => this.handleLiveToolCall(call),
      onMicLevel: (rms) => this.acoustic.setLiveMicRms(rms),
    });
    this.orchestrator = new VoiceOrchestrator(
      this.acoustic,
      this.geminiLive,
      this.talkback,
      {
        onLog: (msg, amber) => this.appendLog(msg, amber),
      }
    );

    if (!isTauriEnv()) {
      this.browserVoice = new BrowserVoiceFallback({
        onInterimTranscript: (text) => {
          this.showCaption(`USER: ${text}...`);
        },
        onFinalTranscript: (text) => {
          this.showCaption(`USER: ${text}`);
          void this.executeDirective(text);
        },
        onAmplitude: (amp, speaking) => {
          this.acoustic.setTtsAmplitude(amp, speaking);
        },
        onStatusLog: (msg, amber) => this.appendLog(msg, amber),
        onStateChange: (state) => {
          this.voiceState = state;
          if (state === "LISTENING") {
            this.hologram.triggerExecutePulse(1100);
            this.showCaption("LISTENING...");
          }
        },
      });
    }

    this.bindEvents();
    this.hologram.start(() => {
      const metrics = this.acoustic.getMetrics();
      this.acousticMeter.textContent = `AMP ${metrics.overallAmplitude.toFixed(2)}`;
      return metrics;
    });

    void this.initTelemetry();
    this.runBootSequence();
  }

  private bindEvents(): void {
    this.btnLocalCore.addEventListener("click", () => {
      void this.switchBrainMode("LOCAL_CORE");
    });

    this.btnCloudUplink.addEventListener("click", () => {
      void this.switchBrainMode("CLOUD_UPLINK");
    });

    this.btnLiveLink.addEventListener("click", () => {
      void this.toggleGeminiLive();
    });

    this.btnTalkbackToggle.addEventListener("click", () => {
      this.toggleFreeTalkback();
    });

    this.btnTalkbackInterrupt.addEventListener("click", () => {
      this.orchestrator.interrupt(true);
      this.showCaption("INTERRUPTED // LISTENING...");
    });

    this.kokoroVoiceSelect.addEventListener("change", () => {
      this.talkback.setVoice(this.kokoroVoiceSelect.value as KokoroVoiceId);
    });

    this.sttLangSelect.addEventListener("change", () => {
      this.talkback.setLanguage(this.sttLangSelect.value as TalkbackLang);
    });

    this.ttsModeSelect.addEventListener("change", () => {
      const mode = this.ttsModeSelect.value as TtsEngineMode;
      this.talkback.setTtsMode(mode);
      this.appendLog(
        mode === "cloud"
          ? "TALKBACK TTS // CLOUD FAST MODE ACTIVE (ZERO MODEL DOWNLOAD)."
          : "TALKBACK TTS // KOKORO-82M LOCAL NEURAL VOICE ENABLED."
      );
    });

    this.btnCloudAuth.addEventListener("click", () => {
      this.settingsModal.classList.add("hidden");
      void this.openCloudAuthModal();
    });

    this.btnCancelCloudAuth.addEventListener("click", () => {
      this.cloudAuthModal.classList.add("hidden");
    });

    this.btnCloudLogout.addEventListener("click", async () => {
      await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
      }).catch(() => {});
      this.btnCloudAuth.textContent = "[ CLOUD: SIGNED OUT ]";
      this.cloudAuthStatusDesc.textContent = "SIGNED OUT OF CLOUD ACCOUNT.";
      this.appendLog("CLOUD ACCOUNT // SIGNED OUT.");
    });

    this.btnSubmitCloudAuth.addEventListener("click", async () => {
      const email = this.cloudAuthEmail.value.trim();
      const secret = this.cloudAuthSecret.value;
      const body = email
        ? { email, password: secret, passcode: secret }
        : { passcode: secret };
      try {
        const resp = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify(body),
        });
        const data = (await resp.json().catch(() => ({}))) as {
          authenticated?: boolean;
          user?: { email?: string; name?: string };
          error?: string;
        };
        if (!resp.ok || !data.authenticated) {
          this.cloudAuthStatusDesc.textContent =
            data.error || "AUTHENTICATION FAILED.";
          return;
        }
        this.cloudAuthSecret.value = "";
        this.cloudAuthModal.classList.add("hidden");
        this.btnCloudAuth.textContent = `[ CLOUD: ${(data.user?.name || "OWNER").toUpperCase()} ]`;
        this.appendLog(`CLOUD ACCOUNT // SIGNED IN (${data.user?.email || "owner"}).`);
        await this.intelligence.reloadFromStorage();
      } catch (err: unknown) {
        this.cloudAuthStatusDesc.textContent =
          err instanceof Error ? err.message : "SIGN-IN FAILED.";
      }
    });

    this.btnSetHfToken.addEventListener("click", () => {
      this.settingsModal.classList.add("hidden");
      this.openHfTokenModal();
    });

    this.btnCancelHfToken.addEventListener("click", () => {
      this.hfTokenModal.classList.add("hidden");
    });

    this.btnSaveHfToken.addEventListener("click", () => {
      saveStoredHfToken(this.hfTokenInput.value);
      this.hfTokenModal.classList.add("hidden");
      this.appendLog("HUGGING FACE TOKEN SAVED.");
    });

    this.voiceSelect.addEventListener("change", () => {
      if (this.geminiLive.isConnected()) {
        void this.toggleGeminiLive(true);
      }
    });

    this.btnSetGeminiKey.addEventListener("click", () => {
      this.settingsModal.classList.add("hidden");
      this.openGeminiKeyModal();
    });

    this.btnSettingsToggle.addEventListener("click", () => {
      this.settingsModal.classList.remove("hidden");
    });

    this.btnCloseSettings.addEventListener("click", () => {
      this.settingsModal.classList.add("hidden");
    });

    this.settingsModal.addEventListener("click", (e) => {
      if (e.target === this.settingsModal) {
        this.settingsModal.classList.add("hidden");
      }
    });

    this.btnCancelGeminiKey.addEventListener("click", () => {
      this.geminiKeyModal.classList.add("hidden");
    });

    this.btnSaveGeminiKey.addEventListener("click", () => {
      this.geminiKeyModal.classList.add("hidden");
      this.appendLog(
        "SECURITY POLICY // SET GEMINI_API_KEY IN BACKEND .ENV INSTEAD OF BROWSER STORAGE.",
        true
      );
    });

    this.btnMicArmed.addEventListener("click", async () => {
      this.micArmed = !this.micArmed;
      this.btnMicArmed.textContent = this.micArmed ? "[ MIC: ARMED ]" : "[ MIC: MUTED ]";
      this.btnMicArmed.classList.toggle("active", this.micArmed);
      if (isTauriEnv()) {
        await invoke("set_mic_armed", { armed: this.micArmed }).catch(() => {});
      }
      if (this.talkback.isSupported()) {
        if (this.micArmed) {
          this.orchestrator.startFreeTalkback();
        } else {
          this.orchestrator.stopFreeTalkback();
        }
      } else if (this.browserVoice) {
        if (this.micArmed) {
          this.browserVoice.startListening();
        } else {
          this.browserVoice.stopListening();
        }
      }
    });

    this.btnVoiceToggle.addEventListener("click", async () => {
      this.voiceEnabled = !this.voiceEnabled;
      this.btnVoiceToggle.textContent = this.voiceEnabled ? "[ AUDIO: ON ]" : "[ AUDIO: SILENT ]";
      this.btnVoiceToggle.classList.toggle("active", this.voiceEnabled);
      if (!this.voiceEnabled) {
        this.geminiAudio.flushPlayback();
        this.orchestrator.interrupt(false);
        if (this.browserVoice) {
          this.browserVoice.interruptSpeech();
        } else if ("speechSynthesis" in window) {
          window.speechSynthesis.cancel();
        }
      }
      if (isTauriEnv()) {
        await invoke("set_voice_enabled", { enabled: this.voiceEnabled }).catch(() => {});
      }
    });

    this.btnVisionToggle.addEventListener("click", async () => {
      this.visionEnabled = !this.visionEnabled;
      this.btnVisionToggle.textContent = this.visionEnabled
        ? "[ VISION: READY ]"
        : "[ VISION: LOCKED ]";
      this.btnVisionToggle.classList.toggle("active", this.visionEnabled);
      if (isTauriEnv()) {
        await invoke("set_vision_enabled", { enabled: this.visionEnabled }).catch(() => {});
      }
    });

    this.btnMicToggle.addEventListener("click", async () => {
      const active = await this.orchestrator.toggleVisualizerMic();
      this.btnMicToggle.textContent = active
        ? "[ FFT: LIVE MIC ]"
        : "[ FFT: PROCEDURAL ]";
      this.btnMicToggle.classList.toggle("active", active);
    });

    this.stageEl.addEventListener("click", (e) => {
      if (this.hologram.hitTestCore(e.clientX, e.clientY)) {
        void this.triggerVoiceListen();
      }
    });

    window.addEventListener("keydown", (e) => {
      if (e.key === "F11") {
        e.preventDefault();
        void this.toggleFullscreen();
      } else if (e.altKey && e.code === "Space") {
        e.preventDefault();
        void this.triggerVoiceListen();
      } else if (e.key === "Escape") {
        this.dashboard.close();
        const unified = this.orchestrator.getUnifiedState();
        if (unified === "SPEAKING" || unified === "THINKING") {
          this.orchestrator.interrupt(true);
          this.showCaption("INTERRUPTED // LISTENING...");
        }
      }
    });
  }

  private async initIntelligenceAndAuth(): Promise<void> {
    try {
      await this.intelligence.init();
      if (!isTauriEnv()) {
        const resp = await fetch("/api/auth/me", { credentials: "include" }).catch(
          () => null
        );
        if (resp && resp.ok) {
          const data = (await resp.json()) as {
            authenticated?: boolean;
            user?: { name?: string };
          };
          if (data.authenticated) {
            this.btnCloudAuth.textContent = `[ CLOUD: ${(data.user?.name || "OWNER").toUpperCase()} ]`;
          }
        }
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.message === "AUTH_REQUIRED") {
        this.appendLog("CLOUD AUTH REQUIRED // SIGN IN TO SYNC MEMORY.", true);
        void this.openCloudAuthModal();
      }
    }
  }

  private async openCloudAuthModal(): Promise<void> {
    this.cloudAuthModal.classList.remove("hidden");
    try {
      const resp = await fetch("/api/auth/me", { credentials: "include" });
      if (resp.ok) {
        const data = (await resp.json()) as {
          authenticated?: boolean;
          user?: { email?: string; name?: string };
        };
        this.cloudAuthStatusDesc.textContent = data.authenticated
          ? `SIGNED IN AS ${data.user?.name || "OWNER"} (${data.user?.email || "cloud"}).`
          : "SIGN IN TO SYNCHRONIZE YOUR OWNER PROFILE, MEMORY, AND EXECUTIVE WORKSPACE ACROSS DEVICES.";
      }
    } catch {
      // Ignore probe error
    }
  }

  private openGeminiKeyModal(): void {
    this.geminiKeyInput.value = "";
    this.geminiKeyModal.classList.remove("hidden");
  }

  private openHfTokenModal(): void {
    this.hfTokenInput.value = getStoredHfToken();
    this.hfTokenModal.classList.remove("hidden");
    this.hfTokenInput.focus();
  }

  private toggleFreeTalkback(): void {
    const state = this.talkback.getState();
    if (state === "SPEAKING" || state === "THINKING") {
      this.orchestrator.interrupt(true);
      this.showCaption("INTERRUPTED // LISTENING...");
      return;
    }
    if (this.talkback.isArmed()) {
      this.orchestrator.stopFreeTalkback();
      this.showCaption("TALKBACK STANDBY");
    } else {
      this.browserVoice?.stopListening();
      this.browserVoice?.interruptSpeech();
      this.orchestrator.startFreeTalkback();
    }
  }

  private handleTalkbackStateChange(state: TalkbackState): void {
    this.orchestrator.handleTalkbackState(state);
    const isActive = state !== "IDLE";
    this.btnTalkbackToggle.classList.toggle("active", isActive);
    this.btnTalkbackInterrupt.classList.toggle(
      "hidden",
      state !== "SPEAKING" && state !== "THINKING"
    );

    if (state === "IDLE") {
      this.btnTalkbackToggle.textContent = "[ TALKBACK: STANDBY ]";
      this.voiceState = "IDLE";
    } else if (state === "LISTENING") {
      this.btnTalkbackToggle.textContent = "[ TALKBACK: LISTENING ]";
      this.voiceState = "LISTENING";
      this.hologram.triggerExecutePulse(1000);
      this.showCaption("LISTENING...");
    } else if (state === "THINKING") {
      this.btnTalkbackToggle.textContent = "[ TALKBACK: THINKING ]";
      this.voiceState = "IDLE";
    } else if (state === "SPEAKING") {
      this.btnTalkbackToggle.textContent = "[ TALKBACK: SPEAKING ]";
      this.voiceState = "SPEAKING";
    }
  }

  private handleKokoroStatus(status: KokoroStatus, progress?: number): void {
    if ((this.talkback?.getTtsMode() ?? "cloud") === "cloud") {
      this.kokoroStatusBadge.textContent = "VOICE: CLOUD FAST TTS";
      return;
    }
    if (status === "loading") {
      const pct = typeof progress === "number" ? ` ${progress}%` : "...";
      this.kokoroStatusBadge.textContent = `VOICE: KOKORO LOADING${pct}`;
    } else if (status === "ready") {
      this.kokoroStatusBadge.textContent = "VOICE: KOKORO-82M READY";
    } else {
      this.kokoroStatusBadge.textContent = "VOICE: BROWSER FALLBACK";
    }
  }

  private async syncLiveSessionMemory(fullTranscript: string): Promise<void> {
    try {
      const turn = await this.intelligence.prepareTurn(fullTranscript, {
        spokenMode: true,
        source: "gemini_live",
      });
      if (turn.storedMemories.length > 0 && this.geminiLive.isConnected()) {
        const summaries = turn.storedMemories.map((m) => m.summary).join(" | ");
        this.geminiLive.sendContextUpdate(
          `[MEMORY UPDATE] Confirmed and persisted for owner: ${summaries}`
        );
      }
    } catch {
      // Non-fatal memory sync error
    }
  }

  private async toggleGeminiLive(forceConnect = false): Promise<void> {
    if (this.geminiLive.isConnected() && !forceConnect) {
      this.orchestrator.stopGeminiLive();
      return;
    }

    this.browserVoice?.stopListening();
    this.browserVoice?.interruptSpeech();

    try {
      const [session, liveInstruction] = await Promise.all([
        fetchGeminiEphemeralToken(),
        this.intelligence.buildLiveSessionSystemInstruction(),
      ]);
      const voice = (this.voiceSelect.value as GeminiVoiceName) || "Charon";
      await this.orchestrator.startGeminiLive(
        session.token,
        session.model,
        voice,
        liveInstruction
      );
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "GEMINI_API_KEY missing in backend .env";
      this.appendLog(`LIVE.AUTH // ${msg}`, true);
      this.showCaption("SET GEMINI_API_KEY IN BACKEND .ENV FOR LIVE LINK", true);
    }
  }

  private handleLiveStateChange(state: LiveConnectionState): void {
    this.orchestrator.handleGeminiState(state);
    if (state === "OFFLINE") {
      this.btnLiveLink.textContent = "[ LIVE LINK: OFFLINE ]";
      this.btnLiveLink.classList.remove("active");
      this.acoustic.setExternalOutputAnalyser(null);
      return;
    }

    if (state === "CONNECTING") {
      this.btnLiveLink.textContent = "[ LIVE LINK: HANDSHAKE ]";
      this.btnLiveLink.classList.add("active");
      this.hologram.triggerExecutePulse(1400);
      return;
    }

    this.acoustic.setExternalOutputAnalyser(this.geminiAudio.getOutputAnalyser());
    this.btnLiveLink.classList.add("active");

    if (state === "LISTENING") {
      this.voiceState = "LISTENING";
      this.btnLiveLink.textContent = "[ LIVE: LISTENING ]";
    } else if (state === "SPEAKING") {
      this.voiceState = "SPEAKING";
      this.btnLiveLink.textContent = "[ LIVE: SPEAKING ]";
    }
  }

  private async handleLiveToolCall(call: LiveToolCall): Promise<Record<string, unknown>> {
    this.hologram.triggerExecutePulse(1400);

    if (call.name === "execute_os_action") {
      const directive = String(call.args.directive ?? "status");
      const profile = await this.intelligence.getOwnerProfile();
      const classification = this.intelligence.classifier.classify(directive);
      const assessment = this.intelligence.guardrails.assess(
        directive,
        classification,
        profile.constraints
      );
      if (assessment.requiresConfirmation) {
        return {
          allowed: false,
          requiresConfirmation: true,
          message: assessment.reason,
          directive,
        };
      }
      if (isTauriEnv()) {
        const res = await invoke<DirectiveResult>("execute_directive", {
          directive,
          includeScreen: false,
        }).catch((err) => ({ allowed: false, message: String(err), action: "ERROR" }));
        return res as Record<string, unknown>;
      }
      return { status: "PREVIEW_EXECUTED", directive };
    }

    if (call.name === "run_workflow_macro") {
      const macroName = String(call.args.macro_name ?? "work mode");
      if (isTauriEnv()) {
        const res = await invoke<DirectiveResult>("execute_directive", {
          directive: macroName,
          includeScreen: false,
        }).catch((err) => ({ allowed: false, message: String(err), action: "ERROR" }));
        return res as Record<string, unknown>;
      }
      return { status: "PREVIEW_MACRO_EXECUTED", macroName };
    }

    if (call.name === "get_system_diagnostics") {
      if (isTauriEnv()) {
        const res = await invoke<DirectiveResult>("execute_directive", {
          directive: "diagnostics",
          includeScreen: false,
        }).catch((err) => ({ allowed: false, message: String(err), action: "ERROR" }));
        return res as Record<string, unknown>;
      }
      return {
        cpu_usage_percent: this.lastTelemetry.cpu_usage_percent,
        ram_used_gb: this.lastTelemetry.ram_used_gb,
        ram_total_gb: this.lastTelemetry.ram_total_gb,
        active_processes: this.lastTelemetry.active_processes,
        mode: "BROWSER_PREVIEW",
      };
    }

    if (call.name === "analyze_active_screen") {
      const question = String(call.args.question ?? "analyze my screen");
      this.hologram.triggerOpticalScan(1700);
      if (isTauriEnv()) {
        const res = await invoke<DirectiveResult>("execute_directive", {
          directive: question,
          includeScreen: true,
        }).catch((err) => ({ allowed: false, message: String(err), action: "ERROR" }));
        return res as Record<string, unknown>;
      }
      return {
        status: "OPTICAL_SCAN_PREVIEW",
        message: "Native screen capture requires compiled Tauri Rust backend.",
      };
    }

    if (call.name === "manage_executive_workspace") {
      const op = String(call.args.operation ?? "daily_briefing");
      const title = call.args.title ? String(call.args.title) : "";
      const projectName = call.args.project_name
        ? String(call.args.project_name)
        : undefined;

      if (op === "daily_briefing") {
        const brief = await this.intelligence.briefing.buildDailyBriefing();
        return { summary: brief.spokenSummary, briefing: brief };
      }
      if (op === "recommend_priority") {
        const [projects, tasks, blockers] = await Promise.all([
          this.intelligence.projects.listProjects(),
          this.intelligence.tasks.listTasks(),
          this.intelligence.blockers.listBlockers("open"),
        ]);
        return this.intelligence.recommender.recommendNext({
          projects,
          tasks,
          blockers,
        }) as unknown as Record<string, unknown>;
      }
      if (op === "list_projects") {
        return { projects: await this.intelligence.projects.listProjects() };
      }
      if (op === "list_tasks") {
        return { tasks: await this.intelligence.tasks.listTasks() };
      }
      if (op === "list_blockers") {
        return { blockers: await this.intelligence.blockers.listBlockers("open") };
      }
      if (op === "add_task" && title) {
        const created = await this.intelligence.tasks.createTask({
          title,
          projectName,
          source: "gemini_live_tool",
        });
        this.intelligence.notifyChanged();
        return created as unknown as Record<string, unknown>;
      }
      if (op === "complete_task" && title) {
        const completed = await this.intelligence.tasks.completeTask(title);
        this.intelligence.notifyChanged();
        return { completed };
      }
      return { error: `Unsupported workspace operation: ${op}` };
    }

    return { error: `Unknown tool: ${call.name}` };
  }

  private async triggerVoiceListen(): Promise<void> {
    this.hologram.triggerExecutePulse(1100);

    if (this.geminiLive.isConnected()) {
      await this.toggleGeminiLive();
      return;
    }

    if (this.talkback.isSupported()) {
      this.toggleFreeTalkback();
      return;
    }

    if (isTauriEnv()) {
      const state = await invoke<string>("trigger_voice_listen").catch(() => "LISTENING");
      if (state === "INTERRUPTED" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
        this.acoustic.setTtsAmplitude(0, false);
      }
      return;
    }

    // Browser voice fallback when no Gemini key is set
    if (this.browserVoice) {
      if (this.browserVoice.isSpeaking()) {
        this.browserVoice.interruptSpeech();
        this.showCaption("INTERRUPTED");
      } else if (this.browserVoice.isListening()) {
        this.browserVoice.stopListening();
        this.showCaption("MIC STANDBY");
      } else {
        this.browserVoice.startListening();
      }
    }
  }

  private async toggleFullscreen(): Promise<void> {
    if (isTauriEnv()) {
      try {
        await invoke<boolean>("toggle_fullscreen");
        return;
      } catch {
        // Fallback below
      }
    }
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen().catch(() => {});
    } else {
      await document.exitFullscreen().catch(() => {});
    }
  }

  private async switchBrainMode(mode: BrainMode): Promise<void> {
    this.currentMode = mode;
    this.hologram.setMode(mode);

    const isCloud = mode === "CLOUD_UPLINK";
    document.body.classList.toggle("mode-cloud", isCloud);
    this.btnLocalCore.classList.toggle("active", !isCloud);
    this.btnCloudUplink.classList.toggle("active", isCloud);
    this.modeIndicator.textContent = mode;

    if (isTauriEnv()) {
      try {
        await invoke("set_brain_mode", { mode });
      } catch {
        // Ignore if outside Tauri
      }
    } else {
      this.lastTelemetry.brain_mode = mode;
      this.lastTelemetry.guardrail_status = isCloud
        ? "ALLOWLIST_OVERRIDE_READY"
        : "ALLOWLIST_ENFORCED";
      this.applyTelemetry(this.lastTelemetry);
    }
  }

  private async executeDirective(directive: string, includeScreen = false): Promise<void> {
    this.hologram.triggerExecutePulse(1400);

    if (this.geminiLive.isConnected() && !includeScreen) {
      const turn = await this.intelligence.prepareTurn(directive, {
        spokenMode: true,
        source: "text_to_gemini_live",
      });
      if (turn.directReply) {
        this.showCaption(`A.E.G.I.S.: ${turn.directReply}`, true);
        return;
      }
      if (turn.storedMemories.length > 0) {
        const summaries = turn.storedMemories.map((m) => m.summary).join(" | ");
        this.geminiLive.sendContextUpdate(
          `[MEMORY UPDATE] Confirmed and persisted for owner: ${summaries}`
        );
      }
      this.geminiLive.sendTextTurn(directive);
      return;
    }

    if (isTauriEnv()) {
      await invoke<DirectiveResult>("execute_directive", {
        directive,
        includeScreen,
      }).catch(() => {});
      return;
    }

    // Browser intelligence core response (shared owner profile, memory, and streaming brain)
    const turn = await this.intelligence.prepareTurn(directive, {
      spokenMode: true,
      source: "browser_directive",
    });
    if (turn.directReply) {
      this.showCaption(`A.E.G.I.S.: ${turn.directReply}`, true);
      this.browserVoice?.speakBrowserFallback(turn.directReply, this.voiceEnabled);
      return;
    }

    try {
      let streamed = "";
      await streamBrainReply({
        messages: [{ role: "user", content: directive }],
        systemContext: turn.systemPrompt,
        onToken: (token) => {
          streamed += token;
          this.showCaption(`A.E.G.I.S.: ${streamed}`, true);
        },
      });
      if (streamed.trim()) {
        this.browserVoice?.speakBrowserFallback(streamed.trim(), this.voiceEnabled);
        return;
      }
    } catch {
      // Fall back to grounded local intelligence response below
    }

    const fallbackReply = await this.intelligence.buildGroundedFallbackResponse(
      directive
    );
    this.showCaption(`A.E.G.I.S.: ${fallbackReply}`, true);
    this.browserVoice?.speakBrowserFallback(fallbackReply, this.voiceEnabled);
  }

  private async initTelemetry(): Promise<void> {
    if (isTauriEnv()) {
      await listen<AegisTelemetryPayload>("aegis-telemetry", (event) => {
        this.applyTelemetry(event.payload);
      });
      await listen<AegisVoiceStateEvent>("aegis-state", (event) => {
        this.voiceState = event.payload.state;
        if (this.voiceState === "LISTENING") {
          this.hologram.triggerExecutePulse(1600);
        } else if (this.voiceState === "IDLE") {
          this.acoustic.setTtsAmplitude(0, false);
        }
      });
      await listen<TtsAmplitudeEvent>("aegis-tts-amplitude", (event) => {
        this.acoustic.setTtsAmplitude(
          event.payload.amplitude,
          this.voiceState === "SPEAKING" || event.payload.amplitude > 0.01
        );
      });
      await listen<TtsFallbackEvent>("aegis-tts-fallback", (event) => {
        if (this.voiceEnabled && "speechSynthesis" in window) {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(event.payload.text);
          utter.rate = 1.04;
          utter.pitch = 0.92;
          window.speechSynthesis.speak(utter);
        }
      });
      await listen<VisionScanEvent>("aegis-vision-scan", () => {
        this.hologram.triggerOpticalScan(1700);
      });
      return;
    }

    // Browser-only preview telemetry
    window.setInterval(() => {
      const jitter = (Math.random() - 0.5) * 4.5;
      this.lastTelemetry.cpu_usage_percent = Math.max(
        4,
        Math.min(92, this.lastTelemetry.cpu_usage_percent + jitter)
      );
      this.applyTelemetry(this.lastTelemetry);
    }, 1000);
  }

  private applyTelemetry(data: AegisTelemetryPayload): void {
    this.lastTelemetry = data;

    const cpu = Math.max(0, Math.min(100, data.cpu_usage_percent));
    this.cpuValue.textContent = `${cpu.toFixed(1)}%`;
    this.cpuBar.style.width = `${cpu.toFixed(1)}%`;

    const ramPct =
      data.ram_total_gb > 0 ? (data.ram_used_gb / data.ram_total_gb) * 100 : 0;
    this.ramValue.textContent = `${data.ram_used_gb.toFixed(1)} / ${data.ram_total_gb.toFixed(1)} GB`;
    this.ramBar.style.width = `${Math.min(100, ramPct).toFixed(1)}%`;

    this.procValue.textContent = String(data.active_processes);
    this.guardrailBadge.textContent =
      data.guardrail_status === "ALLOWLIST_ENFORCED"
        ? "ALLOWLIST: ACTIVE"
        : `ALLOWLIST: ${data.guardrail_status.replace(/_/g, " ")}`;

    if (cpu > 85 && this.currentMode === "LOCAL_CORE") {
      document.body.classList.add("mode-cloud");
    } else if (this.currentMode === "LOCAL_CORE") {
      document.body.classList.remove("mode-cloud");
    }
  }

  private runBootSequence(): void {
    this.hologram.setBootStage("core");

    setTimeout(() => {
      this.hologram.setBootStage("rings");
    }, 150);

    setTimeout(() => {
      this.hudLayer.classList.add("boot-brackets");
    }, 300);

    setTimeout(() => {
      this.hudLayer.classList.add("boot-ready");
    }, 450);
  }

  private showCaption(text: string, amber = false): void {
    this.floatingCaption.textContent = text;
    this.floatingCaption.classList.toggle("amber", amber);
    this.floatingCaption.classList.add("visible");
    if (this.captionTimer !== null) {
      window.clearTimeout(this.captionTimer);
    }
    this.captionTimer = window.setTimeout(() => {
      this.floatingCaption.classList.remove("visible");
    }, 5500);
  }

  private appendLog(message: string, amber = false): void {
    if (amber) {
      console.warn(`[A.E.G.I.S.] ${message}`);
    } else {
      console.info(`[A.E.G.I.S.] ${message}`);
    }
    this.showCaption(message, amber);
    if (message.includes("LIVE.AUTH_ERROR") || message.includes("LIVE.SERVER_ERROR")) {
      this.btnLiveLink.textContent = "[ LIVE: KEY ERROR ]";
      this.btnLiveLink.classList.remove("active");
    }
  }
}

window.addEventListener("error", (ev) => {
  console.error("[A.E.G.I.S. Runtime Error]", ev.error || ev.message);
});

const bootAegis = () => {
  try {
    new AegisApp();
  } catch (err) {
    console.error("[A.E.G.I.S. Boot Error]", err);
    document.getElementById("hud-layer")?.classList.add("boot-brackets", "boot-ready");
    const cap = document.getElementById("floating-caption");
    if (cap) {
      cap.textContent = `BOOT ERROR: ${err instanceof Error ? err.message : String(err)}`;
      cap.classList.add("visible", "amber");
    }
  }
};

if (document.readyState === "loading") {
  window.addEventListener("DOMContentLoaded", bootAegis);
} else {
  bootAegis();
}
