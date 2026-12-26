import fs from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";
import { defineConfig } from "vite";

// The development server serves the app with hot reloading and forwards /v2 (the
// API, the media service, and WebSocket upgrades) to the relay: a reverse proxy, so
// the browser still sees a single origin. `npm run build` produces dist/, which the
// relay itself serves in production (server/src/http/webApp.ts).
const certFile = path.resolve(__dirname, "../data/dev-cert.pem");
const keyFile = path.resolve(__dirname, "../data/dev-key.pem");
const haveCert = fs.existsSync(certFile) && fs.existsSync(keyFile);
// Plain HTTP by default: localhost is already a secure context. DEV_HTTPS=1 serves the
// development certificate, for testing from another machine on the LAN (or use the
// relay's own HTTPS port, which serves the built app).
const https = haveCert && process.env.DEV_HTTPS === "1" ? { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) } : undefined;
const relay = process.env.NCP_RELAY_URL || (haveCert ? "https://127.0.0.1:8765" : "http://127.0.0.1:8765");

export default defineConfig({
  plugins: [react()],
  css: { postcss: { plugins: [tailwindcss(), autoprefixer()] } },
  build: { target: "es2022" },
  server: {
    host: "0.0.0.0",
    port: 5173,
    https,
    proxy: {
      "/v2": { target: relay, secure: false, ws: true },
    },
  },
});
