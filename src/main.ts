import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AcousticAnalyzer } from "./audio/AcousticAnalyzer";
import { AegisHologram, type BrainMode } from "./engine/AegisHologram";

interface AegisTelemetryPayload {
  cpu_usage_percent: number;
  ram_used_gb: number;
  ram_total_gb: number;
  active_processes: number;
  guardrail_status: string;
  brain_mode: string;
}

interface AegisExecutionEvent {
  stage: string;
  mode: string;
  action: string;
  message: string;
  timestamp_ms: number;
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

interface VoiceTranscriptEvent {
  text: string;
}

interface TtsAmplitudeEvent {
  amplitude: number;
}

interface TtsFallbackEvent {
  text: string;
}

interface AudioSetupStatusEvent {
  message: string;
}

interface MacroProgressEvent {
  macroName: string;
  currentStep: number;
  totalSteps: number;
  stepLabel: string;
}

interface VisionScanEvent {
  windowTitle: string;
}

const isTauriEnv = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

class AegisApp {
  private hologram: AegisHologram;
  private acoustic: AcousticAnalyzer;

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
  private btnMicArmed = document.getElementById("btn-mic-armed") as HTMLButtonElement;
  private btnVoiceToggle = document.getElementById("btn-voice-toggle") as HTMLButtonElement;
  private btnVisionToggle = document.getElementById("btn-vision-toggle") as HTMLButtonElement;
  private btnAnalyzeScreen = document.getElementById("btn-analyze-screen") as HTMLButtonElement;
  private btnMicToggle = document.getElementById("btn-mic-toggle") as HTMLButtonElement;
  private voiceTranscriptText = document.getElementById("voice-transcript-text") as HTMLElement;
  private acousticMeter = document.getElementById("acoustic-meter") as HTMLElement;
  private consoleLog = document.getElementById("console-log") as HTMLElement;
  private commandForm = document.getElementById("command-form") as HTMLFormElement;
  private commandInput = document.getElementById("command-input") as HTMLInputElement;
  private stageEl = document.getElementById("hologram-stage") as HTMLElement;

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

    this.btnMicArmed.addEventListener("click", async () => {
      this.micArmed = !this.micArmed;
      this.btnMicArmed.textContent = this.micArmed ? "[ MIC: ARMED ]" : "[ MIC: MUTED ]";
      this.btnMicArmed.classList.toggle("active", this.micArmed);
      if (isTauriEnv()) {
        await invoke("set_mic_armed", { armed: this.micArmed }).catch(() => {});
      }
      this.appendLog(
        this.micArmed
          ? "WAKE-WORD LISTENER ARMED."
          : "WAKE-WORD LISTENER MUTED."
      );
    });

    this.btnVoiceToggle.addEventListener("click", async () => {
      this.voiceEnabled = !this.voiceEnabled;
      this.btnVoiceToggle.textContent = this.voiceEnabled ? "[ VOICE: ON ]" : "[ VOICE: SILENT ]";
      this.btnVoiceToggle.classList.toggle("active", this.voiceEnabled);
      if (!this.voiceEnabled && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
      }
      if (isTauriEnv()) {
        await invoke("set_voice_enabled", { enabled: this.voiceEnabled }).catch(() => {});
      }
      this.appendLog(
        this.voiceEnabled
          ? "NEURAL TTS OUTPUT ENABLED."
          : "NEURAL TTS OUTPUT SILENCED."
      );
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
      this.appendLog(
        this.visionEnabled
          ? "OPTICAL VISION GUARDRAIL READY (ON-DEMAND ONLY)."
          : "OPTICAL VISION HARD-LOCKED BY USER.",
        !this.visionEnabled
      );
    });

    this.btnAnalyzeScreen.addEventListener("click", () => {
      const query = this.commandInput.value.trim() || "analyze my screen";
      this.commandInput.value = "";
      void this.executeDirective(query, true);
    });

    this.btnMicToggle.addEventListener("click", async () => {
      const active = await this.acoustic.toggleMic();
      this.btnMicToggle.textContent = active
        ? "[ FFT: LIVE MIC ]"
        : "[ FFT: PROCEDURAL ]";
      this.btnMicToggle.classList.toggle("active", active);
      this.appendLog(
        active
          ? "ACOUSTIC SENSOR ONLINE // LIVE MICROPHONE FFT ACTIVE."
          : "ACOUSTIC SENSOR MUTED // PROCEDURAL HARMONIC WAVE ENGAGED."
      );
    });

