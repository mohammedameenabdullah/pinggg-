/**
 * The balancer's stats page and control API, like HAProxy's stats socket.
 * Loopback only, and without authentication: anyone who can reach it can take
 * gateways out of rotation.
 *
 *   GET    /             live HTML table (refreshes every second)
 *   GET    /stats        the same as JSON
 *   POST   /backends     {"name","host","ports":{"tcp":7101,"http":8101}}  add or update a gateway
 *   DELETE /backends/gw1                                                   stop sending it connections
 *   POST   /backends/gw1/state  {"state":"ready"|"drain"|"maint"}          operator override
 */
import http from "node:http";
import type { BackendConfig, L4Balancer } from "./balancer.js";

const escape = (text: unknown) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function bytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 ** 2).toFixed(1)} MiB`;
}

function page(balancer: L4Balancer): string {
  const stats = balancer.stats();
  const frontends = stats.frontends
    .map((f) => `<tr><td>${escape(f.name)}</td><td>${escape(f.listen)}</td><td>${escape(f.target)}</td><td>${f.active}</td><td>${f.total}</td><td>${f.rejected}</td></tr>`)
    .join("");
  const backends = stats.backends
    .map(
      (b) =>
        `<tr class="${escape(b.state.split(" ")[0])}"><td>${escape(b.name)}</td><td>${escape(b.address)}</td><td>${escape(b.state)}</td><td>${b.weight}</td><td>${b.active}</td><td>${escape(
          Object.entries(b.perFrontend).map(([name, n]) => `${name} ${n}`).join(", "),
        )}</td><td>${b.total}</td><td>${b.failedConnects}</td><td>${bytes(b.bytesIn)} / ${bytes(b.bytesOut)}</td><td>${escape(b.check.last)} (${b.check.latencyMs} ms)</td></tr>`,
    )
    .join("");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="1"><title>ncp-lb</title>
<style>body{font:14px system-ui;margin:2rem}table{border-collapse:collapse;margin-bottom:2rem}td,th{border:1px solid #ccc;padding:.3rem .6rem;text-align:left}
tr.up td:nth-child(3){color:#070}tr.down td:nth-child(3){color:#b00}tr.drain td:nth-child(3),tr.maint td:nth-child(3){color:#a60}</style>
<h1>ncp-lb</h1><p>L4 balancer, least connections with ${balancer.options.slowStartMs} ms slow start; up ${Math.round(stats.uptimeMs / 1000)} s</p>
<h2>Frontends</h2><table><tr><th>name</th><th>listen</th><th>to</th><th>active</th><th>total</th><th>rejected</th></tr>${frontends}</table>
<h2>Gateways</h2><table><tr><th>name</th><th>address</th><th>state</th><th>weight</th><th>active</th><th>by frontend</th><th>total</th><th>failed connects</th><th>in / out</th><th>last check</th></tr>${backends}</table>`;
}

async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 65_536) throw new Error("body too large");
  }
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export async function startAdmin(balancer: L4Balancer, host: string, port: number): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    try {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return void res.end(page(balancer));
      }
      if (req.method === "GET" && path === "/stats") return reply(200, balancer.stats());
      if (req.method === "POST" && path === "/backends") {
        const config = (await body(req)) as unknown as BackendConfig;
        if (typeof config.name !== "string" || typeof config.host !== "string" || typeof config.ports !== "object") return reply(400, { error: "need name, host, ports" });
        balancer.addBackend(config);
        return reply(200, { ok: true });
      }
      const match = path.match(/^\/backends\/([^/]+)(\/state)?$/);
      if (match && req.method === "DELETE" && !match[2]) return reply(balancer.removeBackend(decodeURIComponent(match[1])) ? 200 : 404, {});
      if (match && req.method === "POST" && match[2]) {
        const { state } = await body(req);
        if (state !== "ready" && state !== "drain" && state !== "maint") return reply(400, { error: "state is ready, drain, or maint" });
        return reply(balancer.setAdminState(decodeURIComponent(match[1]), state) ? 200 : 404, {});
      }
      reply(404, { error: "not found" });
    } catch (error) {
      reply(400, { error: (error as Error).message });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  return server;
}
