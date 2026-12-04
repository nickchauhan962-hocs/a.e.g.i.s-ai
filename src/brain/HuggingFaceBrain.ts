import { InferenceClient } from "@huggingface/inference";

export interface BrainMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export const DEFAULT_HF_MODEL =
  import.meta.env.VITE_HF_CHAT_MODEL || "meta-llama/Llama-3.1-8B-Instruct";

export const HF_TOKEN_STORAGE_KEY = "aegis_hf_token";

export const AEGIS_SPOKEN_SYSTEM_PROMPT = [
  "You are A.E.G.I.S., an autonomous executive AI assistant speaking aloud in real time.",
  "Speak like a sharp, warm human using natural contractions like I'm, you're, we'll, and that's.",
  "Keep replies concise, between 1 and 3 spoken sentences, unless the user explicitly asks for detail.",
  "Never output markdown, bullet points, numbered lists, asterisks, hashtags, backticks, emojis, or URLs.",
  "Write only clean plain text that sounds natural when read aloud.",
].join(" ");

export function getStoredHfToken(): string {
  const envToken = (import.meta.env.VITE_HF_TOKEN || "").trim();
  if (envToken) return envToken;
  if (typeof window !== "undefined" && window.localStorage) {
    return (window.localStorage.getItem(HF_TOKEN_STORAGE_KEY) || "").trim();
  }
  return "";
}

export function saveStoredHfToken(token: string): void {
  if (typeof window !== "undefined" && window.localStorage) {
    const trimmed = token.trim();
    if (trimmed) {
      window.localStorage.setItem(HF_TOKEN_STORAGE_KEY, trimmed);
    } else {
      window.localStorage.removeItem(HF_TOKEN_STORAGE_KEY);
    }
  }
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
  onToken: (token: string) => void;
}

export async function streamBrainReply(
  options: StreamBrainOptions
): Promise<string> {
  const { messages, signal, model = DEFAULT_HF_MODEL, onToken } = options;
  const recentMessages = trimConversationTurns(messages, 10);

  // 1. Try Vite dev middleware (/api/brain) first so HF_TOKEN stays server-side in .env.local
  try {
    const response = await fetch("/api/brain", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: recentMessages, model }),
      signal,
    });

    if (response.ok && response.body) {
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

    // If /api/brain exists and explicitly rejected for missing token, fall through to client token if any.
    if (response.status !== 404 && response.status !== 405 && response.status !== 401) {
      const errText = await response.text().catch(() => "");
      throw new Error(errText || `Brain route failed (${response.status})`);
    }
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw err;
    }
    // Fall through to direct browser InferenceClient for static/Tauri builds.
  }

  // 2. Direct browser / Tauri fallback using VITE_HF_TOKEN or localStorage
  const clientToken = getStoredHfToken();
  if (!clientToken) {
    throw new Error("HF_TOKEN_MISSING");
  }

  const client = new InferenceClient(clientToken);
  const stream = client.chatCompletionStream(
    {
      model,
      messages: [
        { role: "system", content: AEGIS_SPOKEN_SYSTEM_PROMPT },
        ...recentMessages,
      ],
      max_tokens: 220,
      temperature: 0.7,
    },
    { signal }
  );

  let fullText = "";
  for await (const chunk of stream) {
    if (signal?.aborted) {
      break;
    }
    const delta = chunk.choices?.[0]?.delta?.content ?? "";
    if (delta) {
      fullText += delta;
      onToken(delta);
    }
  }

  return fullText;
}
