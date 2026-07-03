/// <reference types="vitest/config" />
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Dedicated test config. We deliberately do NOT load the Tailwind (`@tailwindcss/vite`)
// plugin here: tests run with `css: false`, so Tailwind/lightningcss are never needed,
// and skipping them avoids the lightningcss native-binary issue that bites npm installs
// under OneDrive on Windows (see apps/analyst_ui/CLAUDE.md). Dev/build still use
// vite.config.ts with Tailwind.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    css: false,
  },
});
