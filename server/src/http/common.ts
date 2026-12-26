/** Pieces shared by the HTTP handlers: errors as JSON, and a few header helpers. */
import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(text); // ignored for HEAD requests: Node sends no body for them
}

/** `Expect: 100-continue` (RFC 9110 §10.1.1): the client waits for "100 Continue" before sending its body. */
export const expectsContinue = (req: IncomingMessage): boolean => (req.headers.expect ?? "").toLowerCase() === "100-continue";

/** The request carries a body (whether or not it has been read yet). */
export const hasBody = (req: IncomingMessage): boolean => Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
