import http from "node:http";
import https from "node:https";
import type { HttpClient, HttpRequest, HttpResponse } from "../media.js";
import type { GetJson, PostJson } from "../register.js";

/** Certificate authorities to trust, in PEM. They replace the public ones Node trusts by default. */
export type Certificates = string | Buffer | (string | Buffer)[];

/** POSTs JSON over HTTP or HTTPS, optionally trusting a development CA (which Node's fetch can't do without extra packages). */
export function nodePoster(baseUrl: string, ca?: Certificates): PostJson {
  return (path, body) => call(baseUrl, ca, "POST", path, JSON.stringify(body));
}

/** GETs JSON the same way. */
export function nodeGetter(baseUrl: string, ca?: Certificates): GetJson {
  return (path) => call(baseUrl, ca, "GET", path);
}

function call(baseUrl: string, ca: Certificates | undefined, method: string, path: string, payload?: string): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const headers: Record<string, string | number> = payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) };
    const request = (url.protocol === "https:" ? https : http).request(
      url,
      { method, headers, ...(ca ? { ca } : {}) },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : null });
          } catch {
            resolve({ status: response.statusCode ?? 0, body: text });
          }
        });
      },
    );
    request.on("error", reject);
    request.end(payload);
  });
}

export interface NodeHttpOptions {
  /** A certificate to trust (the development CA). */
  ca?: Certificates;
  /** How long to wait for "100 Continue" before sending the body anyway (RFC 9110 §10.1.1). */
  continueTimeoutMs?: number;
  /** A request that stalls this long fails (and is retried by the transfer). */
  timeoutMs?: number;
}

/**
 * The media service's HttpClient for Node, with what fetch can't do:
 * - **keep-alive**: one agent per client, so the requests of a chunked
 *   transfer reuse one TCP (and TLS) connection instead of a handshake each;
 * - **Expect: 100-continue**: a chunk's headers go first, and its body only
 *   once the server agrees, so a chunk refused for its offset or token costs
 *   a round trip, not a megabyte.
 * Call close() to drop the idle connections.
 */
export function nodeHttp(options: NodeHttpOptions = {}): HttpClient & { close(): void } {
  const agents = {
    http: new http.Agent({ keepAlive: true, maxSockets: 4 }),
    https: new https.Agent({ keepAlive: true, maxSockets: 4, ...(options.ca ? { ca: options.ca } : {}) }),
  };
  const client = (request: HttpRequest) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const url = new URL(request.url);
      const secure = url.protocol === "https:";
      const body = request.body;
      const expect = Boolean(request.expectContinue && body?.length);
      let bodySent = !expect;
      const req = (secure ? https : http).request(
        url,
        {
          method: request.method,
          agent: secure ? agents.https : agents.http,
          signal: request.signal,
          headers: { ...request.headers, ...(body ? { "Content-Length": body.length } : {}), ...(expect ? { Expect: "100-continue" } : {}) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => {
            // Refused before the body went: the connection can't carry another request (the server closes it).
            if (!bodySent) req.destroy();
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
            resolve({ status: res.statusCode ?? 0, headers, body: new Uint8Array(Buffer.concat(chunks)) });
          });
        },
      );
      req.on("error", reject);
      req.setTimeout(options.timeoutMs ?? 30_000, () => req.destroy(new Error("the request stalled")));
      if (!expect) return void req.end(body);
      const sendBody = () => {
        if (bodySent) return;
        bodySent = true;
        clearTimeout(fallback);
        req.end(body);
      };
      const fallback = setTimeout(sendBody, options.continueTimeoutMs ?? 1_000);
      req.on("continue", sendBody);
      req.on("response", () => clearTimeout(fallback));
      req.flushHeaders();
    });
  return Object.assign(client, {
    close() {
      agents.http.destroy();
      agents.https.destroy();
    },
  });
}
