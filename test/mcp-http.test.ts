import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { initStandaloneDb } from "../src/db/client.js";
import { activeMcpSessionCount, closeAllMcpSessions, handleRecallMcpHttpRequest, type McpHttpOptions } from "../src/mcp/http.js";
import { listActivityEvents } from "../src/models/activity.js";
import type { RecallDb } from "../src/db/client.js";

let openServer: Server | null = null;

afterEach(async () => {
  await closeAllMcpSessions();
  if (!openServer) return;
  await new Promise<void>((resolve, reject) => {
    openServer!.close((error) => error ? reject(error) : resolve());
  });
  openServer = null;
});

describe("Recall MCP over HTTP", () => {
  it("serves MCP tools over the daemon HTTP transport", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "recall-mcp-http-"));
    const db = initStandaloneDb(join(tempDir, "recall.db"));
    openServer = createServer((req, res) => {
      if (req.url === "/mcp") {
        void handleRecallMcpHttpRequest(req, res, db);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await listen(openServer);

    const address = openServer.address();
    if (!address || typeof address === "string") throw new Error("expected TCP server address");

    const client = new Client({ name: "recall-http-test", version: "1.0.0" }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(client.getServerVersion()).toEqual({ name: "recall", version: "0.5.0" });
      expect(tools.tools.some((tool) => tool.name === "query")).toBe(true);
      expect(tools.tools.some((tool) => tool.name === "capture_correction")).toBe(true);
    } finally {
      await client.close();
    }
  });
});

async function start(options: McpHttpOptions = {}) {
  const db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-mcp-http-")), "recall.db"));
  openServer = createServer((req, res) => {
    if (req.url === "/mcp") { void handleRecallMcpHttpRequest(req, res, db, options); return; }
    res.statusCode = 404; res.end();
  });
  await listen(openServer);
  const address = openServer.address();
  if (!address || typeof address === "string") throw new Error("expected TCP server address");
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  return { db, url };
}

async function connect(url: URL, name: string) {
  const client = new Client({ name, version: "1.0.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(url);
  await client.connect(transport);
  return { client, transport };
}

const sources = (db: RecallDb) => listActivityEvents(db, { event_type: "tool_call" }).map((event) => event.source).sort();

describe("Recall MCP sessions over HTTP", () => {
  it("keeps each chat's client name on its own session, like one stdio process per chat", async () => {
    const { db, url } = await start();
    const codex = await connect(url, "codex");
    const claude = await connect(url, "claude-code");
    try {
      expect(codex.transport.sessionId).toBeTruthy();
      expect(codex.transport.sessionId).not.toBe(claude.transport.sessionId);
      expect(activeMcpSessionCount()).toBe(2);
      await codex.client.callTool({ name: "list", arguments: { repo: "acme/one" } });
      await claude.client.callTool({ name: "list", arguments: { repo: "acme/one" } });
      await codex.client.callTool({ name: "list", arguments: { repo: "acme/one" } });
      expect(sources(db)).toEqual(["mcp:claude-code", "mcp:codex", "mcp:codex"]);
    } finally {
      await codex.client.close(); await claude.client.close();
    }
  });

  it("closes a session on DELETE and answers 404 for unknown sessions", async () => {
    const { url } = await start();
    const chat = await connect(url, "codex");
    const id = chat.transport.sessionId!;
    await chat.transport.terminateSession();
    expect(activeMcpSessionCount()).toBe(0);
    const stale = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": id },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(stale.status).toBe(404);
    await chat.client.close();
  });

  it("rejects a session-less request that is not initialize and keeps nothing", async () => {
    const { url } = await start();
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(400);
    expect((await fetch(url, { method: "GET", headers: { accept: "text/event-stream" } })).status).toBe(400);
    expect(activeMcpSessionCount()).toBe(0);
  });

  it("expires idle sessions and caps how many stay open", async () => {
    let clock = 1_000_000;
    const { url } = await start({ now: () => clock, idleMs: 60_000, maxSessions: 2 });
    const first = await connect(url, "a");
    clock += 10; const second = await connect(url, "b");
    clock += 10; const third = await connect(url, "c");
    expect(activeMcpSessionCount()).toBe(2);
    const lost = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": first.transport.sessionId! },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
    });
    expect(lost.status).toBe(404);
    clock += 120_000; const fourth = await connect(url, "d");
    expect(activeMcpSessionCount()).toBe(1);
    for (const chat of [first, second, third, fourth]) await chat.client.close();
  });
});

function listen(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}
