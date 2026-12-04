declare global {
  interface Window {
    __AEGIS_DEBUG_LATENCY__?: boolean;
  }
}

export function isLatencyDebugEnabled(): boolean {
  if (typeof window === "undefined") return false;
  if (window.__AEGIS_DEBUG_LATENCY__ === true) return true;
  try {
    return new URLSearchParams(window.location.search).get("debugLatency") === "1";
  } catch {
    return false;
  }
}

export interface LatencyTurnMetrics {
  engine: "GEMINI_LIVE" | "FREE_TALKBACK";
  eosToFirstServerMs: number | null;
  eosToFirstAudioChunkMs: number | null;
  eosToFirstAudibleMs: number | null;
  totalResponseMs: number | null;
  peakPlaybackRms: number;
}

export interface BargeInLatencyMetrics {
  engine: "GEMINI_LIVE" | "FREE_TALKBACK";
  triggerSource: "local_vad" | "server_interrupted";
  stoppedSources: number;
  peakPlaybackRms: number;
  speechOnsetToInterruptMs: number | null;
  interruptToPlaybackStopMs: number | null;
  playbackStopToListeningMs: number | null;
}

/**
 * Lightweight performance.now() latency tracker gated behind
 * window.__AEGIS_DEBUG_LATENCY__ or ?debugLatency=1.
 * Never logs API keys, tokens, or conversation content.
 */
export class VoiceLatencyTracker {
  private engine: "GEMINI_LIVE" | "FREE_TALKBACK";
  private micCaptureStartMs = 0;
  private lastSpeechActivityMs = 0;
  private endOfSpeechMs = 0;
  private finalAudioFrameTxMs = 0;
  private firstServerResponseMs = 0;
  private firstAudioChunkMs = 0;
  private firstAudiblePlaybackMs = 0;
  private responseCompleteMs = 0;

  private bargeInOnsetMs = 0;
  private bargeInDetectedMs = 0;
  private playbackStoppedMs = 0;
  private bargeInTriggerSource: "local_vad" | "server_interrupted" = "local_vad";
  private bargeInStoppedSources = 0;
  private peakPlaybackRms = 0;

  constructor(engine: "GEMINI_LIVE" | "FREE_TALKBACK") {
    this.engine = engine;
  }

  public recordPlaybackMicRms(rms: number): void {
    if (rms > this.peakPlaybackRms) {
      this.peakPlaybackRms = rms;
    }
  }

  public markBargeInOnset(rms?: number): void {
    if (this.bargeInOnsetMs === 0) {
      this.bargeInOnsetMs = performance.now();
      if (isLatencyDebugEnabled()) {
        console.info(`[AEGIS BARGE-IN:${this.engine}] first_qualifying_mic_frame`, {
          tMs: Math.round(this.bargeInOnsetMs),
          rms: typeof rms === "number" ? Number(rms.toFixed(4)) : null,
        });
      }
    }
  }

  public clearBargeInOnset(): void {
    this.bargeInOnsetMs = 0;
  }

  public markBargeInDetected(
    triggerSource: "local_vad" | "server_interrupted" = "local_vad"
  ): void {
    this.bargeInDetectedMs = performance.now();
    this.bargeInTriggerSource = triggerSource;
    if (this.bargeInOnsetMs === 0) {
      this.bargeInOnsetMs = this.bargeInDetectedMs;
    }
    if (isLatencyDebugEnabled()) {
      const eventName =
        triggerSource === "local_vad"
          ? "local_vad_trigger"
          : "server_interrupted_event";
      console.info(`[AEGIS BARGE-IN:${this.engine}] ${eventName}`, {
        tMs: Math.round(this.bargeInDetectedMs),
      });
      console.info(`[AEGIS BARGE-IN:${this.engine}] playback_flush_start`, {
        tMs: Math.round(this.bargeInDetectedMs),
      });
    }
  }

  public markPlaybackStopped(stoppedSources = 0, isSilent = true): void {
    this.playbackStoppedMs = performance.now();
    this.bargeInStoppedSources = stoppedSources;
    if (isLatencyDebugEnabled()) {
      console.info(`[AEGIS BARGE-IN:${this.engine}] playback_silence_confirmed`, {
        tMs: Math.round(this.playbackStoppedMs),
        stoppedSources,
        isSilent,
      });
    }
  }

