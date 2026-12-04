import { defineConfig, loadEnv, type Plugin } from "vite";
import { InferenceClient } from "@huggingface/inference";

const SPOKEN_SYSTEM_PROMPT = [
  "You are A.E.G.I.S., an autonomous executive AI assistant speaking aloud in real time.",
  "Speak like a sharp, warm human using natural contractions like I'm, you're, we'll, and that's.",
  "Keep replies concise, between 1 and 3 spoken sentences, unless the user explicitly asks for detail.",
  "Never output markdown, bullet points, numbered lists, asterisks, hashtags, backticks, emojis, or URLs.",
  "Write only clean plain text that sounds natural when read aloud.",
].join(" ");

async function streamOpenAiCompatible(
  url: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: "user" | "assistant" | "system"; content: string }>,
  extraHeaders: Record<string, string>,
  signal: AbortSignal,
  onToken: (token: string) => void
): Promise<void> {
  const upstream = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      max_tokens: 180,
      temperature: 0.7,
      ...(model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
    }),
    signal,
  });

  if (!upstream.ok || !upstream.body) {
    const errText = await upstream.text().catch(() => "");
    throw new Error(errText || `Upstream error (${upstream.status})`);
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload) as {
          choices?: Array<{ delta?: { content?: string } }>;
        };
        const token = parsed.choices?.[0]?.delta?.content ?? "";
        if (token) {
          onToken(token);
        }
      } catch {
        // Ignore partial SSE JSON lines
      }
    }
  }
}

function aegisBrainApiPlugin(env: Record<string, string>): Plugin {
  return {
    name: "aegis-hf-brain-api",
    configureServer(server) {
      server.middlewares.use("/api/brain", async (req, res, next) => {
        if (req.method !== "POST") {
          next();
          return;
        }

        const openRouterKey = (
          env.OPENROUTER_API_KEY ||
          process.env.OPENROUTER_API_KEY ||
          ""
        ).trim();
        const groqKey = (
          env.GROQ_API_KEY ||
          process.env.GROQ_API_KEY ||
          ""
        ).trim();
        const hfToken = (env.HF_TOKEN || process.env.HF_TOKEN || "").trim();

        if (!openRouterKey && !groqKey && !hfToken) {
          res.statusCode = 401;
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end(
            "Set OPENROUTER_API_KEY (free :free models), GROQ_API_KEY, or HF_TOKEN in .env"
          );
          return;
        }

        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", async () => {
          const abortController = new AbortController();
          res.on("close", () => {
            if (!res.writableFinished) {
              abortController.abort();
            }
          });

          try {
            const rawBody = Buffer.concat(chunks).toString("utf-8");
            const parsed = JSON.parse(rawBody || "{}") as {
              messages?: Array<{ role: "user" | "assistant" | "system"; content: string }>;
              model?: string;
            };

            const recent = (parsed.messages || [])
              .filter((m) => m.role !== "system" && typeof m.content === "string")
              .slice(-20);

            const fullMessages: Array<{
              role: "user" | "assistant" | "system";
              content: string;
            }> = [
              { role: "system", content: SPOKEN_SYSTEM_PROMPT },
              ...recent,
            ];

            res.statusCode = 200;
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache, no-transform");
            res.setHeader("Connection", "keep-alive");

            if (openRouterKey) {
              const model =
                env.OPENROUTER_FREE_MODEL ||
                process.env.OPENROUTER_FREE_MODEL ||
                "openrouter/free";
              await streamOpenAiCompatible(
                "https://openrouter.ai/api/v1/chat/completions",
                openRouterKey,
                model,
                fullMessages,
                {
                  "HTTP-Referer": "http://localhost:1420",
                  "X-Title": "A.E.G.I.S. HUD",
                },
                abortController.signal,
                (token) => res.write(token)
              );
              res.end();
              return;
            }

            if (groqKey) {
              const model =
                env.GROQ_CHAT_MODEL ||
                process.env.GROQ_CHAT_MODEL ||
                "openai/gpt-oss-20b";
              await streamOpenAiCompatible(
                "https://api.groq.com/openai/v1/chat/completions",
                groqKey,
                model,
                fullMessages,
                {},
                abortController.signal,
                (token) => res.write(token)
              );
              res.end();
              return;
            }

            const hfModel =
              parsed.model ||
              env.HF_CHAT_MODEL ||
              process.env.HF_CHAT_MODEL ||
              "meta-llama/Llama-3.1-8B-Instruct";

            const client = new InferenceClient(hfToken);
            const stream = client.chatCompletionStream(
              {
                model: hfModel,
                messages: fullMessages,
                max_tokens: 220,
                temperature: 0.7,
              },
              { signal: abortController.signal }
            );

            for await (const chunk of stream) {
              if (abortController.signal.aborted) break;
              const token = chunk.choices?.[0]?.delta?.content ?? "";
              if (token) {
                res.write(token);
              }
            }
            res.end();
          } catch (err: unknown) {
            if (!abortController.signal.aborted && !res.writableEnded) {
              if (!res.headersSent) {
                res.statusCode = 500;
                res.setHeader("Content-Type", "text/plain; charset=utf-8");
              }
              res.end(
                err instanceof Error ? err.message : "Brain inference error"
              );
            } else if (!res.writableEnded) {
              res.end();
            }
          }
        });
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    plugins: [aegisBrainApiPlugin(env)],
    optimizeDeps: {
      exclude: ["kokoro-js", "@huggingface/transformers", "onnxruntime-web"],
    },
    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      watch: {
        ignored: ["**/src-tauri/**"],
      },
    },
    worker: {
      format: "es",
    },
    build: {
      target: ["es2022", "chrome105", "safari14"],
      sourcemap: !!process.env.TAURI_ENV_DEBUG,
    },
  };
});
