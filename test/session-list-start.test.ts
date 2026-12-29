import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { activityEvents } from "../src/db/schema.js";
import { createMemory } from "../src/models/memory.js";
import { executeSessionListHook } from "../src/hooks/hook-client.js";
import {
  formatMaintenanceBacklogContext,
  formatPendingConfirmationsContext,
  formatSessionStartContext,
  SESSION_START_MAX_CHARS,
} from "../src/hooks/session-hooks.js";
import type { HookResult } from "../src/hooks/hook-types.js";
import { DEFAULT_ENQUEUE_CONFIG, produceSummarizeSessionTasks } from "../src/maintenance/tasks.js";

type Db = ReturnType<typeof initStandaloneDb>;
let dbCounter = 0;
let server: Server | undefined;
function freshDb(): Db {
  const dir = mkdtempSync(join(tmpdir(), "recall-session-list-start-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}
const stop = async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
};

beforeEach(() => { process.env.RECALL_EMBEDDINGS_DISABLED = "true"; });
afterEach(async () => { closeDb(); await stop(); });

describe("a service from before the list", () => {
  /** Enough for a second part, and the address of a service that answers like this. */
  async function secondPart(status: number | null) {
    const db = freshDb();
    for (let i = 0; i < 120; i += 1) createMemory(db, {
      type: "rule", text: `rule ${i} ${"word ".repeat(30)}`, scope: "repo", repo: "owner/widget",
      source: "user_correction", confidence: 0.9, dedupe: false,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });
    server = createServer((_req, res) => { res.writeHead(status ?? 200); res.end(); });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const daemonOrigin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    if (status === null) await stop();
    return await executeSessionListHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget", part: 2 }, { db, daemonOrigin });
  }

  it.each([404, 405])("gives no second part, because it gave no first one: %s", async (status) => {
    expect(await secondPart(status)).not.toHaveProperty("text");
  });

  it("but when no service answers at all, the hook builds the part itself", async () => {
    expect(await secondPart(null)).toMatchObject({ transport: "fallback", text: expect.stringContaining("part 2 of") });
  });
});

describe("the text at the start of a session", () => {
  const start = (listChars: number): HookResult => ({
    event: "session_started", session_id: "s1", repo: "owner/widget", recent_tool_calls: [], transport: "direct",
    injection: { text: "L".repeat(listChars), memories_included: [], history_included: [], token_estimate: 1, as_it_is: true },
    maintenance_backlog: { pending_total: 3, by_kind: { verify_capture: 3 }, sample: [] },
    pending_confirmations: { pending_total: 1, items: [{ id: "a".repeat(36), text: "force-push", scope: "global", repo: null }] },
  });
  const [backlog, risky] = [
    formatMaintenanceBacklogContext(start(1).maintenance_backlog!),
    formatPendingConfirmationsContext(start(1).pending_confirmations!),
  ];

  it("has the list and both notices", () => {
    expect(formatSessionStartContext(start(100))).toBe(["L".repeat(100), backlog, risky].join("\n\n"));
  });

  it("leaves out a notice that does not fit any more, and never cuts one", () => {
    const both = backlog.length + risky.length + 4;
    for (const [left, notices] of [
      [both, [backlog, risky]],
      [both - 1, [backlog]],
      [backlog.length + 2, [backlog]],
      [backlog.length + 1, []],
      [0, []],
    ] as const) {
      const text = formatSessionStartContext(start(SESSION_START_MAX_CHARS - left));
      expect(text.length).toBeLessThanOrEqual(SESSION_START_MAX_CHARS);
      expect(text.split("\n\n").slice(1)).toEqual(notices);
    }
  });

  it("stays below the 10,000 characters at which an agent cuts it", () => {
    expect(formatSessionStartContext(start(9_990 - backlog.length))).not.toContain(backlog);
  });

  it("is empty when there is nothing to say", () => {
    expect(formatSessionStartContext({})).toBe("");
  });
});

describe("giving the list is no work of a session", () => {
  const tasksFor = (work: number) => {
    const db = freshDb();
    const add = (event_type: "query" | "session_event" | "session_end", request: unknown) =>
      db.insert(activityEvents).values({
        id: randomUUID(), session_id: "s1", repo: "owner/widget", path: null, source: "hook", event_type,
        memory_ids: [] as never, request: request as never, result: {} as never, created_at: new Date().toISOString(),
      }).run();
    for (let part = 1; part <= 4; part += 1) add("session_event", { name: "session_list_delivered", part });
    for (let i = 0; i < work; i += 1) add("query", {});
    add("session_end", {});
    return produceSummarizeSessionTasks(db, DEFAULT_ENQUEUE_CONFIG);
  };

  it("so an empty one gets no summary, and one with enough work does", () => {
    const enough = DEFAULT_ENQUEUE_CONFIG.session_min_activity_events - 1;
    expect(tasksFor(0)).toBe(0);
    expect(tasksFor(enough - 1)).toBe(0);
    expect(tasksFor(enough)).toBe(1);
  });
});
