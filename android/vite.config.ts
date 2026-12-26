import path from "node:path";
import react from "@vitejs/plugin-react";
import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";
import { defineConfig, loadEnv, type Plugin } from "vite";

// Builds the pages the app shows: the React app from frontend/, started by src/main.ts
// with what the phone can do. `cap sync` then copies dist/ into the Gradle project.
const frontend = path.resolve(__dirname, "../frontend");

/**
 * No server sends these pages, so they carry the Content-Security-Policy the
 * relay would send (server/src/http/webApp.ts), plus the relay's address, and
 * blob: for reading a decrypted file back to save it.
 */
const contentSecurityPolicy = (relayUrl: string): Plugin => ({
  name: "content-security-policy",
  transformIndexHtml: () => [
    {
      tag: "meta",
      injectTo: "head-prepend",
      attrs: {
        "http-equiv": "Content-Security-Policy",
        content: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' blob: ${relayUrl} ${relayUrl.replace(/^http/, "ws")}; object-src 'none'; base-uri 'none'; form-action 'self'`,
      },
    },
  ],
});

export default defineConfig(({ mode }) => {
  const relayUrl = loadEnv(mode, __dirname).VITE_RELAY_URL;
  if (!relayUrl) throw new Error("Copy android/.env.example to android/.env and set VITE_RELAY_URL to your relay's address.");
  return {
    plugins: [react(), contentSecurityPolicy(relayUrl)],
    publicDir: path.join(frontend, "public"),
    css: { postcss: { plugins: [tailwindcss({ config: path.join(frontend, "tailwind.config.ts") }), autoprefixer()] } },
    build: { target: "es2022" },
  };
});
