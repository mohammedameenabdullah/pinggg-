/**
 * Cross-origin requests (the Fetch standard's CORS protocol), for the Android
 * app. The web app is served by the relay itself, so its requests are
 * same-origin and never need this. The Android app's pages are packed inside
 * the app and have an origin of their own (https://localhost), so its browser
 * engine asks the relay's permission before letting them read an answer:
 *
 * - Every answer to a listed origin says so in Access-Control-Allow-Origin, and
 *   names the headers scripts may read beyond the few that are always allowed
 *   (tus keeps its state in headers).
 * - Anything a plain HTML form couldn't have sent (PATCH, an Authorization
 *   header, a JSON body) is preceded by a preflight: OPTIONS with
 *   Access-Control-Request-Method. Answered here, before any route sees it.
 *
 * An origin that isn't listed gets no headers, and its browser hides the
 * answer. That's all CORS does: it protects people using browsers, not the
 * relay, so every endpoint still checks its own credentials. None of them uses
 * cookies, so Access-Control-Allow-Credentials is never sent.
 *
 * WebSocket has no CORS: the handshake is allowed from any origin, and AUTH
 * needs the device's key.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

const EXPOSED = ["Location", "Upload-Offset", "Upload-Length", "Upload-Expires", "Tus-Resumable", "Content-Range", "Accept-Ranges", "ETag", "Retry-After"].join(", ");
const ALLOWED = ["Authorization", "Content-Type", "Range", "If-Range", "Tus-Resumable", "Upload-Length", "Upload-Offset", "Upload-Metadata", "Upload-Checksum"].join(", ");
const METHODS = "GET, HEAD, POST, PATCH, DELETE";
/** How long a browser may reuse a preflight's answer. Chrome's own limit is 2 hours. */
const MAX_AGE_SECONDS = 7_200;

/** Adds the CORS headers. True if the request was a preflight and has been answered. */
export function cors(req: IncomingMessage, res: ServerResponse, origins: readonly string[]): boolean {
  res.setHeader("Vary", "Origin"); // a cache mustn't give one origin the answer meant for another
  const origin = req.headers.origin;
  if (!origin || !origins.includes(origin)) return false;
  res.setHeader("Access-Control-Allow-Origin", origin);
  if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
    res.writeHead(204, { "Access-Control-Allow-Methods": METHODS, "Access-Control-Allow-Headers": ALLOWED, "Access-Control-Max-Age": MAX_AGE_SECONDS });
    res.end();
    return true;
  }
  res.setHeader("Access-Control-Expose-Headers", EXPOSED);
  return false;
}