    this.commandForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const raw = this.commandInput.value.trim();
      if (!raw) {
        void this.executeDirective("CORE DIAGNOSTIC PULSE");
      } else {
        void this.executeDirective(raw);
      }
      this.commandInput.value = "";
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
      }
    });
  }

  private async triggerVoiceListen(): Promise<void> {
    this.hologram.triggerExecutePulse(1100);
    if (isTauriEnv()) {
      const state = await invoke<string>("trigger_voice_listen").catch(() => "LISTENING");
      if (state === "INTERRUPTED" && "speechSynthesis" in window) {
        window.speechSynthesis.cancel();
        this.acoustic.setTtsAmplitude(0, false);
        this.appendLog("TTS INTERRUPTED // RETURNING TO IDLE.");
      } else {
        this.voiceTranscriptText.textContent = "LISTENING FOR DIRECTIVE...";
      }
      return;
    }

    // Browser preview fallback
    if (this.voiceState === "SPEAKING") {
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
      this.voiceState = "IDLE";
      this.acoustic.setTtsAmplitude(0, false);
      this.voiceTranscriptText.textContent = "INTERRUPTED // STANDBY";
    } else {
      this.voiceTranscriptText.textContent = "CORE PULSE // DIAGNOSTIC READY";
      void this.executeDirective("CORE DIAGNOSTIC PULSE");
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
        // Ignore if running outside Tauri
      }
    } else {
      this.lastTelemetry.brain_mode = mode;
      this.lastTelemetry.guardrail_status = isCloud
        ? "ALLOWLIST_OVERRIDE_READY"
        : "ALLOWLIST_ENFORCED";
      this.applyTelemetry(this.lastTelemetry);
    }

    this.appendLog(
      isCloud
        ? "ROUTING SWITCHED -> CLOUD UPLINK // ALLOWLIST OVERRIDE PROMPT ARMED."
        : "ROUTING SWITCHED -> LOCAL CORE // AIR-GAPPED GUARDRAILS ENFORCED.",
      isCloud
    );
  }

  private async executeDirective(directive: string, includeScreen = false): Promise<void> {
    const upper = directive.toUpperCase();
    this.hologram.triggerExecutePulse(1400);
    this.appendLog(`EXEC >> ${upper}`, this.currentMode === "CLOUD_UPLINK" || includeScreen);

    if (upper === "CLOUD" || upper === "CLOUD_UPLINK") {
      void this.switchBrainMode("CLOUD_UPLINK");
      return;
    }
    if (upper === "LOCAL" || upper === "LOCAL_CORE") {
      void this.switchBrainMode("LOCAL_CORE");
      return;
    }

    if (upper === "CLEAR MEMORY") {
      if (isTauriEnv()) {
        await invoke("clear_conversation_history").catch(() => {});
      }
      this.appendLog("SQLITE CONVERSATION MEMORY CLEARED.");
      return;
    }

    if (upper === "AUDIT" || upper === "AUDIT LOG") {
      if (isTauriEnv()) {
        const logs = await invoke<
          Array<{ timestamp: string; route_tier: string; action_resolved: string; status: string }>
        >("get_recent_audits", { limit: 5 }).catch(() => []);
        if (logs.length === 0) {
          this.appendLog("AUDIT STORE EMPTY.");
        } else {
          for (const entry of logs) {
            this.appendLog(
              `[AUDIT] ${entry.route_tier} // ${entry.action_resolved} -> ${entry.status}`,
              entry.status !== "SUCCESS"
            );
          }
        }
      } else {
        this.appendLog("[PREVIEW] AUDIT STORE REQUIRES NATIVE TAURI RUNTIME.");
      }
      return;
    }

    if (isTauriEnv()) {
      try {
        const result = await invoke<DirectiveResult>("execute_directive", {
          directive,
          includeScreen,
        });
        if (!result.allowed) {
          this.guardrailBadge.textContent = "ALLOWLIST: VIOLATION";
          setTimeout(() => this.applyTelemetry(this.lastTelemetry), 2200);
        }
      } catch (err) {
        this.appendLog(`EXECUTOR ERROR: ${String(err)}`, true);
      }
      return;
    }

    // Browser-only preview fallback
    const blocked = ["FORMAT", "REGEDIT", "RM -RF", "SHUTDOWN /S", "POWERSHELL"];
    const hit = blocked.find((kw) => upper.includes(kw));
    if (hit) {
      this.appendLog(
        `ALLOWLIST_VIOLATION: BLOCKED KEYWORD '${hit}' DETECTED. EXECUTION DENIED.`,
        true
      );
      return;
    }

    setTimeout(() => {
      this.appendLog(
        `[PREVIEW] VERIFIED // CPU ${this.lastTelemetry.cpu_usage_percent.toFixed(1)}% | PROCS ${this.lastTelemetry.active_processes} | ${this.lastTelemetry.guardrail_status}`
      );
    }, 280);
  }

  private async initTelemetry(): Promise<void> {
    if (isTauriEnv()) {
      await listen<AegisTelemetryPayload>("aegis-telemetry", (event) => {
        this.applyTelemetry(event.payload);
      });
      await listen<AegisExecutionEvent>("aegis-execution", (event) => {
        const { stage, mode, message } = event.payload;
        if (stage === "STARTED" || stage === "UPLINK") {
          this.hologram.triggerExecutePulse(1400);
        }
        const isAmber = stage === "BLOCKED" || stage === "UPLINK" || mode === "CLOUD_UPLINK";
        this.appendLog(message, isAmber);
      });
      await listen<AegisVoiceStateEvent>("aegis-state", (event) => {
        this.voiceState = event.payload.state;
        if (this.voiceState === "LISTENING") {
          this.hologram.triggerExecutePulse(1600);
          this.voiceTranscriptText.textContent = "LISTENING FOR COMMAND...";
        } else if (this.voiceState === "IDLE") {
          this.acoustic.setTtsAmplitude(0, false);
        }
      });
      await listen<VoiceTranscriptEvent>("aegis-transcript", (event) => {
        this.voiceTranscriptText.textContent = `"${event.payload.text}"`;
        this.appendLog(`VOICE.IN >> ${event.payload.text}`);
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
      await listen<AudioSetupStatusEvent>("aegis-audio-status", (event) => {
        this.appendLog(event.payload.message);
      });
      await listen<MacroProgressEvent>("aegis-macro-progress", (event) => {
        const { macroName, currentStep, totalSteps, stepLabel } = event.payload;
        this.hologram.triggerExecutePulse(900);
        this.appendLog(
          `[MACRO ${macroName.toUpperCase()} ${currentStep}/${totalSteps}] ${stepLabel}`
        );
      });
      await listen<VisionScanEvent>("aegis-vision-scan", (event) => {
        this.hologram.triggerOpticalScan(1700);
        this.appendLog(`OPTICAL TARGET: ${event.payload.windowTitle}`, true);
      });
      return;
    }

    // Browser-only preview fallback when not hosted in Tauri WebView2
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

    // High CPU thermal/load alert shifts HUD accent temporarily if > 85%
    if (cpu > 85 && this.currentMode === "LOCAL_CORE") {
      document.body.classList.add("mode-cloud");
    } else if (this.currentMode === "LOCAL_CORE") {
      document.body.classList.remove("mode-cloud");
    }
  }

  private runBootSequence(): void {
    // 0ms: Center core ignites
    this.hologram.setBootStage("core");

    // 150ms: 3D gyroscopic shield rings expand outward
    setTimeout(() => {
      this.hologram.setBootStage("rings");
    }, 150);

    // 300ms: Corner brackets snap in
    setTimeout(() => {
      this.hudLayer.classList.add("boot-brackets");
    }, 300);

    // 450ms: Terminal types out boot line & HUD panels reveal at 600ms
    setTimeout(() => {
      this.hudLayer.classList.add("boot-ready");
      this.typeLogLine("A.E.G.I.S. ONLINE // LOCAL GUARDRAILS VERIFIED", () => {
        this.appendLog("AEGIS.INIT // GUARDRAILS LOCKED. AWAITING DIRECTIVE.");
      });
    }, 450);
  }

  private typeLogLine(text: string, onComplete?: () => void): void {
    const line = document.createElement("div");
    line.className = "log-entry";
    line.textContent = "> ";
    this.consoleLog.appendChild(line);

    let idx = 0;
    const stepMs = Math.max(4, Math.floor(150 / Math.max(1, text.length)));
    const timer = window.setInterval(() => {
      idx += 2;
      line.textContent = `> ${text.slice(0, idx)}`;
      this.consoleLog.scrollTop = this.consoleLog.scrollHeight;
      if (idx >= text.length) {
        window.clearInterval(timer);
        onComplete?.();
      }
    }, stepMs);
  }

  private appendLog(message: string, amber = false): void {
    const line = document.createElement("div");
    line.className = amber ? "log-entry amber" : "log-entry";
    line.textContent = `> ${message}`;
    this.consoleLog.appendChild(line);
    this.consoleLog.scrollTop = this.consoleLog.scrollHeight;
  }
}

window.addEventListener("DOMContentLoaded", () => {
  new AegisApp();
});
