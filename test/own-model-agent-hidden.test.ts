import { afterEach, describe, expect, it } from "vitest";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { enqueueExtractRulesFromPrompt, insertTaskIdempotent, peekAgentTasks, peekTasks } from "../src/maintenance/tasks.js";
import { registerMaintenanceTools } from "../src/mcp/tools/maintenance.js";
import { handleSessionStartHook } from "../src/cli/hook.js";
import type { RecallDb } from "../src/db/client.js";
import { keepEnv } from "./helpers/own-server.js";

// What the user typed is for the background service only. No agent sees it.

keepEnv();

afterEach(() => {
  closeDb();
});

function freshDb(): RecallDb {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  return initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-own-hidden-")), "hidden.db"));
}

function seed(db: RecallDb) {
  enqueueExtractRulesFromPrompt(db, { prompt_id: "prompt:hidden:1", raw_prompt: "we use pnpm here", repo: "test/repo", path: null, agent: null, session_id: "s1", queued_for: "own" });
  insertTaskIdempotent(db, { kind: "summarize_history", target: "s1", repo: "test/repo", payload: {} });
}

function mcpTools(db: RecallDb) {
  const handlers = new Map<string, (args: Record<string, unknown>, extra: unknown) => Promise<any>>();
  registerMaintenanceTools({
    db,
    tool: (name, _description, _schema, handler) => { handlers.set(name, handler); },
    mcpSource: () => ({}) as any,
  });
  return {
    call: (name: string, args: Record<string, unknown>) => handlers.get(name)!(args, {}),
  };
}

describe("own model tasks are hidden from agents", () => {
  it("peekAgentTasks never lists the kind, even when asked by name or without a filter", () => {
    const db = freshDb();
    seed(db);
    expect(peekAgentTasks(db).map((t) => t.kind)).toEqual(["summarize_history"]);
    expect(peekAgentTasks(db, { kinds: ["extract_rules_from_prompt"] })).toEqual([]);
    // The background service's own view still sees it.
    expect(peekTasks(db, { kinds: ["extract_rules_from_prompt"] })).toHaveLength(1);
  });

  it("shows an unmarked task of the same kind as before", () => {
    const db = freshDb();
    enqueueExtractRulesFromPrompt(db, { prompt_id: "prompt:visible:1", raw_prompt: "we use pnpm here", repo: "test/repo", path: null, agent: null, session_id: "s1" });
    expect(peekAgentTasks(db).map((t) => t.kind)).toEqual(["extract_rules_from_prompt"]);
    expect(peekAgentTasks(db, { kinds: ["extract_rules_from_prompt"] })).toHaveLength(1);
  });

  it("maintenance_peek shows no such task, with or without a kinds filter", async () => {
    const db = freshDb();
    seed(db);
    const { call } = mcpTools(db);
    const all = JSON.parse((await call("maintenance_peek", {})).content[0].text);
    expect(all.tasks.map((t: { kind: string }) => t.kind)).toEqual(["summarize_history"]);
    const some = JSON.parse((await call("maintenance_peek", { kinds: ["verify_capture", "summarize_history"] })).content[0].text);
    expect(some.tasks.map((t: { kind: string }) => t.kind)).toEqual(["summarize_history"]);
  });

  it("maintenance_claim treats such a task as not found and hands out nothing", async () => {
    const db = freshDb();
    seed(db);
    const hidden = peekTasks(db, { kinds: ["extract_rules_from_prompt"] })[0].id;
    const { call } = mcpTools(db);
    const refused = await call("maintenance_claim", { task_id: hidden, agent: "codex" });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0].text)).toEqual({ error: "not-found", task_id: hidden });
    expect(peekTasks(db, { kinds: ["extract_rules_from_prompt"] })[0].id).toBe(hidden);
  });

  it("maintenance_claim hands out an unmarked task as before", async () => {
    const db = freshDb();
    const id = enqueueExtractRulesFromPrompt(db, { prompt_id: "prompt:claim:1", raw_prompt: "we use pnpm here", repo: "test/repo", path: null, agent: null, session_id: "s1" })!;
    const { call } = mcpTools(db);
    const claimed = await call("maintenance_claim", { task_id: id, agent: "codex" });
    expect(claimed.isError).toBeUndefined();
    expect(JSON.parse(claimed.content[0].text).task.id).toBe(id);
  });

  it("the session start backlog does not count such tasks", async () => {
    process.env.RECALL_MAINTENANCE_SURFACE_ON_START = "true";
    const db = freshDb();
    seed(db);
    const result = await handleSessionStartHook({ session_id: "sess-1", agent: "claude-code", repo: "test/repo" }, { db });
    expect(result.maintenance_backlog?.pending_total).toBe(1);
    expect(result.maintenance_backlog?.by_kind).toEqual({ summarize_history: 1 });
    delete process.env.RECALL_MAINTENANCE_SURFACE_ON_START;
  });
});
