import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RecallDb } from "../db/client.js";
import { createRecallMcpServer } from "./factory.js";

/**
 * One daemon serves every agent chat over MCP Streamable HTTP, instead of one
 * stdio `mcp.js` process per chat. Each chat is an MCP session: the server
 * built at `initialize` keeps the client's name, so activity stays tagged
 * `mcp:codex` or `mcp:claude-code` as with the stdio transport.
 */
type RecallMcpServer = ReturnType<typeof createRecallMcpServer>;
interface Session {
  transport: StreamableHTTPServerTransport;
  server: RecallMcpServer;
  lastSeen: number;
}

export interface McpHttpOptions {
  /** A session unused for this long is closed; its client re-initializes. */
  idleMs?: number;
  /** The least recently used session is closed when a new one would exceed this. */
  maxSessions?: number;
  now?: () => number;
}

export const DEFAULT_IDLE_MS = 24 * 60 * 60_000;
export const DEFAULT_MAX_SESSIONS = 256;

const sessions = new Map<string, Session>();

export function activeMcpSessionCount(): number {
  return sessions.size;
}

export async function closeAllMcpSessions(): Promise<void> {
  await Promise.all([...sessions.keys()].map((id) => closeSession(id)));
}

export async function handleRecallMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  db: RecallDb,
  options: McpHttpOptions = {},
) {
  const now = options.now ?? Date.now;
  const header = req.headers["mcp-session-id"];
  const sessionId = Array.isArray(header) ? header[0] : header;

  try {
    if (sessionId) {
      const session = sessions.get(sessionId);
      // Spec: an unknown or expired session answers 404 and the client starts a new one.
      if (!session) return sendJsonRpcError(res, 404, -32001, "Session not found");
      session.lastSeen = now();
      await session.transport.handleRequest(req, res);
      return;
    }

    // Only a POST without a session can open one; the transport requires its body to be `initialize`.
    if (req.method !== "POST") {
      return sendJsonRpcError(res, 400, -32000, "Mcp-Session-Id header is required");
    }

    await prune(now(), options);
    const server = createRecallMcpServer(db);
    let opened: string | undefined;
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        opened = id;
        sessions.set(id, { transport, server, lastSeen: now() });
      },
    });
    transport.onclose = () => {
      if (opened && sessions.get(opened)?.transport === transport) sessions.delete(opened);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res);
    // A body that was not `initialize` was rejected by the transport; nothing is kept.
    if (!opened) {
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
  } catch (error) {
    if (!res.headersSent) {
      sendJsonRpcError(
        res,
        500,
        -32603,
        error instanceof Error ? error.message : "Internal server error",
      );
    }
  }
}

async function prune(now: number, options: McpHttpOptions): Promise<void> {
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  const maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
  const expired = [...sessions].filter(([, session]) => now - session.lastSeen >= idleMs).map(([id]) => id);
  await Promise.all(expired.map((id) => closeSession(id)));
  while (sessions.size >= maxSessions) {
    let oldest: string | undefined;
    let oldestSeen = Infinity;
    for (const [id, session] of sessions) {
      if (session.lastSeen < oldestSeen) { oldest = id; oldestSeen = session.lastSeen; }
    }
    if (!oldest) break;
    await closeSession(oldest);
  }
}

async function closeSession(id: string): Promise<void> {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  await session.transport.close().catch(() => {});
  await session.server.close().catch(() => {});
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  }));
}
