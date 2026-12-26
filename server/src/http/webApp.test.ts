/**
 * The relay serving the browser client: caching, content negotiation, app
 * routes, path safety, and security headers. Needs no database.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { negotiateEncoding, WebApp } from "./webApp.js";

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

describe("serving the web app", () => {
  let parent: string;
  let root: string;
  let server: http.Server;
  let port: number;
  let web: WebApp;
  const shell = `<!doctype html><html><head><title>pinggg!</title></head><body><div id="root"></div>${"<!-- padding -->".repeat(200)}</body></html>`;
  const script = `console.log("app");\n${"export const value = 42;\n".repeat(400)}`;

  before(async () => {
    parent = await mkdtemp(path.join(tmpdir(), "ncp-web-"));
    root = path.join(parent, "dist");
    await mkdir(path.join(root, "assets"), { recursive: true });
    await writeFile(path.join(root, "index.html"), shell);
    await writeFile(path.join(root, "assets", "index-3f2a9c.js"), script);
    await writeFile(path.join(root, "favicon.png"), Buffer.alloc(2000, 7));
    await writeFile(path.join(parent, "secret.txt"), "outside the build");
    web = new WebApp(root);
    server = http.createServer((req, res) => void web.handle(req, res, new URL(req.url ?? "/", "http://x").pathname));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(parent, { recursive: true, force: true });
  });

  function get(pathname: string, headers: Record<string, string> = {}, method = "GET"): Promise<Reply> {
    return new Promise((resolve, reject) => {
      // A raw path, so ../ and %2e%2e reach the server as written.
      const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers: { "accept-encoding": "identity", ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("serves index.html for / and for app routes, revalidated every time with its ETag", async () => {
    const first = await get("/");
    assert.equal(first.status, 200);
    assert.equal(first.body.toString(), shell);
    assert.equal(first.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(first.headers["cache-control"], "no-cache");
    assert.match(first.headers.etag!, /^"[\w-]{22}"$/);
    assert.equal((await get("/chats/some-id")).body.toString(), shell, "an app route gets the shell");

    const again = await get("/", { "if-none-match": first.headers.etag! });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0, "a revalidation costs no body");
    assert.equal(again.headers.etag, first.headers.etag);
    assert.equal((await get("/", { "if-none-match": `W/${first.headers.etag}, "other"` })).status, 304, "weak and listed tags match too");
    assert.equal((await get("/", { "if-none-match": '"stale"' })).status, 200);
  });

  it("caches hashed assets for a year, as immutable", async () => {
    const asset = await get("/assets/index-3f2a9c.js");
    assert.equal(asset.status, 200);
    assert.equal(asset.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(asset.headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal(Number(asset.headers["content-length"]), Buffer.byteLength(script));
  });

  it("negotiates Brotli or gzip from Accept-Encoding, with Vary and an ETag per encoding", async () => {
    const plain = await get("/assets/index-3f2a9c.js");
    const br = await get("/assets/index-3f2a9c.js", { "accept-encoding": "gzip, deflate, br" });
    assert.equal(br.headers["content-encoding"], "br");
    assert.equal(br.headers.vary, "Accept-Encoding");
    assert.equal(brotliDecompressSync(br.body).toString(), script);
    assert.ok(br.body.length < plain.body.length / 10, `${br.body.length} bytes instead of ${plain.body.length}`);

    const gz = await get("/assets/index-3f2a9c.js", { "accept-encoding": "br;q=0.1, gzip;q=0.9" });
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.equal(gunzipSync(gz.body).toString(), script);
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.deepEqual(new Set([plain.headers.etag, br.headers.etag, gz.headers.etag]).size, 3, "each representation has its own ETag");
    assert.equal((await get("/assets/index-3f2a9c.js", { "accept-encoding": "br", "if-none-match": br.headers.etag! })).status, 304);
    assert.equal((await get("/assets/index-3f2a9c.js", { "accept-encoding": "gzip", "if-none-match": br.headers.etag! })).status, 200, "a cached Brotli copy doesn't validate gzip");

    const image = await get("/favicon.png", { "accept-encoding": "br" });
    assert.equal(image.headers["content-encoding"], undefined, "images are already compressed");
    assert.equal(image.headers.vary, undefined);
  });

  it("picks encodings by q-value", () => {
    assert.equal(negotiateEncoding("gzip, deflate, br"), "br");
    assert.equal(negotiateEncoding("br;q=0.5, gzip"), "gzip");
    assert.equal(negotiateEncoding("br;q=0, gzip;q=0"), null);
    assert.equal(negotiateEncoding("*"), "br");
    assert.equal(negotiateEncoding("*;q=0.5, br;q=0"), "gzip");
    assert.equal(negotiateEncoding("identity"), null);
    assert.equal(negotiateEncoding(undefined), null);
  });

  it("answers HEAD with headers only, and refuses other methods", async () => {
    const head = await get("/", {}, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(Number(head.headers["content-length"]), shell.length);
    const post = await get("/", {}, "POST");
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, "GET, HEAD");
  });

  it("never serves a file outside the build directory", async () => {
    for (const attempt of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/%2e%2e%5csecret.txt", "/a%00.js", "/%E0%A4%A"]) {
      const reply = await get(attempt);
      assert.ok(reply.status === 400 || reply.status === 404, `${attempt}: ${reply.status}`);
      assert.equal(reply.body.toString().includes("outside the build"), false, attempt);
    }
    assert.equal((await get("/missing.js")).status, 404);
  });

  it("sends a Content-Security-Policy that allows only this origin", async () => {
    const page = await get("/", { host: "chat.example:8765" });
    const csp = String(page.headers["content-security-policy"]);
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /connect-src 'self' wss:\/\/chat\.example:8765 ws:\/\/chat\.example:8765/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    assert.doesNotMatch(String((await get("/", { host: "evil'; script-src *" })).headers["content-security-policy"]), /evil/);
  });

  it("says how to build the app when there's no build", async () => {
    const empty = new WebApp(path.join(root, "nowhere"));
    const bare = http.createServer((req, res) => void empty.handle(req, res, "/"));
    await new Promise<void>((resolve) => bare.listen(0, "127.0.0.1", resolve));
    const reply = await new Promise<Reply>((resolve) =>
      http.get({ host: "127.0.0.1", port: (bare.address() as AddressInfo).port, path: "/" }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      }),
    );
    await new Promise((resolve) => bare.close(resolve));
    assert.equal(reply.status, 404);
    assert.match(reply.body.toString(), /npm run build/);
  });
});
