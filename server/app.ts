import { InferenceClient } from "@huggingface/inference";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  authenticateRequest,
  buildLogoutCookieHeader,
  buildSessionCookieHeader,
  loadAuthConfig,
  signSessionToken,
  verifyPasscode,
  type AuthConfig,
  type AuthenticatedUser,
} from "./auth.ts";
import {
  createCloudRepository,
  type CloudAuditEntry,
  type CloudMemoryRecord,
  type CloudRepository,
} from "./storage.ts";

const SPOKEN_SYSTEM_PROMPT = [
  "You are A.E.G.I.S., an autonomous executive AI assistant speaking aloud in real time.",
  "Speak like a sharp, warm human using natural contractions like I'm, you're, we'll, and that's.",
  "Keep replies concise, between 1 and 3 spoken sentences, unless the user explicitly asks for detail.",
  "Never output markdown, bullet points, numbered lists, asterisks, hashtags, backticks, emojis, or URLs.",
  "Write only clean plain text that sounds natural when read aloud.",
].join(" ");

const GEMINI_TOKEN_WINDOW_MS = 60_000;
const GEMINI_TOKEN_MAX_REQUESTS = 10;
const API_RATE_WINDOW_MS = 60_000;
const API_RATE_MAX_REQUESTS = 60;

export interface AegisServerOptions {
  env?: Record<string, string | undefined>;
  repo?: CloudRepository;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

async function readBodyBuffer(
  req: IncomingMessage,
  maxBytes = 10 * 1024 * 1024
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("PAYLOAD_TOO_LARGE");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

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
      max_tokens: 350,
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

export function createAegisApiHandler(options: AegisServerOptions = {}) {
  const env = options.env ?? process.env;
  const authConfig: AuthConfig = loadAuthConfig(env);
  const repo: CloudRepository = options.repo ?? createCloudRepository(env);
  const requireAuth =
    env.AEGIS_REQUIRE_AUTH === "true" ||
    authConfig.isProduction ||
    Boolean(authConfig.ownerPasscode) ||
    Boolean(authConfig.supabaseUrl);

  const geminiRateMap = new Map<string, number[]>();
  const apiRateMap = new Map<string, number[]>();
  const loginRateMap = new Map<string, number[]>();

  function isRateLimited(
    map: Map<string, number[]>,
    key: string,
    windowMs: number,
    maxRequests: number
  ): boolean {
    const now = Date.now();
    const recent = (map.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxRequests) {
      map.set(key, recent);
      return true;
    }
    recent.push(now);
    map.set(key, recent);
    return false;
  }

  function isAllowedOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    const allowedList = (env.AEGIS_ALLOWED_ORIGIN || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (allowedList.includes(origin)) return true;
    if (!authConfig.isProduction) {
      return (
        origin.startsWith("http://localhost:") ||
        origin.startsWith("http://127.0.0.1:")
      );
    }
    return false;
  }

  async function resolveUser(
    req: IncomingMessage
  ): Promise<AuthenticatedUser | null> {
    const authed = await authenticateRequest(req, authConfig);
    if (authed) return authed;
    if (!requireAuth) {
      return {
        id: "local-dev-owner",
        email: authConfig.ownerEmail,
        name: authConfig.ownerName,
        provider: "session",
      };
    }
    return null;
  }

  return async function handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<boolean> {
    const urlStr = req.url || "/";
    const parsedUrl = new URL(urlStr, "http://localhost");
    const pathname = parsedUrl.pathname;

    if (!pathname.startsWith("/api/")) {
      return false;
    }

    if (!isAllowedOrigin(req)) {
      sendJson(res, 403, { error: "Forbidden origin" });
      return true;
    }

    const secFetchSite = req.headers["sec-fetch-site"];
    if (
      secFetchSite === "cross-site" &&
      (req.method === "POST" || req.method === "PUT" || req.method === "DELETE")
    ) {
      sendJson(res, 403, { error: "Cross-site state mutation rejected" });
      return true;
    }

    const originHeader = req.headers.origin;
    if (originHeader) {
      res.setHeader("Access-Control-Allow-Origin", originHeader);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Audio-Filename"
      );
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, DELETE, OPTIONS"
      );
    }

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return true;
    }

    const clientIp = req.socket?.remoteAddress || "local";

