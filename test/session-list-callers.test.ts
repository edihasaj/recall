import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { closeDb, initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { registerGovernanceCommands } from "../src/cli/governance.js";
import { registerMemoryCommands } from "../src/cli/memory.js";
import { handleCaptureRoutes } from "../src/daemon/routes/capture.js";
import { handleGovernanceRoutes } from "../src/daemon/routes/governance.js";
import { handleSystemRoutes, type SystemRouteDeps } from "../src/daemon/routes/system.js";
import { insertTaskIdempotent } from "../src/maintenance/tasks.js";
import { handleRecallMcpHttpRequest } from "../src/mcp/http.js";
import { getAuditTrail, rollbackMemory } from "../src/audit/trail.js";
import { confirmMemory, createMemory, getMemory, queryMemories, rejectMemory } from "../src/models/memory.js";

const REPO = "owner/widget";
const distribution = process.env.RECALL_DISTRIBUTION;
let db: RecallDb;
let server: Server | null = null;
let client: Client | null = null;

const listText = () => buildSessionList(db, { repo: REPO }).parts.map(({ text }) => text).join("\n");

beforeEach(() => {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  delete process.env.RECALL_SESSION_LIST;
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-session-list-callers-")), "test.db"));
});

afterEach(async () => {
  await client?.close().catch(() => {});
  await new Promise((done) => (server ? server.close(done) : done(null)));
  client = server = null;
  if (distribution === undefined) delete process.env.RECALL_DISTRIBUTION;
  else process.env.RECALL_DISTRIBUTION = distribution;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeDb();
});

/** The tools as an agent calls them. */
async function call(name: string, args: Record<string, unknown>): Promise<string> {
  if (!client) {
    const own = server = createServer((req, res) => void handleRecallMcpHttpRequest(req, res, db));
    await new Promise<void>((ready) => own.listen(0, "127.0.0.1", ready));
    const { port } = own.address() as { port: number };
    client = new Client({ name: "claude-code", version: "1.0.0" }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  }
  const { content } = await client.callTool({ name, arguments: args });
  return (content as { text: string }[])[0]!.text;
}

describe("who puts a memory on the list", () => {
  it("not the tool that an agent reports with, until he confirms it", async () => {
    await call("capture_correction", { text: "don't use pip, use uv", repo: REPO, session_id: "s1" });
    const [memory] = queryMemories(db, { repo: REPO });
    expect(memory?.evidence).toMatchObject([{ reported_by_agent: true }]);
    expect(listText()).toBe("");
    await call("confirm", { memory_id: memory!.id });
    expect(listText()).toContain("uv");
  });

  it("not the tool that brings a rejected rule back", async () => {
    const id = createMemory(db, {
      type: "rule", text: "use uv", scope: "repo", repo: REPO, source: "user_correction", confidence: 0.5,
    });
    rejectMemory(db, id, "user");
    await call("reactivate", { memory_id: id });
    // The other computers take it back too, though an agent says it.
    expect(getMemory(db, id)).toMatchObject({ status: "candidate", evidence: [{ reported_by_agent: true, brought_back: true }] });
    expect(listText()).toBe("");
  });

  it("nor the one that takes a memory back to what it was, and never to another one", async () => {
    const add = (text: string) => createMemory(db, {
      type: "rule", text, scope: "repo", repo: REPO, source: "user_correction", confidence: 0.5, dedupe: false,
      evidence: [{ type: "session_correction", session: "s1", timestamp: "2026-01-01T00:00:00.000Z", context: text }],
    });
    const [id, other] = [add("use uv"), add("use pnpm")];
    confirmMemory(db, id!);
    rejectMemory(db, id!, "user");
    const [rejection] = getAuditTrail(db, id!).filter(({ action }) => action === "rejected");
    expect(await call("rollback", { memory_id: other, audit_entry_id: rejection!.id })).toContain("failed");
    expect(getMemory(db, other!)!.text).toBe("use pnpm");
    expect(await call("rollback", { memory_id: id, audit_entry_id: rejection!.id })).toContain("successfully");
    const report = { reported_by_agent: true };
    expect(getMemory(db, id!)).toMatchObject({ status: "active", evidence: [report, report, { ...report, brought_back: true }] });
    expect(listText()).not.toContain("use uv");
    // The same for a program that asks the service, and for the command line without a terminal.
    const res = { statusCode: 0, setHeader: () => {}, writeHead: () => res, end: () => {} };
    await handleGovernanceRoutes({
      req: Readable.from([JSON.stringify({ memory_id: id, audit_entry_id: rejection!.id })]) as unknown as IncomingMessage,
      res: res as unknown as ServerResponse, url: new URL("http://recall/audit/rollback"), path: "/audit/rollback", method: "POST", db,
    });
    expect(getAuditTrail(db, id!).filter(({ action }) => action === "rolled_back")).toHaveLength(2);
    expect(listText()).not.toContain("use uv");
    // The user himself gets it back as it was, with his word of today: his other computers know it as thrown out.
    const before = JSON.parse(rejection!.before_snapshot!).evidence;
    expect(rollbackMemory(db, id!, rejection!.id, "cli")).toBe(true);
    expect(getMemory(db, id!)!.evidence).toEqual([...before, expect.objectContaining({ session: "cli", context: "user explicitly confirmed" })]);
    expect(listText()).toMatch(/or confirmed:\n\S+ \S+ use uv$/m);
    // Nothing was thrown out since then, so this one only gives back the old words.
    expect(rollbackMemory(db, id!, rejection!.id, "cli")).toBe(true);
    expect(getMemory(db, id!)!.evidence).toEqual(before);
    // And nothing comes back with a time at which it was thrown out as well.
    const thrownOut = getAuditTrail(db, id!).find(({ action, before_snapshot }) => action === "rolled_back" && JSON.parse(before_snapshot!).status === "rejected")!;
    rejectMemory(db, id!, "user");
    expect(rollbackMemory(db, id!, thrownOut.id, "cli")).toBe(true);
    expect(getMemory(db, id!)).toMatchObject({ status: "rejected", evidence: JSON.parse(thrownOut.before_snapshot!).evidence });
  });

  it("not the tool that an agent finishes a task with", async () => {
    const task_id = insertTaskIdempotent(db, {
      kind: "extract_rules_from_prompt", target: "prompt-1", repo: REPO,
      payload: { prompt_id: "prompt-1", raw_prompt: "always use uv", repo: REPO, session_id: "s1" },
    })!;
    await call("maintenance_claim", { task_id, agent: "claude-code" });
    const rules = [{ text: "Always use uv", type: "rule", scope: "repo", path_scope: null, confidence: 0.9 }];
    expect(await call("maintenance_submit", { task_id, agent: "claude-code", result: { rules } })).toContain("applied");
    expect(queryMemories(db, { repo: REPO })).toHaveLength(1);
    expect(listText()).toBe("");
  });

  it("not a program that sends it to the service", async () => {
    let answer = "";
    const res = { statusCode: 0, setHeader: () => {}, writeHead: () => res, end: (text: string) => { answer = text; } };
    await handleCaptureRoutes({
      req: Readable.from([JSON.stringify({ text: "always use uv, never pip", repo: REPO, session_id: "s1" })]) as unknown as IncomingMessage,
      res: res as unknown as ServerResponse, url: new URL("http://recall/correct"), path: "/correct", method: "POST", db,
    });
    expect(answer).toContain("created");
    expect(queryMemories(db, { repo: REPO })).toMatchObject([{ evidence: [{ reported_by_agent: true }] }]);
    expect(listText()).toBe("");
  });

  it.each([
    [true, "the user in a terminal", ""], [true, "a long text of his", `\n\n${"The shop sells books and toys. ".repeat(70)}`], [false, "a script or an agent", ""],
  ])("the command line: %s for %s", async (isTTY, _, more) => {
    const terminal = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const place = mkdtempSync(join(tmpdir(), "recall-session-list-cli-"));
    vi.stubEnv("RECALL_DATA_DIR", place);
    try {
      const program = new Command();
      registerMemoryCommands(program);
      registerGovernanceCommands(program);
      await program.parseAsync(["node", "recall", "correct", `always use uv, never pip${more}`, "--repo", REPO]);
      closeDb();
      db = initStandaloneDb(join(place, "recall.db"));
      const [memory] = queryMemories(db, { repo: REPO });
      expect(listText().includes("uv")).toBe(isTTY);
      confirmMemory(db, memory!.id);
      rejectMemory(db, memory!.id, "user");
      const [rejection] = getAuditTrail(db, memory!.id).filter(({ action }) => action === "rejected");
      closeDb();
      await program.parseAsync(["node", "recall", "audit", "rollback", memory!.id, rejection!.id]);
      closeDb();
      db = initStandaloneDb(join(place, "recall.db"));
      expect(getMemory(db, memory!.id)!.status).toBe("active");
      expect(listText().includes("uv")).toBe(isTTY);
    } finally {
      if (terminal) Object.defineProperty(process.stdin, "isTTY", terminal);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("but the user himself, when he types it into the app", async () => {
    process.env.RECALL_DISTRIBUTION = "mac-app-store";
    let answer = "";
    const res = { statusCode: 0, end: (text: string) => { answer = text; } };
    const path = "/store/memory";
    await handleSystemRoutes({
      req: Readable.from([JSON.stringify({ text: "  use uv for the dependencies ", repo: REPO })]) as unknown as IncomingMessage,
      res: res as unknown as ServerResponse, url: new URL(`http://recall${path}`), path, method: "POST", db,
    }, {} as SystemRouteDeps);
    expect([res.statusCode, answer]).toEqual([201, expect.stringContaining("id")]);
    expect(listText()).toMatch(/or confirmed:\n\S+ \S+ use uv for the dependencies$/m);
  });
});
