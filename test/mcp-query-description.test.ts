import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { initStandaloneDb } from "../src/db/client.js";
import { createRecallMcpServer } from "../src/mcp/factory.js";

// Read the description agents actually receive from tools/list, so the check
// keeps working wherever the tool's registration lives in the source.
let description = "";
let dataDir = "";

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "recall-mcp-query-description-"));
  const db = initStandaloneDb(join(dataDir, "recall.db"));
  const server = createRecallMcpServer(db);
  const client = new Client({ name: "query-description-test", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  description = tools.find((tool) => tool.name === "query")?.description ?? "";
  await client.close();
  await server.close();
  db.$client.close();
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe("MCP query tool description", () => {
  it("requires retrieval when hook context is absent", () => {
    expect(description).toMatch(/If no relevant Recall context is visible/);
    expect(description).toMatch(/configured hooks are not proof/);
  });

  it("does not revert to the old primary-retrieval phrasing", () => {
    expect(description).not.toMatch(/^Retrieve relevant memories for the current task context/);
  });
});
