import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { createMemory } from "../src/models/memory.js";
import { listInjectedMemoryIdsForSession } from "../src/models/memory-injections.js";
import { memoriesGivenInSession } from "../src/models/session-list-delivery.js";
import {
  formatInjectionContext,
  handleSessionListHook,
  handleSessionStartHook,
} from "../src/cli/hook.js";
import { resolveSessionListMode as resolveMode } from "../src/compiler/session-list.js";

let dbCounter = 0;
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "recall-session-list-hooks-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

function addActive(db: ReturnType<typeof freshDb>, text: string, repo = "owner/widget") {
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo,
    source: "user_correction", confidence: 0.9, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "user explicitly confirmed" }], dedupe: false,
  });
}

beforeEach(() => {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  delete process.env.RECALL_HOOK_INJECT_CONTEXT;
  delete process.env.RECALL_SESSION_LIST;
});
afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  delete process.env.RECALL_SESSION_LIST;
  delete process.env.RECALL_HOOK_INJECT_CONTEXT;
});

describe("session list hooks", () => {
  it("does not mark memories left out of compact startup as already delivered", async () => {
    vi.stubEnv("RECALL_SESSION_LIST_COMPACT", "true");
    const db = freshDb();
    const all = Array.from({ length: 200 }, (_, i) => addActive(db, `rule ${i} ${"word ".repeat(30)}`));
    const req = { session_id: "compact", agent: "codex", repo: "owner/widget" };
    const first = await handleSessionStartHook(req, { db });
    const shown = new Set(first.injection!.memories_included);
    for (const part of [2, 3, 4]) {
      const response = await handleSessionListHook({ ...req, part }, { db });
      for (const id of response.memory_ids ?? []) shown.add(id);
    }
    const given = memoriesGivenInSession(db, req.session_id);
    expect(given).toEqual(shown);
    expect(given.size).toBeGreaterThan(0);
    expect(given.size).toBeLessThanOrEqual(120);
    expect(all.filter((id) => !given.has(id)).length).toBeGreaterThanOrEqual(80);
  });

  it("session-start gives part 1 and writes down that it was given", async () => {
    const db = freshDb();
    const id = addActive(db, "first rule");
    const result = await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget" }, { db });
    expect(result.injection).toBeDefined();
    expect(result.injection!.text).toContain("first rule");
    // Its own heading stands above it, and nothing is put in front of that.
    expect(formatInjectionContext(result.injection!)).toBe(result.injection!.text);
    expect([...memoriesGivenInSession(db, "s1")]).toEqual([id]);
    expect(listInjectedMemoryIdsForSession(db, "s1").size).toBe(0);
  });

  it("session-list gives only the requested part and records it", async () => {
    const db = freshDb();
    for (let i = 0; i < 120; i += 1) addActive(db, `rule ${i} ${"word ".repeat(30)}`);
    const started = await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget" }, { db });
    expect(started.injection!.text).toContain("part 1 of");
    const part2 = await handleSessionListHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget", part: 2 }, { db });
    expect(part2.text).toContain("part 2 of");
    expect(part2.text).not.toContain("part 1 of");
    expect(part2.memory_ids!.length).toBeGreaterThan(0);
    const given = memoriesGivenInSession(db, "s1");
    expect(part2.memory_ids!.every((id) => given.has(id))).toBe(true);
    const part3 = await handleSessionListHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget", part: 3 }, { db });
    expect(part3.text).toContain("part 3 of");
  });

  it("--part 3 when there are only two parts prints nothing", async () => {
    const db = freshDb();
    for (let i = 0; i < 60; i += 1) addActive(db, `rule ${i} ${"word ".repeat(30)}`);
    const result = await handleSessionListHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget", part: 3 }, { db });
    expect(result.text).toBeUndefined();
    expect(result.memory_ids).toBeUndefined();
  });

  it("gives the first part only with the start of the session", async () => {
    const db = freshDb();
    addActive(db, "first rule");
    const result = await handleSessionListHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget", part: 1 }, { db });
    expect(result.text).toBeUndefined();
    expect(memoriesGivenInSession(db, "s1").size).toBe(0);
  });

  it("gives no part at all when the hooks shall give nothing", async () => {
    const db = freshDb();
    for (let i = 0; i < 120; i += 1) addActive(db, `rule ${i} ${"word ".repeat(30)}`);
    process.env.RECALL_HOOK_INJECT_CONTEXT = "false";
    const at = { session_id: "s1", agent: "claude-code", repo: "owner/widget" };
    expect((await handleSessionStartHook(at, { db })).injection).toBeUndefined();
    expect((await handleSessionListHook({ ...at, part: 2 }, { db })).text).toBeUndefined();
  });

  it("resume gives nothing when the list was already given in the session", async () => {
    const db = freshDb();
    addActive(db, "resume rule");
    await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget" }, { db });
    const resumed = await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget", source: "resume" }, { db });
    expect(resumed.injection).toBeUndefined();
  });

  it("resume in another project gives the list of that one, once", async () => {
    const db = freshDb();
    addActive(db, "rule of the widget");
    addActive(db, "rule of the gadget", "owner/gadget");
    const session = { session_id: "s1", agent: "claude-code", source: "resume" };
    await handleSessionStartHook({ ...session, repo: "owner/widget", source: "startup" }, { db });
    const there = await handleSessionStartHook({ ...session, repo: "owner/gadget" }, { db });
    expect(there.injection?.text).toContain("rule of the gadget");
    for (const repo of ["owner/gadget", "owner/widget"])
      expect((await handleSessionStartHook({ ...session, repo }, { db })).injection).toBeUndefined();
  });

  // The agent asks for all parts at the same moment, so one must not hold back another.
  it("resume gives every part that this session does not have yet", async () => {
    const db = freshDb();
    for (let i = 0; i < 120; i += 1) addActive(db, `rule ${i} ${"word ".repeat(30)}`);
    const session = { session_id: "old", agent: "claude-code", repo: "owner/widget", source: "resume" };
    expect((await handleSessionStartHook(session, { db })).injection?.text).toContain("part 1 of");
    for (const part of [2, 3]) {
      expect((await handleSessionListHook({ ...session, part }, { db })).text).toContain(`part ${part} of`);
      expect((await handleSessionListHook({ ...session, part }, { db })).text).toBeUndefined();
    }
  });

  it("clear and compact give the whole list again", async () => {
    const db = freshDb();
    addActive(db, "again rule");
    const first = await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget" }, { db });
    expect(first.injection!.text).toContain("again rule");
    for (const source of ["clear", "compact"]) {
      const again = await handleSessionStartHook(
        { session_id: "s1", agent: "claude-code", repo: "owner/widget", source }, { db });
      expect(again.injection!.text).toContain("again rule");
    }
  });

  it("a repo without any memory prints nothing", async () => {
    const db = freshDb();
    const started = await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/empty" }, { db });
    expect(started.injection).toBeUndefined();
    const part = await handleSessionListHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/empty", part: 2 }, { db });
    expect(part.text).toBeUndefined();
  });

  it("off gives the old pack and confirmed hides waiting memories", async () => {
    const db = freshDb();
    addActive(db, "confirmed hook rule");
    createMemory(db, {
      type: "rule", text: "waiting hook rule", scope: "repo", repo: "owner/widget",
      source: "user_correction", confidence: 0.5, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }], dedupe: false,
    });
    process.env.RECALL_SESSION_LIST = "off";
    const off = await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget" }, { db });
    expect(off.injection!.text).toContain("confirmed hook rule");
    expect(off.injection!.text).not.toContain("waiting hook rule");

    process.env.RECALL_SESSION_LIST = "confirmed";
    const confirmed = await handleSessionStartHook(
      { session_id: "s2", agent: "claude-code", repo: "owner/widget" }, { db });
    expect(confirmed.injection!.text).toContain("confirmed hook rule");
    expect(confirmed.injection!.text).not.toContain("waiting hook rule");
  });

  it("an unknown setting counts as all and is named once in the log", () => {
    const warnings: string[] = [];
    expect(resolveMode("bogus", (m) => warnings.push(m))).toBe("all");
    expect(resolveMode("bogus", (m) => warnings.push(m))).toBe("all");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("bogus");
    expect(resolveMode(undefined)).toBe("all");
    expect(resolveMode("confirmed")).toBe("confirmed");
    expect(resolveMode("off")).toBe("off");
  });
});
