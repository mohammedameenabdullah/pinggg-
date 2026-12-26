/** The Android app's requests come from another origin (cors.ts): what its browser engine asks, and what it's told. */
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { Harness, needsDatabase } from "../test-support/harness.js";

const APP = "https://localhost";

describe("cross-origin requests", { skip: needsDatabase }, () => {
  let h: Harness;
  before(async () => (h = await Harness.start()));
  after(() => h.stop());

  /** node:http, because fetch won't let a script set Origin. */
  const send = (method: string, path: string, headers: Record<string, string>) =>
    new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request(`${h.baseUrl}${path}`, { method, headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res));
      });
      req.on("error", reject);
      req.end();
    });
  const preflight = (origin: string, path: string, method: string, headers: string) =>
    send("OPTIONS", path, { Origin: origin, "Access-Control-Request-Method": method, "Access-Control-Request-Headers": headers });

  it("lets the app's origin make the requests a form couldn't", async () => {
    for (const [path, method, headers] of [
      ["/v2/accounts", "POST", "content-type"],
      ["/v2/media", "POST", "authorization,tus-resumable,upload-length,upload-metadata"],
      ["/v2/media/AAAAAAAAAAAAAAAAAAAAAA", "PATCH", "authorization,content-type,tus-resumable,upload-checksum,upload-offset"],
      ["/v2/media/AAAAAAAAAAAAAAAAAAAAAA", "GET", "if-range,range"],
    ]) {
      const reply = await preflight(APP, path, method, headers);
      assert.equal(reply.statusCode, 204);
      assert.equal(reply.headers["access-control-allow-origin"], APP);
      assert.ok(reply.headers["access-control-allow-methods"]!.split(", ").includes(method), method);
      const allowed = reply.headers["access-control-allow-headers"]!.toLowerCase().split(", ");
      for (const header of headers.split(",")) assert.ok(allowed.includes(header), `${header} for ${method} ${path}`);
      assert.equal(reply.headers["access-control-allow-credentials"], undefined, "no cookies, ever");
    }
  });

  it("lets the app read answers, errors included, and the headers uploads and downloads depend on", async () => {
    for (const [method, path, status] of [["GET", "/v2/health", 200], ["GET", "/v2/nothing", 404], ["POST", "/v2/media", 401], ["GET", "/v2/media/AAAAAAAAAAAAAAAAAAAAAA", 404]] as const) {
      const reply = await send(method, path, { Origin: APP });
      assert.equal(reply.statusCode, status, `${method} ${path}`);
      assert.equal(reply.headers["access-control-allow-origin"], APP);
      assert.equal(reply.headers.vary, "Origin");
      const exposed = reply.headers["access-control-expose-headers"]!.split(", ");
      for (const header of ["Location", "Upload-Offset", "Content-Range", "Retry-After"]) assert.ok(exposed.includes(header), header);
    }
  });

  it("gives any other origin nothing to go on", async () => {
    for (const origin of ["https://example.com", "http://localhost", "https://localhost.example.com", "null"]) {
      const asked = await preflight(origin, "/v2/accounts", "POST", "content-type");
      assert.equal(asked.headers["access-control-allow-origin"], undefined, origin);
      const reply = await send("GET", "/v2/health", { Origin: origin });
      assert.equal(reply.headers["access-control-allow-origin"], undefined, origin);
      assert.equal(reply.headers.vary, "Origin", "so a cache can't mix the two up");
    }
  });

  it("still answers a tus client asking what the server supports", async () => {
    const reply = await send("OPTIONS", "/v2/media", { Origin: APP });
    assert.equal(reply.statusCode, 204);
    assert.equal(reply.headers["tus-version"], "1.0.0");
  });
});
