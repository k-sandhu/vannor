/// <reference types="vitest/config" />
import { defineConfig } from "vitest/config";
import { loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig(({ mode }) => {
  // In dev, proxy /api → the gateway so the browser makes same-origin calls
  // (no CORS change needed on the FastAPI gateway). Override the target with
  // VITE_GATEWAY_URL — from the shell env or .env/.env.local (loadEnv), so a
  // worktree can point at a disposable gateway without exporting anything.
  const fileEnv = loadEnv(mode, __dirname, "VITE_");
  const gateway =
    process.env.VITE_GATEWAY_URL || fileEnv.VITE_GATEWAY_URL || "http://localhost:8090";

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173,
      proxy: {
        "/api": {
          target: gateway,
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/api/, ""),
          // The assistant chat (/api/assistant/ws) is a WebSocket (ADR 0012).
          ws: true,
        },
      },
    },
    test: {
      environment: "jsdom",
      globals: true,
      setupFiles: ["./src/test/setup.ts"],
      css: false,
    },
  };
});
