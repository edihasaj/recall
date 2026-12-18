import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb } from "../src/db/client.js";
import { createRecallMcpServer } from "../src/mcp/factory.js";

// Codex kills an MCP client whose `initialize` reply takes longer than its
// 30 s startup timeout, and initDb() can wait on SQLite behind the daemon.
// The stdio server must therefore handshake and list tools without opening
// the database, and only pay for initDb() on the first real tool call.
describe("lazy MCP database startup", () => {
  let savedDataDir: string | undefined;
  let dataDir: string;

  beforeEach(() => {
    savedDataDir = process.env.RECALL_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), "recall-lazy-mcp-"));
    process.env.RECALL_DATA_DIR = dataDir;
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    closeDb();
  });

  afterEach(() => {
    closeDb();
    if (savedDataDir === undefined) delete process.env.RECALL_DATA_DIR;
    else process.env.RECALL_DATA_DIR = savedDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("handshakes and lists tools without creating recall.db, then opens it on the first tool call", async () => {
    const server = createRecallMcpServer();
    const client = new Client({ name: "lazy-startup-test", version: "1.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      // client.connect performs the `initialize` handshake.
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const tools = (await client.listTools()).tools;
      expect(tools.length).toBeGreaterThan(0);
      expect(existsSync(join(dataDir, "recall.db"))).toBe(false);

      const result = await client.callTool({
        name: "temporal_query",
        arguments: { repo: "owner/lazy", subject: "production", predicate: "hosting" },
      });
      expect((result as { isError?: boolean }).isError).toBeUndefined();
      expect(existsSync(join(dataDir, "recall.db"))).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
