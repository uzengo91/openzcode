import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sharedEntry = path.resolve(__dirname, "../shared/src/index.js");

export default defineConfig({
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@openzcode/shared": sharedEntry,
      "@": path.resolve(__dirname, "src"),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    commonjsOptions: {
      include: [/packages\/shared/, /node_modules/],
    },
  },
  optimizeDeps: {
    include: ["@openzcode/shared"],
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      "/api": "http://127.0.0.1:4310",
      "/ws": {
        target: "ws://127.0.0.1:4310",
        ws: true,
      },
    },
  },
});
