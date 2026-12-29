import type { IncomingMessage, ServerResponse } from "node:http";

const LOOPBACK_ADDRESSES = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
  "localhost",
]);

const LOOPBACK_HOSTS = new Set([
  "127.0.0.1",
  "[::1]",
  "::1",
  "localhost",
]);

export function isLoopbackAddress(address: string | undefined): boolean {
  return LOOPBACK_ADDRESSES.has(address ?? "");
}

export function isAllowedBrowserOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The name a client asked for has to be this machine. A web page can point its
 * own domain at 127.0.0.1 (DNS rebinding); the browser then treats the daemon as
 * that page's server and sends no Origin with a GET, so only Host tells it apart.
 */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined) return false;
  const match = /^(\[[^\]]*\]|[^:]*)(?::\d{1,5})?$/.exec(host);
  return match !== null && LOOPBACK_HOSTS.has(match[1].toLowerCase());
}

/** A request from this machine, for this machine, and not on behalf of a page from elsewhere. */
export function isTrustedLocalRequest(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  return isLoopbackAddress(req.socket.remoteAddress)
    && isLoopbackHostHeader(host)
    && (origin === undefined || isAllowedBrowserOrigin(origin));
}

/**
 * The daemon is a privileged, single-user API. Non-browser local clients do
 * not send Origin; browser clients must come from the loopback WebUI.
 */
export function authorizeLocalRequest(
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (!isTrustedLocalRequest(req)) {
    deny(res);
    return false;
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, MCP-Protocol-Version, MCP-Session-Id, Last-Event-ID",
    );
  }

  return true;
}

function deny(res: ServerResponse): void {
  res.statusCode = 403;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ error: "local request required" }));
}
