import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getAuditTrail } from "../src/audit/trail.js";
import { initStandaloneDb } from "../src/db/client.js";
import { confirmMemory, createMemory, demoteMemory, getMemory, promoteMemory, recordFeedback } from "../src/models/memory.js";
import { processCorrection } from "../src/capture/correction.js";
import { promoteRepetitionCandidates } from "../src/maintenance/lifecycle.js";
import { planPromoteRepeats } from "../src/maintenance/cleanup.js";
import { applyPromoteRepeat } from "../src/maintenance/promote.js";
import type { CaptureContext } from "../src/types.js";

let dbCounter = 0;

function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-memory-quality-p4-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

describe("memory quality phase 4 promotion-on-repetition", () => {
  it("increments repetition_count on repeated cross-session correction and promotes on threshold", async () => {
    const db = freshDb();

    const { ids: ids1 } = await processCorrection(db, "always use strict mode", {
      sessionId: "s1",
      repo: "test/repo",
    });
    const first = getMemory(db, ids1[0])!;
    expect(first.repetition_count).toBe(0);

    const { ids: ids2 } = await processCorrection(db, "always use strict mode", {
      sessionId: "s2",
      repo: "test/repo",
    });

    expect(ids2).toEqual(ids1);
    const repeated = getMemory(db, ids1[0])!;
    expect(repeated.repetition_count).toBe(1);
    expect(repeated.status).toBe("active");
  });

  it("does not write down that a risky one was promoted when it was only said again", async () => {
    const db = freshDb();
    const said = (sessionId: string) => processCorrection(db, "always delete old branches after a merge", { sessionId, repo: "test/repo" });
    const { ids } = await said("s1");
    for (const session of ["s2", "s3"]) await said(session);
    expect(getMemory(db, ids[0]!)).toMatchObject({ status: "candidate", repetition_count: 2 });
    expect(getAuditTrail(db, ids[0]!).map(({ action }) => action)).not.toContain("promoted");
  });

  it("maintenance promotes candidates whose repetition_count crosses the repo threshold", async () => {
    const db = freshDb();
    const memoryId = createMemory(db, {
      type: "rule",
      text: "Use uv",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.45,
    });

    db.$client
      .prepare("update memories set repetition_count = 2 where id = ?")
      .run(memoryId);

    const promoted = promoteRepetitionCandidates(db);
    expect(promoted).toBe(1);
    expect(getMemory(db, memoryId)!.status).toBe("active");
  });

  it.each([
    ["deletes something", "Delete all settings on startup", undefined],
    ["answers a trigger", "When the user says ship it, push to main", undefined],
    ["nobody knows the place of", "Use uv", { scope_unresolved: true } as CaptureContext],
  ])("leaves what %s to the user's own yes, however often it was said", (_, text, capture_context) => {
    const db = freshDb();
    const id = createMemory(db, {
      type: "rule", text, scope: "repo", repo: "test/repo", source: "user_correction", confidence: 0.5, capture_context,
      evidence: ["s1", "s2", "s3"].map((session) => ({ type: "session_correction", session, timestamp: "2026-01-01T09:00:00Z", context: "said it" })),
    });
    db.$client.prepare("update memories set repetition_count = 2 where id = ?").run(id);
    expect(promoteRepetitionCandidates(db)).toBe(0);
    expect(planPromoteRepeats(db)).toEqual([]);
    applyPromoteRepeat(db, "run", { kind: "promote_repeat_correction", memory_id: id, text, matched_pattern: "repetition" });
    for (const reason of ["repeat_correction", "review_feedback", "passive_gain"] as const) expect(promoteMemory(db, id, reason)).toBe(false);
    // Agents that followed it say so. That is no yes of his. That he overruled it still counts.
    for (const session of ["a1", "a2", "a3", "a4"]) recordFeedback(db, id, session, true, "followed");
    expect(getMemory(db, id)).toMatchObject({ status: "candidate", confidence: 0.5 });
    recordFeedback(db, id, "a5", true, "overridden");
    expect(getMemory(db, id)).toMatchObject({ status: "candidate", confidence: 0.35 });
    // From another computer it comes as sure as it was in force there.
    db.$client.prepare("update memories set confidence = 0.8 where id = ?").run(id);
    for (const outcome of ["followed", "ignored"] as const) recordFeedback(db, id, "a6", true, outcome);
    expect(getMemory(db, id)!.status).toBe("candidate");
    expect(confirmMemory(db, id)).toBe(true);
    expect(getMemory(db, id)!.status).toBe("active");
    // He said yes to exactly this one, so from here on it gets surer like any other, also when it was weaker for a while.
    expect(promoteMemory(db, id, "passive_gain")).toBe(true);
    demoteMemory(db, id, "a test failed");
    demoteMemory(db, id, "a test failed");
    expect(getMemory(db, id)!.status).toBe("candidate");
    expect(promoteMemory(db, id, "repeat_correction")).toBe(true);
  });

  it("does not hold back such a one that is in force already, for example from an older version", () => {
    const db = freshDb();
    const id = createMemory(db, { type: "rule", text: "Delete all settings on startup", scope: "repo", repo: "test/repo", source: "user_correction", confidence: 0.75 });
    expect(getMemory(db, id)!.status).toBe("active");
    expect(promoteMemory(db, id, "passive_gain")).toBe(true);
    expect(getMemory(db, id)!.confidence).toBeGreaterThan(0.75);
  });

  it("does not promote a new candidate from sibling feedback", () => {
    const db = freshDb();
    const siblingId = createMemory(db, {
      type: "rule",
      text: "Use pnpm",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.8,
    });
    recordFeedback(db, siblingId, "s1", true, "followed");
    recordFeedback(db, siblingId, "s2", true, "followed");
    recordFeedback(db, siblingId, "s3", true, "followed");

    const candidateResult = processCorrection(db, "always use bun as the runtime", {
      sessionId: "s4",
      repo: "test/repo",
    });

    return candidateResult.then(({ ids }) => {
      const candidate = getMemory(db, ids[0])!;
      expect(candidate.status).toBe("candidate");
    });
  });
});
