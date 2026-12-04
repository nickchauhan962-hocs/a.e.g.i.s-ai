import {
  streamBrainReply,
  trimConversationTurns,
  type BrainMessage,
} from "../brain/HuggingFaceBrain";
import { AegisIntelligenceCore } from "../intelligence/AegisIntelligenceCore";
import type {
  KokoroVoiceId,
  TtsWorkerRequest,
  TtsWorkerResponse,
} from "../workers/tts.worker";
import { cleanTextForSpeech } from "./BrowserVoiceFallback";
import { isLatencyDebugEnabled, VoiceLatencyTracker } from "./VoiceLatencyTracker";

export type TalkbackLang = "en-US" | "en-IN";
export type TalkbackState = "IDLE" | "LISTENING" | "THINKING" | "SPEAKING";
export type KokoroStatus = "loading" | "ready" | "error";
export type TtsEngineMode = "cloud" | "kokoro_local";

export interface FreeTalkbackCallbacks {
  onStateChange: (state: TalkbackState) => void;
  onKokoroStatus: (status: KokoroStatus, progress?: number, error?: string) => void;
  onInterimTranscript: (text: string) => void;
  onFinalTranscript: (text: string) => void;
  onAssistantToken: (fullText: string) => void;
  onAmplitude: (amplitude: number, speaking: boolean) => void;
  onLog: (message: string, amber?: boolean) => void;
  onTokenMissing?: () => void;
  intelligence?: AegisIntelligenceCore;
}

interface SpeechRecognitionAlt {
  transcript: string;
}

interface SpeechRecognitionRes {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlt;
}

interface SpeechRecognitionEvt extends Event {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionRes;
  };
}

