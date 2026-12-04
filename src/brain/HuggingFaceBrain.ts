import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface BrainMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export const DEFAULT_HF_MODEL = "meta-llama/Llama-3.1-8B-Instruct";

export const AEGIS_SPOKEN_SYSTEM_PROMPT = [
  "You are A.E.G.I.S., an autonomous executive AI assistant speaking aloud in real time.",
  "Speak like a sharp, warm human using natural contractions like I'm, you're, we'll, and that's.",
  "Keep replies concise, between 1 and 3 spoken sentences, unless the user explicitly asks for detail.",
  "Never output markdown, bullet points, numbered lists, asterisks, hashtags, backticks, emojis, or URLs.",
  "Write only clean plain text that sounds natural when read aloud.",
].join(" ");

export function getStoredHfToken(): string {
  return "";
}

export function saveStoredHfToken(_token: string): void {
  // Intentionally a no-op: API credentials must remain in backend .env / Rust process.
}

export function trimConversationTurns(
  messages: BrainMessage[],
  maxTurns = 10
): BrainMessage[] {
  const nonSystem = messages.filter((m) => m.role !== "system");
  return nonSystem.slice(-(maxTurns * 2));
}

export interface StreamBrainOptions {
  messages: BrainMessage[];
  signal?: AbortSignal;
  model?: string;
  systemContext?: string;
  onToken: (token: string) => void;
}

let nextTauriRequestId = 1;

interface TauriBrainTokenPayload {
  requestId: number;
  token: string;
  done: boolean;
}

export async function streamBrainReply(
  options: StreamBrainOptions
): Promise<string> {
  const {
    messages,
    signal,
    model = DEFAULT_HF_MODEL,
    systemContext,
    onToken,
  } = options;
  const recentMessages = trimConversationTurns(messages, 10);

  // 1. Tauri Desktop path: stream via Rust backend so API keys never enter WebView
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    const requestId = nextTauriRequestId++;
    let fullText = "";
    const unlisten = await listen<TauriBrainTokenPayload>(
      "aegis-brain-token",
      (event) => {
        if (event.payload.requestId !== requestId) return;
        if (event.payload.token) {
          fullText += event.payload.token;
          onToken(event.payload.token);
        }
      }
    );

    const onAbort = () => {
      void invoke("cancel_brain_stream").catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const reply = await invoke<string>("stream_brain_reply", {
        messages: recentMessages,
        requestId,
        systemContext,
      });
      return fullText || reply;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      unlisten();
    }
  }

  // 2. Browser dev/server path: stream via /api/brain so keys remain server-side in .env
  const response = await fetch("/api/brain", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ messages: recentMessages, model, systemContext }),
    signal,
  });

  if (response.status === 401) {
    throw new Error("HF_TOKEN_MISSING");
  }

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => "");
    throw new Error(errText || `Brain route failed (${response.status})`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      const chunk = decoder.decode(value, { stream: true });
      if (chunk) {
        fullText += chunk;
        onToken(chunk);
      }
    }
  }

  const trailing = decoder.decode();
  if (trailing) {
    fullText += trailing;
    onToken(trailing);
  }

  return fullText;
}
