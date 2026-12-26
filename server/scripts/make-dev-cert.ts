/**
 * Creates a self-signed TLS certificate for development, in data/. The relay
 * finds it there by itself and uses it for HTTPS, WSS, and raw TLS.
 *
 *   npm run cert                      # localhost, 127.0.0.1, ::1, and this machine's LAN IP
 *   npm run cert -- 10.0.0.5 my-pc    # extra IP addresses or host names
 *   npm run cert -- --out-dir certs   # somewhere other than data/
 *
 * With --out-dir, point TLS_CERT and TLS_KEY in .env at the files. The Vite dev
 * server uses the certificate in data/ when DEV_HTTPS=1. Each device shows a
 * certificate warning once, since nothing vouches for a self-signed
 * certificate; a tool such as mkcert avoids that.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { ROOT } from "@network-chat/db";
import { generate } from "selfsigned";
import { detectLanIp } from "../src/lib/network.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { "out-dir": { type: "string" } } });
const outDir = path.resolve(ROOT, values["out-dir"] ?? "data");

const names = [...new Set(["localhost", "127.0.0.1", "::1", await detectLanIp(), ...positionals])];
const altNames = names.map((name) => (isIP(name) ? { type: 7 as const, ip: name } : { type: 2 as const, value: name }));
const now = Date.now();

const pems = await generate([{ name: "commonName", value: "Network Chat development" }], {
  keyType: "ec",
  curve: "P-256",
  algorithm: "sha256",
  notBeforeDate: new Date(now - 5 * 60_000),
  notAfterDate: new Date(now + 397 * 86_400_000),
  extensions: [
    { name: "basicConstraints", cA: false, critical: true },
    { name: "keyUsage", digitalSignature: true, critical: true },
    { name: "extKeyUsage", serverAuth: true },
    { name: "subjectAltName", altNames },
  ],
});

mkdirSync(outDir, { recursive: true });
const certPath = path.join(outDir, "dev-cert.pem");
const keyPath = path.join(outDir, "dev-key.pem");
writeFileSync(certPath, pems.cert);
writeFileSync(keyPath, pems.private);
try {
  chmodSync(keyPath, 0o600);
} catch {
  // Not supported on every file system; the key stays git-ignored in data/ either way.
}
console.log(`Wrote ${certPath} and ${keyPath}`);
console.log(`Valid for: ${names.join(", ")}`);
