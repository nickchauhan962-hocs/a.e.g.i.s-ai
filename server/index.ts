import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createAegisApiHandler } from "./app.ts";

function loadDotEnv(): void {
  for (const filename of [".env", ".env.local"]) {
    const full = path.resolve(process.cwd(), filename);
    if (!fs.existsSync(full)) continue;
    const lines = fs.readFileSync(full, "utf-8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx <= 0) continue;
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim();
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  }
}

loadDotEnv();

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
};

const isProduction = process.env.NODE_ENV === "production";
const distDir = path.resolve(process.cwd(), "dist");
const handleApi = createAegisApiHandler();
const port = Number(process.env.PORT || 8787);

const server = http.createServer(async (req, res) => {
  try {
    const handled = await handleApi(req, res);
    if (handled) return;

    const reqUrl = new URL(req.url || "/", "http://localhost");
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(reqUrl.pathname);
    } catch {
      res.statusCode = 400;
      res.end("Bad Request");
      return;
    }

    let relPath = decodedPath.replace(/^\/+/, "");
    if (!relPath) relPath = "index.html";

    const candidate = path.resolve(distDir, relPath);
    if (candidate !== distDir && !candidate.startsWith(distDir + path.sep)) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    const filePath =
      fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(distDir, "index.html");

    if (!fs.existsSync(filePath)) {
      res.statusCode = 404;
      res.end("Not found (run npm run build first)");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.statusCode = 200;
    res.setHeader(
      "Content-Type",
      MIME_TYPES[ext] || "application/octet-stream"
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    fs.createReadStream(filePath).pipe(res);
  } catch (err: unknown) {
    console.error("[A.E.G.I.S. Server Error]", err);
    if (!res.writableEnded) {
      res.statusCode = 500;
      res.end(
        isProduction
          ? "Internal server error"
          : err instanceof Error
            ? err.message
            : "Server error"
      );
    }
  }
});

function shutdown(signal: string): void {
  console.info(`[A.E.G.I.S. Cloud Server] received ${signal}, shutting down...`);
  server.close(() => {
    console.info("[A.E.G.I.S. Cloud Server] closed cleanly.");
    process.exit(0);
  });
  setTimeout(() => {
    process.exit(1);
  }, 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

server.listen(port, () => {
  console.info(`[A.E.G.I.S. Cloud Server] listening on http://0.0.0.0:${port}`);
});
