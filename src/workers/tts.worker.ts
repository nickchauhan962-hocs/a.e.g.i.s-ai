import { KokoroTTS, type GenerateOptions } from "kokoro-js";

export type KokoroVoiceId = NonNullable<GenerateOptions["voice"]>;

export type TtsWorkerRequest =
  | { type: "init" }
  | {
      type: "speak";
      id: number;
      text: string;
      voice?: KokoroVoiceId;
      speed?: number;
    };

export type TtsWorkerResponse =
  | {
      type: "status";
      status: "loading" | "ready" | "error";
      progress?: number;
      error?: string;
    }
  | {
      type: "audio";
      id: number;
      blob: Blob;
    }
  | {
      type: "speak-error";
      id: number;
      error: string;
    };

const MODEL_ID = "onnx-community/Kokoro-82M-ONNX";

let ttsInstance: KokoroTTS | null = null;
let loadPromise: Promise<KokoroTTS> | null = null;

function postMsg(msg: TtsWorkerResponse): void {
  self.postMessage(msg);
}

async function detectPreferredDevice(): Promise<"webgpu" | "wasm"> {
  try {
    const nav = self.navigator as Navigator & {
      gpu?: { requestAdapter: () => Promise<unknown | null> };
    };
    if (nav?.gpu) {
      const adapter = await nav.gpu.requestAdapter();
      if (adapter) return "webgpu";
    }
  } catch {
    // WebGPU unavailable, use WASM
  }
  return "wasm";
}

async function ensureModelLoaded(): Promise<KokoroTTS> {
  if (ttsInstance) {
    return ttsInstance;
  }
  if (loadPromise) {
    return loadPromise;
  }

  postMsg({ type: "status", status: "loading", progress: 0 });

  const loadWithDevice = async (device: "webgpu" | "wasm") =>
    KokoroTTS.from_pretrained(MODEL_ID, {
      dtype: device === "webgpu" ? "fp32" : "q8",
      device,
      progress_callback: (info) => {
        if (
          info &&
          typeof info === "object" &&
          "progress" in info &&
          typeof info.progress === "number"
        ) {
          postMsg({
            type: "status",
            status: "loading",
            progress: Math.round(info.progress),
          });
        }
      },
    });

  loadPromise = (async () => {
    const preferred = await detectPreferredDevice();
    try {
      return await loadWithDevice(preferred);
    } catch (err) {
      if (preferred === "webgpu") {
        return await loadWithDevice("wasm");
      }
      throw err;
    }
  })()
    .then((tts) => {
      ttsInstance = tts;
      postMsg({ type: "status", status: "ready" });
      return tts;
    })
    .catch((err: unknown) => {
      loadPromise = null;
      const message =
        err instanceof Error ? err.message : "Failed to load Kokoro TTS model";
      postMsg({ type: "status", status: "error", error: message });
      throw err;
    });

  return loadPromise;
}

self.addEventListener("message", async (event: MessageEvent<TtsWorkerRequest>) => {
  const data = event.data;
  if (!data) return;

  if (data.type === "init") {
    void ensureModelLoaded().catch(() => {});
    return;
  }

  if (data.type === "speak") {
    try {
      const tts = await ensureModelLoaded();
      const voice: KokoroVoiceId = data.voice ?? "af_heart";
      const audio = await tts.generate(data.text, {
        voice,
        speed: data.speed ?? 1.0,
      });
      const blob = audio.toBlob();
      postMsg({ type: "audio", id: data.id, blob });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Kokoro TTS generation failed";
      postMsg({ type: "speak-error", id: data.id, error: message });
    }
  }
});

// Preload Kokoro 82M (q8) in the background as soon as the worker boots.
void ensureModelLoaded().catch(() => {});
