/**
 * ncp-lb: the L4 load balancer in front of the gateways.
 *
 * LB_CONFIG is JSON, inline or a path to a file:
 *   {
 *     "frontends": [{ "name": "ncp", "host": "0.0.0.0", "port": 7443, "target": "tcp" },
 *                   { "name": "web", "host": "0.0.0.0", "port": 8080, "target": "http" }],
 *     "backends":  [{ "name": "gw1", "host": "127.0.0.1", "ports": { "tcp": 7101, "http": 8101 } }],
 *     "admin":     { "host": "127.0.0.1", "port": 8404 }
 *   }
 * plus any BalancerOptions (check, slowStartMs, retries, ...). Backends can
 * also be added and removed at run time through the admin API.
 */
import { existsSync, readFileSync } from "node:fs";
import { startAdmin } from "./admin.js";
import { L4Balancer, type BalancerOptions } from "./balancer.js";

const raw = process.env.LB_CONFIG ?? "";
const text = raw.trim().startsWith("{") ? raw : raw && existsSync(raw) ? readFileSync(raw, "utf8") : "{}";
const config = JSON.parse(text) as Partial<BalancerOptions> & { admin?: { host: string; port: number } };
const frontends = config.frontends ?? [
  { name: "ncp", host: "0.0.0.0", port: 7443, target: "tcp" },
  { name: "web", host: "0.0.0.0", port: 8080, target: "http" },
];
const balancer = new L4Balancer({ ...config, frontends });
const ports = await balancer.start();
const admin = config.admin ?? { host: "127.0.0.1", port: 8404 };
const adminServer = await startAdmin(balancer, admin.host, admin.port);
const adminPort = (adminServer.address() as { port: number }).port;
for (const frontend of balancer.frontends) console.log(`Frontend ${frontend.config.name}: ${frontend.config.host}:${ports[frontend.config.name]} → gateways' ${frontend.config.target} port`);
console.log(`Stats:        http://${admin.host}:${adminPort}/  (JSON at /stats)`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  adminServer.close();
  await balancer.stop(1_000);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("message", (message) => {
  if (message === "drain" || message === "stop") void shutdown();
});
process.send?.({ ready: true, ports, adminPort });
