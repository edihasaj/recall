import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { initStandaloneDb, RECALL_DB_USER_VERSION } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { createActivityEvent } from "../src/models/activity.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import type { EvidenceEntry } from "../src/types.js";

const REPO = "owner/widget";
const said = (session: string): EvidenceEntry =>
  ({ type: "session_correction", session, timestamp: "2026-01-01T00:00:00.000Z", context: "use uv" });
const report = (session: string) => ({ ...said(session), reported_by_agent: true });
const failed = (session: string): EvidenceEntry =>
  ({ type: "tool_outcome", session, command: "pip install", exit_code: 1, timestamp: "2026-01-01T00:00:00.000Z" });

let path: string;
let db: ReturnType<typeof initStandaloneDb>;
beforeEach(() => {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  delete process.env.RECALL_SESSION_LIST;
  path = join(mkdtempSync(join(tmpdir(), "recall-who-said-it-")), "test.db");
  db = initStandaloneDb(path);
});
afterEach(() => { db.$client.close(); });

const add = (text: string, evidence: EvidenceEntry[], over = {}) => createMemory(db, {
  type: "rule", text, scope: "repo", repo: REPO, source: "user_correction", confidence: 0.5, dedupe: false, evidence, ...over,
});
const saved = (source: "mcp:claude-code" | "hook:claude-code", session_id: string, ...memory_ids: string[]) =>
  createActivityEvent(db, { session_id, repo: REPO, source, event_type: "correction", memory_ids, request: {}, result: {} });

const ofTeam = (id: string) => db.update(memories).set({ team_id: "team" }).where(eq(memories.id, id)).run();

/** Opens the store as the first start of this version does. */
function update() {
  db.$client.exec("delete from __drizzle_migrations where created_at >= 1798500600000"); // 0015_who_said_it and later
  db.$client.exec("drop table finished_work"); // 0016_finished_work
  db.$client.pragma(`user_version = ${RECALL_DB_USER_VERSION - 1}`);
  db.$client.close();
  db = initStandaloneDb(path);
}

it("knows an agent's report from before it had a sign by the record of who sent it", () => {
  const reported = add("use uv", [said("s1")]);
  const his = add("use pnpm", [said("s1")]);
  const both = add("use vitest", [said("s1"), said("s2"), failed("s1")]);
  const unknown = add("use ruff", [said("s3")]);
  saved("mcp:claude-code", "s1", reported, his, both);
  saved("hook:claude-code", "s1", his);
  saved("hook:claude-code", "s2", both);
  const other = getMemory(db, his)!;
  update();
  expect(getMemory(db, reported)!.evidence).toEqual([report("s1")]);
  expect(getMemory(db, both)!.evidence).toEqual([report("s1"), said("s2"), failed("s1")]);
  expect(getMemory(db, his)).toEqual(other);
  expect(getMemory(db, unknown)!.evidence).toEqual([said("s3")]);
});

it("gives what was typed into the App Store edition its entry", () => {
  const typed = add("use uv", [], { confidence: 1 });
  const others = [
    add("use ruff", []),
    add("use black", [], { confidence: 1, capture_context: { ump_kind: "rule" } }),
    add("use mypy", [], { confidence: 1, source: "repo_scan" }),
  ];
  const sure = add("use hatch", [said("s1")], { confidence: 1 });
  const teammates = add("use poetry", [], { confidence: 1 });
  ofTeam(teammates);
  update();
  const { created_at } = db.select().from(memories).where(eq(memories.id, typed)).get()!;
  expect(getMemory(db, typed)!.evidence).toEqual([{ type: "session_correction", session: "app", timestamp: created_at, context: "use uv" }]);
  expect([...others, teammates].map((id) => getMemory(db, id)!.evidence)).toEqual([[], [], [], []]);
  expect(getMemory(db, sure)!.evidence).toEqual([said("s1")]);
  expect(buildSessionList(db, { repo: REPO }).parts[0]!.text).toMatch(/or confirmed:\n\S+ \S+ use uv\n\nSaid once.*\n\S+ \S+ use hatch$/);
});

it("takes what came from a team as a report", () => {
  const theirs = add("use uv", [said("s1"), failed("s1")]);
  const his = add("use pnpm", [said("s1")]);
  ofTeam(theirs);
  update();
  expect(getMemory(db, theirs)!.evidence).toEqual([report("s1"), failed("s1")]);
  expect(getMemory(db, his)!.evidence).toEqual([said("s1")]);
});
