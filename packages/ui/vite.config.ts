import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Overridable so e2e runs can avoid a busy default port. */
const API_TARGET = process.env.ATTACKGRAPH_API_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: API_TARGET,
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: "dist/web",
    emptyOutDir: false,
  },
});