interface SpeechRecognitionInstance extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEvt) => void) | null;
  onerror: ((event: Event & { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export class FreeTalkbackEngine {
  private callbacks: FreeTalkbackCallbacks;
  private worker: Worker | null = null;
  private kokoroStatus: KokoroStatus = "loading";
  private ttsMode: TtsEngineMode = "cloud";
  private voice: KokoroVoiceId = "af_heart";
  private lang: TalkbackLang = "en-US";
  private cloudMediaRecorder: MediaRecorder | null = null;
  private cloudMicStream: MediaStream | null = null;

  private recognition: SpeechRecognitionInstance | null = null;
  private armed = false;
  private activeListening = false;
  private pausedForSpeech = false;
  private state: TalkbackState = "IDLE";

  private history: BrainMessage[] = [];
  private activeAbort: AbortController | null = null;
  private generationEpoch = 0;

  // Ordered sentence -> Blob playback queue
  private nextSentenceId = 1;
  private nextExpectedPlayId = 1;
  private streamFinished = true;
  private pendingBlobs = new Map<number, Blob | null>();
  private playing = false;
  private currentAudio: HTMLAudioElement | null = null;
  private currentAudioUrl: string | null = null;
  private currentBufferSource: AudioBufferSourceNode | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private ampRafId: number | null = null;
  private fallbackAmpTimer: number | null = null;
  private fallbackUtteranceCount = 0;
  private activeUtterances = new Set<SpeechSynthesisUtterance>();
  private bargeInStream: MediaStream | null = null;
  private bargeInAnalyser: AnalyserNode | null = null;
  private bargeInRafId: number | null = null;
  private bargeInConsecutiveHits = 0;
  private bargeInCooldownUntil = 0;
  private latency = new VoiceLatencyTracker("FREE_TALKBACK");
  private intelligence: AegisIntelligenceCore;

  constructor(callbacks: FreeTalkbackCallbacks) {
    this.callbacks = callbacks;
    this.intelligence = callbacks.intelligence ?? new AegisIntelligenceCore();
    if ("speechSynthesis" in window) {
      window.speechSynthesis.getVoices();
    }
    this.callbacks.onKokoroStatus("ready");
  }

  public setTtsMode(mode: TtsEngineMode): void {
    this.ttsMode = mode;
    if (mode === "kokoro_local" && !this.worker) {
      this.kokoroStatus = "loading";
      this.initWorker();
    } else if (mode === "cloud") {
      this.callbacks.onKokoroStatus("ready");
    }
  }

  public getTtsMode(): TtsEngineMode {
    return this.ttsMode;
  }

  private initWorker(): void {
    try {
      this.worker = new Worker(
        new URL("../workers/tts.worker.ts", import.meta.url),
        { type: "module" }
      );
      this.worker.addEventListener(
        "message",
        (event: MessageEvent<TtsWorkerResponse>) => {
          this.handleWorkerMessage(event.data);
        }
      );
      this.worker.addEventListener("error", (err) => {
        this.kokoroStatus = "error";
        this.callbacks.onKokoroStatus("error", undefined, err.message);
        this.callbacks.onLog(
          `KOKORO WORKER ERROR // USING BROWSER TTS FALLBACK (${err.message})`,
          true
        );
      });
      const initMsg: TtsWorkerRequest = { type: "init" };
      this.worker.postMessage(initMsg);
    } catch (err: unknown) {
      this.kokoroStatus = "error";
      const message = err instanceof Error ? err.message : "Worker unavailable";
      this.callbacks.onKokoroStatus("error", undefined, message);
    }
  }

  private handleWorkerMessage(msg: TtsWorkerResponse): void {
    if (msg.type === "status") {
      this.kokoroStatus = msg.status;
      this.callbacks.onKokoroStatus(msg.status, msg.progress, msg.error);
      if (msg.status === "ready") {
        this.callbacks.onLog("KOKORO-82M NEURAL VOICE ONLINE (LOCAL WEBASSEMBLY)");
      }
      return;
    }

    if (msg.type === "audio") {
      if (isLatencyDebugEnabled()) {
        console.info(
          `[AEGIS TTS] Worker audio received id=${msg.id} size=${msg.blob.size} nextPlay=${this.nextExpectedPlayId}`
        );
      }
      if (msg.id < this.nextExpectedPlayId) {
        return; // Stale chunk from interrupted turn
      }
      this.latency.markFirstAudioChunk();
      this.pendingBlobs.set(msg.id, msg.blob);
      void this.drainAudioQueue();
      return;
    }

    if (msg.type === "speak-error") {
      if (msg.id < this.nextExpectedPlayId) {
        return;
      }
      this.callbacks.onLog(`KOKORO SYNTH ERROR // ${msg.error}`, true);
      this.pendingBlobs.set(msg.id, null);
      void this.drainAudioQueue();
    }
  }

  public isSupported(): boolean {
    return Boolean(
      window.SpeechRecognition ||
        window.webkitSpeechRecognition ||
        (typeof navigator.mediaDevices?.getUserMedia === "function" &&
          typeof MediaRecorder !== "undefined")
    );
  }

  public isArmed(): boolean {
    return this.armed;
  }

  public getState(): TalkbackState {
    return this.state;
  }

  public getKokoroStatus(): KokoroStatus {
    return this.kokoroStatus;
  }

  public setVoice(voice: KokoroVoiceId): void {
    this.voice = voice;
  }

  public setLanguage(lang: TalkbackLang): void {
    this.lang = lang;
    if (this.recognition) {
      this.recognition.lang = lang;
      if (this.activeListening) {
        try {
          this.recognition.stop();
        } catch {
          // Will restart via onend
        }
      }
    }
  }

  public startListening(): boolean {
    this.unlockAudio();
    this.latency.markMicCaptureStart();
    const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Ctor) {
      this.armed = true;
      void this.startCloudMediaRecorderStt();
      return true;
    }

    this.armed = true;
    if (this.state === "SPEAKING" || this.state === "THINKING") {
      this.pausedForSpeech = true;
      return true;
    }

    if (!this.recognition) {
      this.recognition = this.createRecognition(
        Ctor as unknown as new () => SpeechRecognitionInstance
      );
    }
    this.recognition.lang = this.lang;

    if (!this.activeListening) {
      try {
        this.recognition.start();
        this.activeListening = true;
        this.setState("LISTENING");
      } catch {
        // Ignore if already starting
      }
    }
    return true;
  }

  public stopListening(): void {
    this.armed = false;
    this.pausedForSpeech = false;
    this.activeListening = false;
    this.stopBargeInMonitor();
    this.stopCloudMediaRecorderStt();
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // Ignore stop errors
      }
    }
    if (this.state === "LISTENING") {
      this.setState("IDLE");
    }
  }

  public unlockAudio(): void {
    try {
      if (!this.audioCtx) {
        this.audioCtx = new AudioContext();
      }
      if (this.audioCtx.state === "suspended") {
        void this.audioCtx.resume();
      }
    } catch {
      // AudioContext unavailable
    }
  }

  private resetPlaybackState(): void {
    this.generationEpoch += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;

    this.streamFinished = true;
    this.pendingBlobs.clear();
    this.nextExpectedPlayId = this.nextSentenceId;
    this.playing = false;
    this.fallbackUtteranceCount = 0;
    this.activeUtterances.clear();

    if (this.currentBufferSource) {
      try {
        this.currentBufferSource.stop();
        this.currentBufferSource.disconnect();
      } catch {
        // Ignore already stopped
      }
      this.currentBufferSource = null;
    }
    if (this.currentAudio) {
      this.currentAudio.pause();
      this.currentAudio.src = "";
      this.currentAudio = null;
    }
    if (this.currentAudioUrl) {
      URL.revokeObjectURL(this.currentAudioUrl);
      this.currentAudioUrl = null;
    }
    if (
      "speechSynthesis" in window &&
      (window.speechSynthesis.speaking || window.speechSynthesis.pending)
    ) {
      window.speechSynthesis.cancel();
    }

    this.stopAmplitudeLoops();
    this.callbacks.onAmplitude(0, false);
  }

  public interrupt(resumeListening = true): void {
    this.resetPlaybackState();

    if (resumeListening && this.armed) {
      this.pausedForSpeech = false;
      this.setState("LISTENING");
      this.resumeRecognitionIfArmed();
    } else {
      this.stopListening();
      this.setState("IDLE");
    }
  }

  public async sendTurn(userText: string): Promise<void> {
    const trimmed = userText.trim();
    if (!trimmed) return;

    // Cancel any previous reply without disarming continuous listening
    this.resetPlaybackState();
    this.latency.markEndOfSpeech();
    const epoch = this.generationEpoch;

    // Echo prevention: pause SpeechRecognition while thinking/speaking
    this.pauseRecognitionForSpeech();
    this.setState("THINKING");

    this.history = trimConversationTurns(
      [...this.history, { role: "user", content: trimmed }],
      10
    );

    const abortController = new AbortController();
    this.activeAbort = abortController;
    this.streamFinished = false;
    this.nextExpectedPlayId = this.nextSentenceId;

    let sentenceBuffer = "";
    let fullAssistantText = "";
    let sentFirstClause = false;

    try {
      const turn = await this.intelligence.prepareTurn(trimmed, {
        spokenMode: true,
        source: "free_talkback",
      });

      if (epoch !== this.generationEpoch) return;

      if (turn.directReply) {
        this.latency.markFirstServerResponse();
        this.callbacks.onAssistantToken(turn.directReply);
        this.dispatchSentenceToTts(turn.directReply);
        this.history = trimConversationTurns(
          [...this.history, { role: "assistant", content: turn.directReply }],
          10
        );
        this.streamFinished = true;
        this.maybeFinishSpeakingTurn();
        return;
      }

      const reply = await streamBrainReply({
        messages: this.history,
        signal: abortController.signal,
        systemContext: turn.systemPrompt,
        onToken: (token) => {
          if (epoch !== this.generationEpoch) return;
          this.latency.markFirstServerResponse();
          fullAssistantText += token;
          sentenceBuffer += token;
          this.callbacks.onAssistantToken(fullAssistantText);

          // Flush first clause early (on comma/semicolon/colon >= 18 chars) or any completed sentence
          const boundaryRegex = !sentFirstClause
            ? /^([\s\S]{18,}?[,;:.!?]|[\s\S]*?[.!?])(\s+|$)/
            : /^([\s\S]*?[.!?])(\s+|$)/;
          let match = sentenceBuffer.match(boundaryRegex);
          while (match) {
            const completed = match[1].trim();
            sentenceBuffer = sentenceBuffer.slice(match[0].length);
            if (completed) {
              sentFirstClause = true;
              this.dispatchSentenceToTts(completed);
            }
            const nextRegex = /^([\s\S]*?[.!?])(\s+|$)/;
            match = sentenceBuffer.match(nextRegex);
          }
        },
      });

      if (epoch !== this.generationEpoch) return;

      const remainder = sentenceBuffer.trim();
      if (remainder) {
        this.dispatchSentenceToTts(remainder);
      }

      const finalReply = (fullAssistantText || reply).trim();
      if (finalReply) {
        this.history = trimConversationTurns(
          [...this.history, { role: "assistant", content: finalReply }],
          10
        );
      }

      this.streamFinished = true;
      this.maybeFinishSpeakingTurn();
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      const message = err instanceof Error ? err.message : "Brain stream error";
      if (message === "HF_TOKEN_MISSING") {
        this.callbacks.onLog(
          "BRAIN PROVIDER UNCONFIGURED // USING LOCAL GROUNDED RESPONSE.",
          true
        );
        this.callbacks.onTokenMissing?.();
      } else {
        this.callbacks.onLog(`BRAIN ERROR // ${message}`, true);
      }

      const fallbackReply = await this.intelligence.buildGroundedFallbackResponse(
        trimmed
      );
      if (epoch === this.generationEpoch && fallbackReply) {
        this.callbacks.onAssistantToken(fallbackReply);
        this.dispatchSentenceToTts(fallbackReply);
        this.history = trimConversationTurns(
          [...this.history, { role: "assistant", content: fallbackReply }],
          10
        );
        this.streamFinished = true;
        this.maybeFinishSpeakingTurn();
        return;
      }

      this.streamFinished = true;
      this.setState(this.armed ? "LISTENING" : "IDLE");
      this.resumeRecognitionIfArmed();
    }
  }

  private dispatchSentenceToTts(rawSentence: string): void {
    const cleaned = cleanTextForSpeech(rawSentence);
    if (!cleaned) return;

    this.setState("SPEAKING");

    if (this.ttsMode === "cloud") {
      const id = this.nextSentenceId++;
      const epoch = this.generationEpoch;
      const signal = this.activeAbort?.signal;
      void fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ text: cleaned }),
        signal,
      })
        .then(async (resp) => {
          if (epoch !== this.generationEpoch) return;
          if (!resp.ok) {
            const errJson = (await resp.json().catch(() => ({}))) as { error?: string };
            if (errJson.error?.includes("model_terms_required")) {
              this.callbacks.onLog(
                "GROQ ORPHEUS TTS: ACCEPT TERMS ONCE AT CONSOLE.GROQ.COM — USING BROWSER VOICE.",
                true
              );
            }
            // Fall back cleanly to browser speechSynthesis when cloud TTS is unconfigured/unavailable
            this.pendingBlobs.set(id, null);
            this.speakWithBrowserFallback(cleaned);
            void this.drainAudioQueue();
            return;
          }
          const blob = await resp.blob();
          if (epoch !== this.generationEpoch) return;
          this.latency.markFirstAudioChunk();
          this.pendingBlobs.set(id, blob);
          void this.drainAudioQueue();
        })
        .catch((err: unknown) => {
          if (err instanceof DOMException && err.name === "AbortError") return;
          if (epoch !== this.generationEpoch) return;
          this.pendingBlobs.set(id, null);
          this.speakWithBrowserFallback(cleaned);
          void this.drainAudioQueue();
        });
      return;
    }

    if (this.kokoroStatus === "ready" && this.worker) {
      const id = this.nextSentenceId++;
      if (isLatencyDebugEnabled()) {
        console.info(
          `[AEGIS TTS] Dispatching to Kokoro id=${id} voice=${this.voice} chars=${cleaned.length}`
        );
      }
      const msg: TtsWorkerRequest = {
        type: "speak",
        id,
        text: cleaned,
        voice: this.voice,
      };
      this.worker.postMessage(msg);
    } else {
      // Automatic fallback to window.speechSynthesis while Kokoro ~86MB downloads
      if (isLatencyDebugEnabled()) {
        console.info(
          `[AEGIS TTS] Kokoro status=${this.kokoroStatus}, using speechSynthesis chars=${cleaned.length}`
        );
      }
      this.speakWithBrowserFallback(cleaned);
    }
  }

  private async drainAudioQueue(): Promise<void> {
    if (this.playing) return;
    this.playing = true;

    try {
      while (this.pendingBlobs.has(this.nextExpectedPlayId)) {
        const blob = this.pendingBlobs.get(this.nextExpectedPlayId) ?? null;
        this.pendingBlobs.delete(this.nextExpectedPlayId);
        this.nextExpectedPlayId += 1;

        if (blob) {
          await this.playAudioBlob(blob);
        }
      }
    } finally {
      this.playing = false;
      this.maybeFinishSpeakingTurn();
    }
  }

  private async playAudioBlob(blob: Blob): Promise<void> {
    this.setState("SPEAKING");

    // Primary path: decode WAV Blob directly into unlocked Web Audio API
    try {
      if (!this.audioCtx) {
        this.audioCtx = new AudioContext();
      }
      if (this.audioCtx.state === "suspended") {
        await this.audioCtx.resume();
      }

      const arrayBuffer = await blob.arrayBuffer();
      const audioBuffer = await this.audioCtx.decodeAudioData(arrayBuffer);
      if (isLatencyDebugEnabled()) {
        console.info(
          `[AEGIS TTS] Playing Kokoro AudioBuffer duration=${audioBuffer.duration.toFixed(2)}s ctx=${this.audioCtx.state}`
        );
      }
      this.latency.markFirstAudiblePlayback();

      await new Promise<void>((resolve) => {
        if (!this.audioCtx) {
          resolve();
          return;
        }
        const source = this.audioCtx.createBufferSource();
        source.buffer = audioBuffer;
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 128;
        source.connect(this.analyser);
        this.analyser.connect(this.audioCtx.destination);
        this.currentBufferSource = source;

        const data = new Uint8Array(this.analyser.frequencyBinCount);
        const tick = () => {
          if (!this.analyser || this.currentBufferSource !== source) return;
          this.analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i += 1) {
            const v = (data[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.min(1, Math.sqrt(sum / data.length) * 3.2);
          this.callbacks.onAmplitude(rms, true);
          this.ampRafId = requestAnimationFrame(tick);
        };
        this.ampRafId = requestAnimationFrame(tick);

        source.onended = () => {
          if (this.currentBufferSource === source) {
            this.currentBufferSource = null;
          }
          this.stopAmplitudeLoops();
          this.callbacks.onAmplitude(0, false);
          resolve();
        };

        source.start(0);
      });
      return;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.callbacks.onLog(`WEBAUDIO PLAYBACK FALLBACK // ${message}`, true);
    }

    // Fallback path: plain HTMLAudioElement without createMediaElementSource
    await new Promise<void>((resolve) => {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      this.currentAudio = audio;
      this.currentAudioUrl = url;
      this.startFallbackAmplitudeLoop();

      const cleanup = () => {
        this.stopAmplitudeLoops();
        this.callbacks.onAmplitude(0, false);
        if (this.currentAudio === audio) {
          this.currentAudio = null;
        }
        if (this.currentAudioUrl === url) {
          URL.revokeObjectURL(url);
          this.currentAudioUrl = null;
        }
        resolve();
      };

      audio.addEventListener("ended", cleanup, { once: true });
      audio.addEventListener("error", cleanup, { once: true });
      audio.play().catch((playErr: unknown) => {
        const msg = playErr instanceof Error ? playErr.message : String(playErr);
        this.callbacks.onLog(`AUDIO PLAYBACK BLOCKED // ${msg}`, true);
        cleanup();
      });
    });
  }

  private speakWithBrowserFallback(text: string): void {
    if (!("speechSynthesis" in window)) {
      this.maybeFinishSpeakingTurn();
      return;
    }

    this.fallbackUtteranceCount += 1;
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = this.lang;
    utter.rate = 1.03;
    utter.pitch = 0.96;

    const voices = window.speechSynthesis.getVoices();
    if (voices.length > 0) {
      const langPrefix = this.lang.toLowerCase();
      const match =
        voices.find((v) => v.lang.toLowerCase() === langPrefix) ||
        voices.find((v) => v.lang.toLowerCase().startsWith("en"));
      if (match) {
        utter.voice = match;
      }
    }

    this.activeUtterances.add(utter);

    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      window.clearTimeout(safetyTimer);
      this.activeUtterances.delete(utter);
      this.fallbackUtteranceCount = Math.max(0, this.fallbackUtteranceCount - 1);
      if (this.fallbackUtteranceCount === 0) {
        this.stopAmplitudeLoops();
        this.callbacks.onAmplitude(0, false);
        this.maybeFinishSpeakingTurn();
      }
    };

    // Safety timer in case Chrome speechSynthesis stalls without firing onend
    const safetyTimer = window.setTimeout(
      done,
      Math.max(4500, text.length * 110)
    );

    utter.onstart = () => {
      this.setState("SPEAKING");
      this.startFallbackAmplitudeLoop();
    };
    utter.onend = done;
    utter.onerror = done;

    window.speechSynthesis.speak(utter);
    window.speechSynthesis.resume();
  }

  private maybeFinishSpeakingTurn(): void {
    const hasMoreKokoroAudio =
      this.playing ||
      this.nextExpectedPlayId < this.nextSentenceId ||
      this.pendingBlobs.size > 0;
    const hasMoreFallback = this.fallbackUtteranceCount > 0;

    if (this.streamFinished && !hasMoreKokoroAudio && !hasMoreFallback) {
      this.latency.markResponseComplete();
      this.callbacks.onAmplitude(0, false);
      if (this.armed) {
        this.pausedForSpeech = false;
        this.setState("LISTENING");
        this.resumeRecognitionIfArmed();
      } else {
        this.setState("IDLE");
      }
    }
  }

  private startFallbackAmplitudeLoop(): void {
    if (this.fallbackAmpTimer !== null) return;
    let phase = 0;
    this.fallbackAmpTimer = window.setInterval(() => {
      phase += 0.35;
      const amp = 0.24 + Math.abs(Math.sin(phase)) * 0.42;
      this.callbacks.onAmplitude(amp, true);
    }, 55);
  }

  private stopAmplitudeLoops(): void {
    if (this.ampRafId !== null) {
      cancelAnimationFrame(this.ampRafId);
      this.ampRafId = null;
    }
    if (this.fallbackAmpTimer !== null) {
      clearInterval(this.fallbackAmpTimer);
      this.fallbackAmpTimer = null;
    }
  }

  private pauseRecognitionForSpeech(): void {
    if (this.activeListening && this.recognition) {
      this.pausedForSpeech = true;
      this.activeListening = false;
      try {
        this.recognition.stop();
      } catch {
        // Ignore stop error
      }
    }
  }

  private resumeRecognitionIfArmed(): void {
    if (!this.armed || this.activeListening) return;
    const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Ctor) return;
    if (!this.recognition) {
      this.recognition = this.createRecognition(
        Ctor as unknown as new () => SpeechRecognitionInstance
      );
    }
    this.recognition.lang = this.lang;
    try {
      this.recognition.start();
      this.activeListening = true;
    } catch {
      // Ignore if already running
    }
  }

  private createRecognition(
    Ctor: new () => SpeechRecognitionInstance
  ): SpeechRecognitionInstance {
    const recognition = new Ctor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = this.lang;

    recognition.onresult = (event: SpeechRecognitionEvt) => {
      if (this.state === "SPEAKING" || this.state === "THINKING") {
        return;
      }

      let interim = "";
      let finalTranscript = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const piece = result[0]?.transcript ?? "";
        if (result.isFinal) {
          finalTranscript += piece;
        } else {
          interim += piece;
        }
      }

      if (interim.trim()) {
        this.callbacks.onInterimTranscript(interim.trim());
      }
      if (finalTranscript.trim()) {
        const cleanFinal = finalTranscript.trim();
        this.callbacks.onFinalTranscript(cleanFinal);
        void this.sendTurn(cleanFinal);
      }
    };

    recognition.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        this.armed = false;
        this.activeListening = false;
        this.setState("IDLE");
        this.callbacks.onLog("MICROPHONE PERMISSION DENIED FOR VOICE TALKBACK.", true);
      }
    };

    recognition.onend = () => {
      this.activeListening = false;
      if (this.armed && !this.pausedForSpeech && this.state === "LISTENING") {
        window.setTimeout(() => {
          this.resumeRecognitionIfArmed();
        }, 180);
      }
    };

    return recognition;
  }

  private async startBargeInMonitor(): Promise<void> {
    if (this.bargeInStream || !navigator.mediaDevices?.getUserMedia) return;
    try {
      this.bargeInStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (!this.audioCtx) {
        this.audioCtx = new AudioContext();
      }
      if (this.audioCtx.state === "suspended") {
        await this.audioCtx.resume();
      }
      const source = this.audioCtx.createMediaStreamSource(this.bargeInStream);
      this.bargeInAnalyser = this.audioCtx.createAnalyser();
      this.bargeInAnalyser.fftSize = 256;
      source.connect(this.bargeInAnalyser);

      const data = new Uint8Array(this.bargeInAnalyser.frequencyBinCount);
      const tick = () => {
        if (!this.bargeInAnalyser || !this.armed) {
          this.bargeInRafId = null;
          return;
        }
        if (this.state === "SPEAKING" && performance.now() > this.bargeInCooldownUntil) {
          this.bargeInAnalyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i += 1) {
            const v = (data[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / data.length);
          if (rms > 0.09) {
            this.bargeInConsecutiveHits += 1;
            if (this.bargeInConsecutiveHits >= 4) {
              this.bargeInConsecutiveHits = 0;
              this.bargeInCooldownUntil = performance.now() + 700;
              this.interrupt(true);
            }
          } else {
            this.bargeInConsecutiveHits = 0;
          }
        } else {
          this.bargeInConsecutiveHits = 0;
        }
        this.bargeInRafId = requestAnimationFrame(tick);
      };
      this.bargeInRafId = requestAnimationFrame(tick);
    } catch {
      // Barge-in monitor is optional; explicit interrupt remains available
    }
  }

  private async startCloudMediaRecorderStt(): Promise<void> {
    if (this.cloudMediaRecorder || !navigator.mediaDevices?.getUserMedia) return;
    try {
      this.cloudMicStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const chunks: Blob[] = [];
      const recorder = new MediaRecorder(this.cloudMicStream);
      this.cloudMediaRecorder = recorder;
      this.setState("LISTENING");
      this.callbacks.onLog("CLOUD STT ACTIVE (GROQ WHISPER) // SPEAK THEN STOP TALKBACK TO SEND.");

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = async () => {
        const mime = recorder.mimeType || "audio/webm";
        const blob = new Blob(chunks, { type: mime });
        if (blob.size < 512) return;
        const ext = mime.includes("mp4") || mime.includes("m4a")
          ? "mp4"
          : mime.includes("ogg")
            ? "ogg"
            : "webm";
        try {
          const resp = await fetch("/api/stt", {
            method: "POST",
            headers: {
              "Content-Type": mime,
              "X-Audio-Filename": `speech.${ext}`,
            },
            credentials: "include",
            body: blob,
          });
          if (!resp.ok) return;
          const data = (await resp.json()) as { text?: string };
          if (data.text?.trim()) {
            this.callbacks.onFinalTranscript(data.text.trim());
            void this.sendTurn(data.text.trim());
          }
        } catch {
          // Non-fatal STT error
        }
      };
      recorder.start();
    } catch {
      this.armed = false;
      this.setState("IDLE");
      this.callbacks.onLog("MICROPHONE PERMISSION DENIED FOR CLOUD STT.", true);
    }
  }

  private stopCloudMediaRecorderStt(): void {
    if (this.cloudMediaRecorder && this.cloudMediaRecorder.state !== "inactive") {
      try {
        this.cloudMediaRecorder.stop();
      } catch {
        // Ignore stop errors
      }
    }
    this.cloudMediaRecorder = null;
    if (this.cloudMicStream) {
      for (const track of this.cloudMicStream.getTracks()) {
        track.stop();
      }
      this.cloudMicStream = null;
    }
  }

  private stopBargeInMonitor(): void {
    if (this.bargeInRafId !== null) {
      cancelAnimationFrame(this.bargeInRafId);
      this.bargeInRafId = null;
    }
    this.bargeInAnalyser = null;
    this.bargeInConsecutiveHits = 0;
    if (this.bargeInStream) {
      for (const track of this.bargeInStream.getTracks()) {
        track.stop();
      }
      this.bargeInStream = null;
    }
  }

  private setState(next: TalkbackState): void {
    if (this.state !== next) {
      this.state = next;
      if (next === "SPEAKING" && this.armed) {
        void this.startBargeInMonitor();
      } else if (next !== "SPEAKING") {
        this.stopBargeInMonitor();
      }
      this.callbacks.onStateChange(next);
    }
  }
}
