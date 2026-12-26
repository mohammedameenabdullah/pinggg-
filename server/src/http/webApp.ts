/**
 * Serves the browser client (the build in frontend/dist) from the relay. The
 * page, the HTTPS API, the WebSocket and the media service then share one
 * origin, so the browser needs no CORS: every request is same-origin, and
 * the API needs no Access-Control headers at all.
 *
 * Plain HTTP/1.1 mechanics, done by hand:
 * - **Caching.** Vite puts a hash of each asset's content in its name
 *   (/assets/index-3f2a9c.js), so those can be cached for a year as
 *   `immutable`: a new build has new names. index.html keeps its name, so it's
 *   `no-cache`: a browser may keep it but must revalidate it every time, and
 *   with If-None-Match a revalidation costs a round trip but no body (304).
 * - **Content negotiation.** The client lists the encodings it accepts
 *   (Accept-Encoding: br, gzip with optional q-values); text is sent Brotli- or
 *   gzip-compressed accordingly, with `Vary: Accept-Encoding` so shared caches
 *   keep the encodings apart, and an ETag of its own for each encoding.
 * - **Routing.** Any path without a file extension gets index.html, so the
 *   app's own routes survive a reload. Paths can't climb out of the build
 *   directory.
 * - **Security headers.** A Content-Security-Policy that allows scripts, data
 *   connections, and frames from this origin only.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/** Not worth compressing below this: the headers cost more than the bytes saved. */
const MIN_COMPRESS_BYTES = 1024;

type Encoding = "br" | "gzip";

interface Representation {
  body: Buffer;
  etag: string;
}

interface CachedFile {
  mtimeMs: number;
  size: number;
  type: string;
  compressible: boolean;
  identity: Representation;
  encoded: Map<Encoding, Promise<Representation>>;
}

const etagOf = (body: Buffer, suffix = "") => `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}${suffix}"`;

/**
 * The best encoding the client accepts (RFC 9110 §12.5.3), or null for none.
 * `br;q=0.5, gzip` picks gzip; `*` covers both; `q=0` refuses one.
 */
export function negotiateEncoding(header: string | undefined): Encoding | null {
  if (!header) return null;
  const weights = new Map<string, number>();
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    weights.set(name, Number.isFinite(weight) ? weight : 0);
  }
  const weight = (name: Encoding) => weights.get(name) ?? weights.get("*") ?? 0;
  const best = (["br", "gzip"] as const).filter((name) => weight(name) > 0).sort((a, b) => weight(b) - weight(a))[0];
  return best ?? null;
}

/** True if the client's cached copy (If-None-Match) is this representation. */
function matches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === "*") return true;
  return ifNoneMatch.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

export class WebApp {
  private readonly cache = new Map<string, CachedFile>();
  stats = { requests: 0, notModified: 0, compressed: 0, bytesSent: 0 };

  /** `root` is the build directory; null (or a missing directory) serves a page saying to build it. */
  constructor(private readonly root: string | null) {}

  /** Everything outside /v2/ is the web app. */
  static handles(pathname: string): boolean {
    return pathname !== "/v2" && !pathname.startsWith("/v2/");
  }

  async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    this.stats.requests++;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
      return void res.end("Method not allowed\n");
    }
    const file = await this.resolve(pathname);
    if (file === "bad") return this.plain(req, res, 400, "Bad request\n");
    const cached = file ? await this.load(file).catch(() => null) : null;
    if (!cached) {
      if (!this.root || !(await stat(path.join(this.root, "index.html")).catch(() => null))) {
        return this.plain(req, res, 404, "The web app isn't built yet. Run `npm run build`, or use `npm run dev:web` for the development server.\n");
      }
      return this.plain(req, res, 404, "Not found\n");
    }

    const encoding = cached.compressible ? negotiateEncoding(req.headers["accept-encoding"]) : null;
    const representation = encoding ? await this.encoded(cached, encoding) : cached.identity;
    const immutable = pathname.startsWith("/assets/");
    const headers: Record<string, string | number> = {
      "Content-Type": cached.type,
      ETag: representation.etag,
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Opener-Policy": "same-origin",
    };
    if (cached.compressible) headers.Vary = "Accept-Encoding";
    if (cached.type.startsWith("text/html")) headers["Content-Security-Policy"] = contentSecurityPolicy(req.headers.host);

    if (matches(req.headers["if-none-match"], representation.etag)) {
      this.stats.notModified++;
      res.writeHead(304, headers);
      return void res.end();
    }
    if (encoding) {
      headers["Content-Encoding"] = encoding;
      this.stats.compressed++;
    }
    headers["Content-Length"] = representation.body.length;
    res.writeHead(200, headers);
    if (req.method === "HEAD") return void res.end();
    this.stats.bytesSent += representation.body.length;
    res.end(representation.body);
  }

  /** The file a path names, index.html for app routes, null if none, "bad" for a malformed path. */
  private async resolve(pathname: string): Promise<string | null | "bad"> {
    if (!this.root) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return "bad";
    }
    if (decoded.includes("\0") || decoded.includes("\\")) return "bad";
    const relative = path.posix.normalize(decoded).replace(/^\/+/, "");
    if (relative.startsWith("..")) return "bad";
    const candidate = path.resolve(this.root, relative);
    if (candidate !== this.root && !candidate.startsWith(this.root + path.sep)) return "bad";
    // App routes (/, /chats/abc) have no extension: they all get the app's shell.
    if (!path.posix.extname(relative)) return path.join(this.root, "index.html");
    return candidate;
  }

  private async load(file: string): Promise<CachedFile | null> {
    const info = await stat(file);
    if (!info.isFile()) return null;
    const hit = this.cache.get(file);
    if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit;
    const body = await readFile(file);
    const type = TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    const compressible = body.length >= MIN_COMPRESS_BYTES && /^(text\/|application\/(json|manifest\+json)|image\/svg\+xml)/.test(type);
    const entry: CachedFile = { mtimeMs: info.mtimeMs, size: info.size, type, compressible, identity: { body, etag: etagOf(body) }, encoded: new Map() };
    this.cache.set(file, entry);
    return entry;
  }

  /** Compressed once per file and encoding, then served from memory. */
  private encoded(file: CachedFile, encoding: Encoding): Promise<Representation> {
    let pending = file.encoded.get(encoding);
    if (!pending) {
      const source = file.identity.body;
      pending = (encoding === "br" ? brotli(source, { params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: source.length } }) : gzipAsync(source, { level: 9 })).then(
        (body) => ({ body, etag: etagOf(source, encoding === "br" ? "-br" : "-gz") }),
      );
      file.encoded.set(encoding, pending);
    }
    return pending;
  }

  private plain(req: IncomingMessage, res: ServerResponse, status: number, text: string): void {
    const body = Buffer.from(text);
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": body.length, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : body);
  }
}

/**
 * Scripts, styles, and data connections from this origin only. `connect-src`
 * names the WebSocket URLs explicitly, since older browsers don't count
 * ws:/wss: as 'self'. Inline style attributes are allowed (progress bars);
 * inline scripts aren't.
 */
function contentSecurityPolicy(host: string | undefined): string {
  const safeHost = host && /^[A-Za-z0-9.\-:[\]]+$/.test(host) ? host : "";
  const sockets = safeHost ? ` wss://${safeHost} ws://${safeHost}` : "";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    `connect-src 'self'${sockets}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