    // Public health/capabilities probe (never exposes keys)
    if (pathname === "/api/health" && req.method === "GET") {
      const dbReady =
        !authConfig.isProduction ||
        repo.mode === "supabase" ||
        env.AEGIS_ALLOW_JSON_STORE_IN_PROD === "true";
      sendJson(res, dbReady ? 200 : 503, {
        ok: dbReady,
        storageMode: repo.mode,
        authRequired: requireAuth,
        authProvider: authConfig.supabaseUrl ? "supabase" : "session",
        capabilities: {
          geminiLive: Boolean((env.GEMINI_API_KEY || "").trim()),
          llmBrain: Boolean(
            (env.OPENROUTER_API_KEY || "").trim() ||
              (env.GROQ_API_KEY || "").trim() ||
              (env.HF_TOKEN || "").trim()
          ),
          cloudStt: Boolean((env.GROQ_API_KEY || "").trim()),
          cloudTts: Boolean((env.GROQ_API_KEY || "").trim()),
          webResearch: Boolean(
            (env.TAVILY_API_KEY || "").trim() ||
              (env.BRAVE_SEARCH_API_KEY || "").trim()
          ),
        },
      });
      return true;
    }

    // Auth: current session
    if (pathname === "/api/auth/me" && req.method === "GET") {
      const user = await resolveUser(req);
      sendJson(res, 200, {
        authenticated: Boolean(user),
        authRequired: requireAuth,
        user: user
          ? { id: user.id, email: user.email, name: user.name }
          : null,
      });
      return true;
    }

    // Auth: sign in (Passcode or Supabase email/password) -> HttpOnly cookie
    if (pathname === "/api/auth/login" && req.method === "POST") {
      if (isRateLimited(loginRateMap, clientIp, 60_000, 10)) {
        sendJson(
          res,
          429,
          { error: "Too many login attempts. Try again in 60 seconds." },
          { "Retry-After": "60" }
        );
        return true;
      }
      try {
        const raw = (await readBodyBuffer(req, 32 * 1024)).toString("utf-8");
        const body = JSON.parse(raw || "{}") as {
          email?: string;
          password?: string;
          passcode?: string;
          supabaseAccessToken?: string;
        };

        const isSecure =
          req.headers["x-forwarded-proto"] === "https" ||
          authConfig.isProduction;

        // Supabase access token exchange
        if (
          body.supabaseAccessToken &&
          authConfig.supabaseUrl &&
          authConfig.supabaseAnonKey
        ) {
          const resp = await fetch(`${authConfig.supabaseUrl}/auth/v1/user`, {
            headers: {
              Authorization: `Bearer ${body.supabaseAccessToken}`,
              apikey: authConfig.supabaseAnonKey,
            },
          });
          if (!resp.ok) {
            sendJson(res, 401, { error: "Invalid Supabase session token" });
            return true;
          }
          const sbUser = (await resp.json()) as {
            id?: string;
            email?: string;
            user_metadata?: { name?: string };
          };
          if (!sbUser.id) {
            sendJson(res, 401, { error: "Invalid Supabase user" });
            return true;
          }
          res.setHeader(
            "Set-Cookie",
            buildSessionCookieHeader(body.supabaseAccessToken, isSecure)
          );
          sendJson(res, 200, {
            authenticated: true,
            user: {
              id: sbUser.id,
              email: sbUser.email || authConfig.ownerEmail,
              name: sbUser.user_metadata?.name || authConfig.ownerName,
            },
          });
          return true;
        }

        // Supabase email/password login
        if (
          body.email &&
          body.password &&
          authConfig.supabaseUrl &&
          authConfig.supabaseAnonKey
        ) {
          const resp = await fetch(
            `${authConfig.supabaseUrl}/auth/v1/token?grant_type=password`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                apikey: authConfig.supabaseAnonKey,
              },
              body: JSON.stringify({
                email: body.email.trim(),
                password: body.password,
              }),
            }
          );
          const data = (await resp.json().catch(() => ({}))) as {
            access_token?: string;
            user?: { id?: string; email?: string };
            error_description?: string;
            msg?: string;
          };
          if (!resp.ok || !data.access_token || !data.user?.id) {
            sendJson(res, 401, {
              error: data.error_description || data.msg || "Invalid email or password",
            });
            return true;
          }
          res.setHeader(
            "Set-Cookie",
            buildSessionCookieHeader(data.access_token, isSecure)
          );
          sendJson(res, 200, {
            authenticated: true,
            user: {
              id: data.user.id,
              email: data.user.email || body.email.trim(),
              name: authConfig.ownerName,
            },
          });
          return true;
        }

