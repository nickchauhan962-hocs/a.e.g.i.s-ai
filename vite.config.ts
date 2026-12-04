import { defineConfig, loadEnv, type Plugin } from "vite";
import { createAegisApiHandler } from "./server/app.ts";

function aegisCloudMiddlewarePlugin(env: Record<string, string>): Plugin {
  const mergedEnv = { ...process.env, ...env };

  const attach = (middlewares: {
    use: (
      fn: (
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
        next: () => void
      ) => void
    ) => void;
  }) => {
    const handleApi = createAegisApiHandler({ env: mergedEnv });
    middlewares.use((req, res, next) => {
      if (!req.url?.startsWith("/api/")) {
        next();
        return;
      }
      void handleApi(req, res).then((handled) => {
        if (!handled) next();
      });
    });
  };

  return {
    name: "aegis-cloud-api",
    configureServer(server) {
      attach(server.middlewares);
    },
    configurePreviewServer(server) {
      attach(server.middlewares);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    plugins: [aegisCloudMiddlewarePlugin(env)],
    optimizeDeps: {
      exclude: ["kokoro-js", "@huggingface/transformers", "onnxruntime-web"],
    },
    clearScreen: false,
    server: {
      host: "0.0.0.0",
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
      sourcemap: false,
    },
  };
});
