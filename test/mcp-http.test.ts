import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { initStandaloneDb } from "../src/db/client.js";
import { handleRecallMcpHttpRequest } from "../src/mcp/http.js";
import { createMemory } from "../src/models/memory.js";

let openServer: Server | null = null;

afterEach(async () => {
  vi.unstubAllEnvs();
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

  it("returns only a meaningfully matching memory through the query transport", async () => {
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    const tempDir = mkdtempSync(join(tmpdir(), "recall-mcp-http-query-"));
    const db = initStandaloneDb(join(tempDir, "recall.db"));
    const repo = "fixture/mcp-query";
    createMemory(db, {
      repo, type: "command", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Run pnpm lockfile migration.",
    });
    createMemory(db, {
      repo, type: "rule", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Use pnpm for release scripts.",
    });
    openServer = createServer((req, res) => {
      if (req.url === "/mcp") return void handleRecallMcpHttpRequest(req, res, db);
      res.statusCode = 404;
      res.end();
    });
    await listen(openServer);
    const address = openServer.address();
    if (!address || typeof address === "string") throw new Error("expected TCP server address");
    const client = new Client({ name: "recall-http-query-test", version: "1.0.0" }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
    try {
      const result = await client.callTool({
        name: "query",
        arguments: { repo, session_id: "mcp-query", query_text: "pnpm lockfile migration" },
      });
      const text = result.content.find((content) => content.type === "text")?.text ?? "";
      expect(text).toContain("Run pnpm lockfile migration.");
      expect(text).not.toContain("Use pnpm for release scripts.");
    } finally {
      await client.close();
    }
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
