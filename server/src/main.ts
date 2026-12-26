/**
 * Starts an NCP/2 node: applies pending migrations, then, by ROLE, listens for
 * clients (gateway: raw TLS for native and CLI clients, HTTP(S) for the
 * bootstrap API, media, and WebSocket), for gateways (router: the internal
 * link), or both (the default: a single relay).
 */
import { connectionFailure, describeDatabase } from "@network-chat/db";
import { applyPending, MigrationError } from "@network-chat/db/migrate";
import { existsSync } from "node:fs";
import path from "node:path";
import { ConfigError, loadConfig, type ServerConfig } from "./config.js";
import { createMailer } from "./lib/mailer.js";
import { detectLanIp } from "./lib/network.js";
import { NcpServer } from "./server.js";

let config: ServerConfig;
try {
  config = loadConfig();
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(2);
  }
  throw error;
}

try {
  await applyPending(config.databaseUrl, { log: (message) => console.log(`[migrate] ${message}`) });
} catch (error) {
  console.error(error instanceof MigrationError ? error.message : connectionFailure(config.databaseUrl, error));
  process.exit(1);
}

const server = new NcpServer({ config, mailer: createMailer(config.email, console.log) });
const { httpPort, tcpPort, linkPort } = await server.start();
const { cluster } = config;
const role = cluster.roles.length === 2 ? "gateway + router" : cluster.roles[0];
console.log(`Node:          ${config.serverId} (${server.instanceId}), ${role}${cluster.kvUrl === "memory:" ? ", single relay" : `, cluster store ${cluster.kvUrl}`}`);
if (linkPort) console.log(`Router link:   ${server.membership.self.link}  (gateways call this router here)`);
if (config.proxyProtocol) console.log(`PROXY header:  believed from ${config.proxyProtocol.trusted.join(", ")}`);
console.log(`PostgreSQL:    ${describeDatabase(config.databaseUrl)}`);
if (config.clientIpHeader) console.log(`Client IPs:    read from the ${config.clientIpHeader} header`);
if (server.isGateway) console.log(`Email codes:   ${config.email.mode === "send" ? `sent through Brevo from ${config.email.senderEmail}` : "printed in this log (EMAIL_MODE=log)"}`);
if (server.isGateway) {
  const scheme = config.httpOverTls ? "https" : "http";
  if (config.webDir && existsSync(path.join(config.webDir, "index.html"))) {
    const wildcard = config.host === "0.0.0.0" || config.host === "::";
    const local = `${scheme}://${wildcard ? "127.0.0.1" : config.host}:${httpPort}/`;
    const lan = wildcard ? `  (on your network: ${scheme}://${await detectLanIp()}:${httpPort}/)` : "";
    console.log(`Web app:       ${local}${lan}`);
  } else {
    console.log("Web app:       not built. Run `npm run build`, or `npm run dev:web` for the development server.");
  }
  console.log(`Bootstrap API: ${scheme}://${config.host}:${httpPort}/v2/health`);
  console.log(`WebSocket:     ${config.httpOverTls ? "wss" : "ws"}://${config.host}:${httpPort}/v2/ws  (subprotocol ncp.v2)`);
  console.log(`Media:         ${scheme}://${config.host}:${httpPort}/v2/media  (tus 1.0.0 uploads, ranged downloads; blobs in ${config.media.dir})`);
  console.log(tcpPort ? `Raw TLS:       ${config.host}:${tcpPort}  (TLS 1.3, ALPN ncp/2)` : "Raw TLS:       off. Run `npm run cert` to create a development certificate.");
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: draining ${server.connectionCount} connection(s)…`);
  await server.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
// Started by the cluster orchestrator (cluster/): "drain" is a graceful deploy stop. Windows has no SIGTERM to send.
process.on("message", (message) => {
  if (message === "drain") void shutdown("drain");
});
process.send?.({ ready: true, id: server.instanceId, httpPort, tcpPort, linkPort });