  public markListeningResumedAfterBargeIn(): BargeInLatencyMetrics {
    const listeningResumedMs = performance.now();
    const detected = this.bargeInDetectedMs || listeningResumedMs;
    const stopped = this.playbackStoppedMs || detected;
    const onset = this.bargeInOnsetMs || detected;

    const metrics: BargeInLatencyMetrics = {
      engine: this.engine,
      triggerSource: this.bargeInTriggerSource,
      stoppedSources: this.bargeInStoppedSources,
      peakPlaybackRms: Number(this.peakPlaybackRms.toFixed(4)),
      speechOnsetToInterruptMs: Math.round(detected - onset),
      interruptToPlaybackStopMs: Math.round(stopped - detected),
      playbackStopToListeningMs: Math.round(listeningResumedMs - stopped),
    };

    if (isLatencyDebugEnabled()) {
      console.info(`[AEGIS BARGE-IN:${this.engine}] listening_state_restored`, {
        tMs: Math.round(listeningResumedMs),
      });
      console.info(`[AEGIS BARGE-IN:${this.engine}]`, metrics);
    }

    this.bargeInOnsetMs = 0;
    this.bargeInDetectedMs = 0;
    this.playbackStoppedMs = 0;
    this.bargeInStoppedSources = 0;
    this.peakPlaybackRms = 0;
    return metrics;
  }

  public markMicCaptureStart(): void {
    this.micCaptureStartMs = performance.now();
    this.resetTurn();
    if (isLatencyDebugEnabled()) {
      console.info(`[AEGIS LATENCY:${this.engine}] mic_capture_start t=${Math.round(this.micCaptureStartMs)}ms`);
    }
  }

  public markSpeechActivity(): void {
    const now = performance.now();
    if (this.endOfSpeechMs > 0 && this.firstServerResponseMs === 0) {
      // User resumed speaking before server responded
      this.endOfSpeechMs = 0;
    }
    this.lastSpeechActivityMs = now;
  }

  public markEndOfSpeech(): void {
    if (this.endOfSpeechMs > 0) return;
    this.endOfSpeechMs = performance.now();
    this.finalAudioFrameTxMs = this.endOfSpeechMs;
  }

  public markFinalAudioFrameTx(): void {
    this.finalAudioFrameTxMs = performance.now();
  }

  public markFirstServerResponse(): void {
    if (this.firstServerResponseMs > 0) return;
    this.firstServerResponseMs = performance.now();
  }

  public markFirstAudioChunk(): void {
    if (this.firstAudioChunkMs > 0) return;
    this.firstAudioChunkMs = performance.now();
  }

  public markFirstAudiblePlayback(): void {
    if (this.firstAudiblePlaybackMs > 0) return;
    this.firstAudiblePlaybackMs = performance.now();
  }

  public markResponseComplete(): LatencyTurnMetrics {
    this.responseCompleteMs = performance.now();
    const eos = this.endOfSpeechMs || this.lastSpeechActivityMs || this.finalAudioFrameTxMs;
    const metrics: LatencyTurnMetrics = {
      engine: this.engine,
      eosToFirstServerMs:
        eos && this.firstServerResponseMs
          ? Math.round(this.firstServerResponseMs - eos)
          : null,
      eosToFirstAudioChunkMs:
        eos && this.firstAudioChunkMs
          ? Math.round(this.firstAudioChunkMs - eos)
          : null,
      eosToFirstAudibleMs:
        eos && this.firstAudiblePlaybackMs
          ? Math.round(this.firstAudiblePlaybackMs - eos)
          : null,
      totalResponseMs:
        eos && this.responseCompleteMs
          ? Math.round(this.responseCompleteMs - eos)
          : null,
      peakPlaybackRms: Number(this.peakPlaybackRms.toFixed(4)),
    };

    if (isLatencyDebugEnabled()) {
      console.info(`[AEGIS LATENCY:${this.engine}]`, metrics);
    }
    this.resetTurn();
    return metrics;
  }

  public resetTurn(resetBargeIn = true): void {
    this.endOfSpeechMs = 0;
    this.finalAudioFrameTxMs = 0;
    this.firstServerResponseMs = 0;
    this.firstAudioChunkMs = 0;
    this.firstAudiblePlaybackMs = 0;
    this.responseCompleteMs = 0;
    if (resetBargeIn) {
      this.bargeInOnsetMs = 0;
      this.bargeInDetectedMs = 0;
      this.playbackStoppedMs = 0;
      this.bargeInStoppedSources = 0;
      this.peakPlaybackRms = 0;
    }
  }
}