        // Built-in owner passcode login
        if (authConfig.ownerPasscode) {
          if (!body.passcode || !verifyPasscode(body.passcode, authConfig.ownerPasscode)) {
            sendJson(res, 401, { error: "Invalid passcode" });
            return true;
          }
        } else if (requireAuth) {
          sendJson(res, 401, {
            error: "Passcode authentication is not configured on server",
          });
          return true;
        }

        const user = {
          id: "owner-primary",
          email: body.email?.trim() || authConfig.ownerEmail,
          name: authConfig.ownerName,
        };
        const token = signSessionToken(user, authConfig.authSecret);
        res.setHeader(
          "Set-Cookie",
          buildSessionCookieHeader(token, isSecure)
        );
        sendJson(res, 200, { authenticated: true, user });
      } catch {
        sendJson(res, 400, { error: "Invalid login payload" });
      }
      return true;
    }

    if (pathname === "/api/auth/logout" && req.method === "POST") {
      const isSecure =
        req.headers["x-forwarded-proto"] === "https" ||
        authConfig.isProduction;
      res.setHeader("Set-Cookie", buildLogoutCookieHeader(isSecure));
      sendJson(res, 200, { authenticated: false });
      return true;
    }

    // All remaining /api/* endpoints require authentication when enabled
    const user = await resolveUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Authentication required" });
      return true;
    }

    if (
      isRateLimited(
        apiRateMap,
        `${user.id}:${clientIp}`,
        API_RATE_WINDOW_MS,
        API_RATE_MAX_REQUESTS
      )
    ) {
      sendJson(
        res,
        429,
        { error: "API rate limit exceeded" },
        { "Retry-After": "60" }
      );
      return true;
    }

    // Gemini Live Ephemeral Token Minting
    if (pathname === "/api/gemini-token") {
      if (req.method !== "POST") {
        sendJson(
          res,
          405,
          { error: "Method not allowed" },
          { Allow: "POST" }
        );
        return true;
      }

      if (
        isRateLimited(
          geminiRateMap,
          `${user.id}:${clientIp}`,
          GEMINI_TOKEN_WINDOW_MS,
          GEMINI_TOKEN_MAX_REQUESTS
        )
      ) {
        sendJson(
          res,
          429,
          { error: "Rate limit exceeded for Gemini ephemeral token requests." },
          { "Retry-After": "60" }
        );
        return true;
      }

      const geminiKey = (env.GEMINI_API_KEY || "").trim();
      if (!geminiKey) {
        sendJson(res, 401, {
          error: "GEMINI_API_KEY is not configured on backend",
        });
        return true;
      }

      try {
        const now = Date.now();
        const upstream = await fetch(
          "https://generativelanguage.googleapis.com/v1alpha/auth_tokens",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": geminiKey,
            },
            signal: AbortSignal.timeout(10000),
            body: JSON.stringify({
              uses: 1,
              expireTime: new Date(now + 30 * 60 * 1000).toISOString(),
              newSessionExpireTime: new Date(now + 60 * 1000).toISOString(),
            }),
          }
        );

        if (!upstream.ok) {
          const errText = await upstream.text().catch(() => "");
          sendJson(res, upstream.status, {
            error:
              errText ||
              `Failed to mint ephemeral token (${upstream.status})`,
          });
          return true;
        }

        const data = (await upstream.json()) as { name?: string };
        if (!data.name) {
          sendJson(res, 502, { error: "No ephemeral token returned" });
          return true;
        }

        const model =
          (env.GEMINI_LIVE_MODEL || env.VITE_GEMINI_LIVE_MODEL || "").trim() ||
          "gemini-3.8-live";
        sendJson(res, 200, { token: data.name, model });
      } catch (err: unknown) {
        console.error("[A.E.G.I.S. /api/gemini-token]", err);
        sendJson(res, 500, {
          error: authConfig.isProduction
            ? "Internal server error"
            : err instanceof Error
              ? err.message
              : "Gemini ephemeral token error",
        });
      }
      return true;
    }

    // Cloud Streaming Brain
    if (pathname === "/api/brain") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" }, { Allow: "POST" });
        return true;
      }

      const openRouterKey = (env.OPENROUTER_API_KEY || "").trim();
      const groqKey = (env.GROQ_API_KEY || "").trim();
      const hfToken = (env.HF_TOKEN || "").trim();
      if (!openRouterKey && !groqKey && !hfToken) {
        res.statusCode = 401;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("No cloud LLM API key configured on backend");
        return true;
      }

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) {
          abortController.abort();
        }
      });

      try {
        const rawBody = (await readBodyBuffer(req, 512 * 1024)).toString(
          "utf-8"
        );
        const parsed = JSON.parse(rawBody || "{}") as {
          messages?: Array<{
            role: "user" | "assistant" | "system";
            content: string;
          }>;
          model?: string;
          systemContext?: string;
        };

        const recent = (parsed.messages || [])
          .filter((m) => m.role !== "system" && typeof m.content === "string")
          .slice(-20);

        const customContext =
          typeof parsed.systemContext === "string"
            ? parsed.systemContext.trim().slice(0, 4000)
            : "";
        const effectiveSystemPrompt = customContext
          ? `${SPOKEN_SYSTEM_PROMPT}\n\n${customContext}`
          : SPOKEN_SYSTEM_PROMPT;

        const fullMessages: Array<{
          role: "user" | "assistant" | "system";
          content: string;
        }> = [{ role: "system", content: effectiveSystemPrompt }, ...recent];

        res.statusCode = 200;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");

        if (openRouterKey) {
          const model =
            (env.OPENROUTER_FREE_MODEL || "").trim() || "openrouter/free";
          await streamOpenAiCompatible(
            "https://openrouter.ai/api/v1/chat/completions",
            openRouterKey,
            model,
            fullMessages,
            {
              "HTTP-Referer": env.AEGIS_ALLOWED_ORIGIN || "http://localhost:1420",
              "X-Title": "A.E.G.I.S. Cloud HUD",
            },
            abortController.signal,
            (token) => res.write(token)
          );
          res.end();
          return true;
        }

        if (groqKey) {
          const model =
            (env.GROQ_CHAT_MODEL || "").trim() || "openai/gpt-oss-20b";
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
          return true;
        }

        const hfModel =
          parsed.model ||
          (env.HF_CHAT_MODEL || "").trim() ||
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
          if (token) res.write(token);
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
      return true;
    }

    // Cloud Memory & Executive Workspace Sync
    if (pathname === "/api/memory") {
      if (req.method === "GET") {
        const records = await repo.listMemory(user.id);
        sendJson(res, 200, { records });
        return true;
      }
      if (req.method === "PUT" || req.method === "POST") {
        try {
          const raw = (await readBodyBuffer(req, 512 * 1024)).toString("utf-8");
          const rec = JSON.parse(raw || "{}") as Partial<CloudMemoryRecord>;
          if (
            typeof rec.id !== "string" ||
            !rec.id.trim() ||
            typeof rec.category !== "string" ||
            !rec.category.trim() ||
            typeof rec.key !== "string" ||
            typeof rec.value !== "string"
          ) {
            sendJson(res, 400, { error: "Invalid memory record" });
            return true;
          }
          const now = new Date().toISOString();
          const clean: CloudMemoryRecord = {
            id: rec.id.trim(),
            category: rec.category.trim(),
            key: rec.key.trim(),
            value: rec.value,
            summary:
              typeof rec.summary === "string" && rec.summary.trim()
                ? rec.summary
                : `${rec.key}: ${rec.value}`,
            confidence:
              typeof rec.confidence === "string" ? rec.confidence : "confirmed",
            source: typeof rec.source === "string" ? rec.source : "cloud_api",
            tags: Array.isArray(rec.tags)
              ? rec.tags.filter((t): t is string => typeof t === "string")
              : [],
            createdAt:
              typeof rec.createdAt === "string" && rec.createdAt
                ? rec.createdAt
                : now,
            updatedAt:
              typeof rec.updatedAt === "string" && rec.updatedAt
                ? rec.updatedAt
                : now,
          };
          await repo.upsertMemory(user.id, clean);
          sendJson(res, 200, { ok: true, record: clean });
        } catch (err: unknown) {
          sendJson(res, 500, {
            error:
              err instanceof Error ? err.message : "Memory upsert failed",
          });
        }
        return true;
      }
      if (req.method === "DELETE") {
        const id = parsedUrl.searchParams.get("id")?.trim();
        if (!id) {
          sendJson(res, 400, { error: "Missing memory id" });
          return true;
        }
        const deleted = await repo.deleteMemory(user.id, id);
        sendJson(res, 200, { ok: true, deleted });
        return true;
      }
    }

    if (pathname === "/api/memory/import" && req.method === "POST") {
      try {
        const raw = (await readBodyBuffer(req, 2 * 1024 * 1024)).toString(
          "utf-8"
        );
        const body = JSON.parse(raw || "{}") as {
          records?: CloudMemoryRecord[];
        };
        const valid = (body.records || []).filter(
          (r) =>
            r &&
            typeof r.id === "string" &&
            typeof r.category === "string" &&
            typeof r.key === "string" &&
            typeof r.value === "string"
        );
        const result = await repo.importMemoryBatch(user.id, valid);
        await repo.appendAudit(user.id, {
          timestamp: new Date().toISOString(),
          directive: `IMPORT_LOCAL_MEMORY (${valid.length} records)`,
          routeTier: "CLOUD_SYNC",
          actionResolved: "MEMORY_IMPORT",
          status: "SUCCESS",
        });
        sendJson(res, 200, result);
      } catch (err: unknown) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : "Memory import failed",
        });
      }
      return true;
    }

    // Cloud Audit Log
    if (pathname === "/api/audit") {
      if (req.method === "GET") {
        const audits = await repo.listAudits(user.id, 30);
        sendJson(res, 200, { audits });
        return true;
      }
      if (req.method === "POST") {
        try {
          const raw = (await readBodyBuffer(req, 64 * 1024)).toString("utf-8");
          const entry = JSON.parse(raw || "{}") as Partial<CloudAuditEntry>;
          await repo.appendAudit(user.id, {
            timestamp: new Date().toISOString(),
            directive: String(entry.directive || "").slice(0, 240),
            routeTier: String(entry.routeTier || "CLOUD_CORE"),
            actionResolved: String(entry.actionResolved || "ACTION"),
            status: String(entry.status || "RECORDED"),
          });
          sendJson(res, 200, { ok: true });
        } catch {
          sendJson(res, 400, { error: "Invalid audit payload" });
        }
        return true;
      }
    }

    // Cloud Verified Web Research
    if (pathname === "/api/research" && req.method === "POST") {
      try {
        const raw = (await readBodyBuffer(req, 64 * 1024)).toString("utf-8");
        const { query } = JSON.parse(raw || "{}") as { query?: string };
        const cleanQuery = (query || "").trim();
        if (!cleanQuery) {
          sendJson(res, 400, { error: "Missing search query" });
          return true;
        }

        const tavilyKey = (env.TAVILY_API_KEY || "").trim();
        const braveKey = (env.BRAVE_SEARCH_API_KEY || "").trim();

        if (tavilyKey) {
          const upstream = await fetch("https://api.tavily.com/search", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(12000),
            body: JSON.stringify({
              api_key: tavilyKey,
              query: cleanQuery,
              max_results: 4,
              search_depth: "basic",
            }),
          });
          if (!upstream.ok) {
            sendJson(res, upstream.status, {
              error: `Tavily search failed (${upstream.status})`,
            });
            return true;
          }
          const data = (await upstream.json()) as {
            results?: Array<{ title?: string; url?: string; content?: string }>;
          };
          sendJson(res, 200, {
            provider: "tavily",
            query: cleanQuery,
            retrievedAt: new Date().toISOString(),
            results: (data.results || []).map((r) => ({
              title: r.title || "",
              url: r.url || "",
              snippet: r.content || "",
            })),
          });
          return true;
        }

        if (braveKey) {
          const upstream = await fetch(
            `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(cleanQuery)}&count=4`,
            {
              headers: {
                Accept: "application/json",
                "X-Subscription-Token": braveKey,
              },
              signal: AbortSignal.timeout(12000),
            }
          );
          if (!upstream.ok) {
            sendJson(res, upstream.status, {
              error: `Brave search failed (${upstream.status})`,
            });
            return true;
          }
          const data = (await upstream.json()) as {
            web?: {
              results?: Array<{
                title?: string;
                url?: string;
                description?: string;
              }>;
            };
          };
          sendJson(res, 200, {
            provider: "brave",
            query: cleanQuery,
            retrievedAt: new Date().toISOString(),
            results: (data.web?.results || []).map((r) => ({
              title: r.title || "",
              url: r.url || "",
              snippet: r.description || "",
            })),
          });
          return true;
        }

        sendJson(res, 501, {
          error:
            "WEB_RESEARCH_UNCONFIGURED: Set TAVILY_API_KEY or BRAVE_SEARCH_API_KEY on backend.",
        });
      } catch (err: unknown) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : "Research error",
        });
      }
      return true;
    }

    // Cloud Speech-to-Text (Groq whisper-large-v3-turbo)
    if (pathname === "/api/stt" && req.method === "POST") {
      const groqKey = (env.GROQ_API_KEY || "").trim();
      if (!groqKey) {
        sendJson(res, 501, {
          error: "CLOUD_STT_UNCONFIGURED: GROQ_API_KEY not set on backend.",
        });
        return true;
      }

      try {
        const audioBuf = await readBodyBuffer(req, 8 * 1024 * 1024);
        if (audioBuf.length === 0) {
          sendJson(res, 400, { error: "Empty audio payload" });
          return true;
        }
        const filename = String(
          req.headers["x-audio-filename"] || "speech.webm"
        ).replace(/[^a-zA-Z0-9._-]/g, "");
        const mimeType = String(
          req.headers["content-type"] || "audio/webm"
        ).split(";")[0];

        const form = new FormData();
        form.append("model", "whisper-large-v3-turbo");
        form.append("response_format", "json");
        form.append(
          "file",
          new Blob([new Uint8Array(audioBuf)], { type: mimeType }),
          filename || "speech.webm"
        );

        const upstream = await fetch(
          "https://api.groq.com/openai/v1/audio/transcriptions",
          {
            method: "POST",
            headers: { Authorization: `Bearer ${groqKey}` },
            signal: AbortSignal.timeout(15000),
            body: form,
          }
        );

        if (!upstream.ok) {
          const errText = await upstream.text().catch(() => "");
          sendJson(res, upstream.status, {
            error: errText || `Cloud STT error (${upstream.status})`,
          });
          return true;
        }
        const json = (await upstream.json()) as { text?: string };
        sendJson(res, 200, {
          text: (json.text || "").trim(),
          provider: "groq-whisper",
        });
      } catch (err: unknown) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : "Cloud STT error",
        });
      }
      return true;
    }

    // Cloud Text-to-Speech (Groq Orpheus WAV)
    if (pathname === "/api/tts" && req.method === "POST") {
      const groqKey = (env.GROQ_API_KEY || "").trim();
      if (!groqKey) {
        sendJson(res, 501, {
          error: "CLOUD_TTS_UNCONFIGURED: GROQ_API_KEY not set on backend.",
        });
        return true;
      }

      try {
        const raw = (await readBodyBuffer(req, 32 * 1024)).toString("utf-8");
        const { text, voice } = JSON.parse(raw || "{}") as {
          text?: string;
          voice?: string;
        };
        const cleanText = (text || "").trim();
        if (!cleanText) {
          sendJson(res, 400, { error: "Missing text" });
          return true;
        }

        const upstream = await fetch(
          "https://api.groq.com/openai/v1/audio/speech",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${groqKey}`,
            },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
              model: "canopylabs/orpheus-v1-english",
              input: cleanText,
              voice: voice || "troy",
              response_format: "wav",
            }),
          }
        );

        if (!upstream.ok) {
          const errText = await upstream.text().catch(() => "");
          sendJson(res, upstream.status, {
            error: errText || `Cloud TTS error (${upstream.status})`,
          });
          return true;
        }

        const audioBytes = Buffer.from(await upstream.arrayBuffer());
        res.statusCode = 200;
        res.setHeader("Content-Type", "audio/wav");
        res.setHeader("Cache-Control", "no-store");
        res.end(audioBytes);
      } catch (err: unknown) {
        sendJson(res, 500, {
          error: err instanceof Error ? err.message : "Cloud TTS error",
        });
      }
      return true;
    }

    sendJson(res, 404, { error: "API route not found" });
    return true;
  };
}
