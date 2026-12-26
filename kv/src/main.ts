/**
 * Starts respd. It has no authentication unless KV_PASSWORD is set, so it
 * listens on 127.0.0.1 unless KV_HOST says otherwise.
 *
 *   KV_HOST      default 127.0.0.1
 *   KV_PORT      default 6379
 *   KV_PASSWORD  require AUTH (clients use redis://:PASSWORD@host:port)
 */
import { RespServer } from "./server.js";

const host = process.env.KV_HOST ?? "127.0.0.1";
const server = new RespServer({ host, port: Number(process.env.KV_PORT ?? 6379), password: process.env.KV_PASSWORD || undefined, log: console.log });
const port = await server.listen();
console.log(`respd: RESP2 on ${host}:${port}${process.env.KV_PASSWORD ? " (AUTH required)" : ""}`);
console.log(`       strings, hashes, sets, expiry, pub/sub, MULTI/EXEC; try \`telnet ${host} ${port}\` and type PING`);

let stopping = false;
async function stop(reason: string) {
  if (stopping) return;
  stopping = true;
  console.log(`respd: ${reason}, closing ${server.clientCount} connection(s)`);
  await server.close();
  process.exit(0);
}
process.on("SIGINT", () => void stop("SIGINT"));
process.on("SIGTERM", () => void stop("SIGTERM"));
// From the cluster orchestrator (cluster/): Windows has no SIGTERM to send.
process.on("message", (message: string | { type?: string } | undefined) => {
  const type = typeof message === "string" ? message : message?.type;
  if (type === "drain" || type === "stop") void stop("asked to stop");
});
process.send?.({ ready: true, port });
