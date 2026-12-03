interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionResultListLike {
  length: number;
  [index: number]: SpeechRecognitionResultLike;
}

interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultListLike;
}

interface SpeechRecognitionLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: Event & { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  }
}

export interface BrowserVoiceCallbacks {
  onInterimTranscript: (text: string) => void;
  onFinalTranscript: (text: string) => void;
  onAmplitude: (amplitude: number, speaking: boolean) => void;
  onStatusLog: (message: string, amber?: boolean) => void;
  onStateChange?: (state: "IDLE" | "LISTENING" | "SPEAKING") => void;
}

export function cleanTextForSpeech(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[*#`]/g, "")
    .replace(/\/\//g, ",")
    .replace(/>>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export class BrowserVoiceFallback {
  private recognition: SpeechRecognitionLike | null = null;
  private callbacks: BrowserVoiceCallbacks;
  private armed = false;
  private activeListening = false;
  private speaking = false;
  private pausedForSpeech = false;
  private amplitudeTimer: number | null = null;

  constructor(callbacks: BrowserVoiceCallbacks) {
    this.callbacks = callbacks;
  }

  public isSupported(): boolean {
    return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  public isListening(): boolean {
    return this.activeListening;
  }

  public isSpeaking(): boolean {
    return this.speaking;
  }

  public startListening(): boolean {
    const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Ctor) {
      this.callbacks.onStatusLog(
        "BROWSER STT UNAVAILABLE // USE CHROME/EDGE OR TYPE DIRECTIVES BELOW.",
        true
      );
      return false;
    }

    this.armed = true;
    if (this.speaking) {
      this.pausedForSpeech = true;
      return true;
    }

    if (!this.recognition) {
      this.recognition = this.createRecognition(Ctor);
    }

    if (!this.activeListening) {
      try {
        this.recognition.start();
        this.activeListening = true;
        this.callbacks.onStateChange?.("LISTENING");
      } catch {
        // Recognition may already be starting
      }
    }
    return true;
  }

  public stopListening(): void {
    this.armed = false;
    this.pausedForSpeech = false;
    this.activeListening = false;
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // Ignore stop errors when inactive
      }
    }
    if (!this.speaking) {
      this.callbacks.onStateChange?.("IDLE");
    }
  }

  public interruptSpeech(): void {
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    this.stopAmplitudeLoop();
    this.speaking = false;
    this.callbacks.onAmplitude(0, false);
    this.callbacks.onStateChange?.("IDLE");
  }

  public speakBrowserFallback(rawText: string, enabled = true): void {
    if (!enabled || !("speechSynthesis" in window)) {
      return;
    }

    const cleaned = cleanTextForSpeech(rawText);
    if (!cleaned) {
      return;
    }

    window.speechSynthesis.cancel();
    this.stopAmplitudeLoop();

    // Half-duplex echo guard: pause SpeechRecognition while speaking
    if (this.activeListening && this.recognition) {
      this.pausedForSpeech = true;
      this.activeListening = false;
      try {
        this.recognition.stop();
      } catch {
        // Ignore
      }
    }

    const utter = new SpeechSynthesisUtterance(cleaned);
    const preferredVoice = this.pickPreferredVoice();
    if (preferredVoice) {
      utter.voice = preferredVoice;
    }
    utter.rate = 1.03;
    utter.pitch = 0.92;

    const finishSpeech = () => {
      this.stopAmplitudeLoop();
      this.speaking = false;
      this.callbacks.onAmplitude(0, false);
      this.callbacks.onStateChange?.("IDLE");

      if (this.pausedForSpeech && this.armed) {
        this.pausedForSpeech = false;
        window.setTimeout(() => {
          if (this.armed && !this.speaking) {
            this.startListening();
          }
        }, 220);
      }
    };

    utter.onstart = () => {
      this.speaking = true;
      this.callbacks.onStateChange?.("SPEAKING");
      this.startAmplitudeLoop();
    };
    utter.onend = finishSpeech;
    utter.onerror = finishSpeech;

    this.speaking = true;
    this.callbacks.onStateChange?.("SPEAKING");
    this.startAmplitudeLoop();
    window.speechSynthesis.speak(utter);
  }

  private createRecognition(Ctor: SpeechRecognitionCtor): SpeechRecognitionLike {
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";

    rec.onresult = (event: SpeechRecognitionEventLike) => {
      let interim = "";
      let finalChunk = "";

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const text = res[0]?.transcript ?? "";
        if (res.isFinal) {
          finalChunk += text + " ";
        } else {
          interim += text;
        }
      }

      if (interim.trim()) {
        this.callbacks.onInterimTranscript(interim.trim());
      }
      if (finalChunk.trim()) {
        this.callbacks.onFinalTranscript(finalChunk.trim());
      }
    };

    rec.onerror = (ev) => {
      const err = ev.error ?? "unknown";
      if (err === "not-allowed" || err === "service-not-allowed") {
        this.armed = false;
        this.activeListening = false;
        this.callbacks.onStatusLog(
          "BROWSER MIC PERMISSION DENIED // TYPE DIRECTIVES IN CONSOLE.",
          true
        );
      }
    };

    rec.onend = () => {
      this.activeListening = false;
      if (this.armed && !this.speaking && !this.pausedForSpeech) {
        window.setTimeout(() => {
          if (this.armed && !this.speaking) {
            this.startListening();
          }
        }, 250);
      } else if (!this.speaking) {
        this.callbacks.onStateChange?.("IDLE");
      }
    };

    return rec;
  }

  private pickPreferredVoice(): SpeechSynthesisVoice | null {
    const voices = window.speechSynthesis.getVoices();
    if (!voices.length) return null;

    const preferredNames = [
      "Microsoft Ryan",
      "Microsoft Libby",
      "Google UK English Male",
      "Google US English",
    ];
    for (const name of preferredNames) {
      const match = voices.find((v) => v.name.includes(name));
      if (match) return match;
    }

    return (
      voices.find((v) => v.lang.startsWith("en-GB")) ??
      voices.find((v) => v.lang.startsWith("en-US")) ??
      voices[0]
    );
  }

  private startAmplitudeLoop(): void {
    this.stopAmplitudeLoop();
    const startedAt = performance.now();
    this.amplitudeTimer = window.setInterval(() => {
      if (!this.speaking) {
        this.stopAmplitudeLoop();
        return;
      }
      const t = (performance.now() - startedAt) * 0.001;
      const env = Math.min(
        0.95,
        Math.max(0.14, 0.45 + 0.34 * Math.abs(Math.sin(t * 11.5)) + 0.14 * Math.cos(t * 21.0))
      );
      this.callbacks.onAmplitude(env, true);
    }, 33); // 30Hz
  }

  private stopAmplitudeLoop(): void {
    if (this.amplitudeTimer !== null) {
      window.clearInterval(this.amplitudeTimer);
      this.amplitudeTimer = null;
    }
  }
}
