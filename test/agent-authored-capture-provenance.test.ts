import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import {
  appendEvidence,
  confirmMemory,
  createMemory,
  getMemory,
  reactivateMemory,
  rejectMemory,
} from "../src/models/memory.js";
import {
  hasNonDurableProvenance,
  hasOnlyAgentAuthoredEvidence,
  hasOnlyGeneratedEvidence,
} from "../src/capture/provenance.js";
import { processReviewFeedback } from "../src/capture/correction.js";
import { runDeterministicCleanup } from "../src/maintenance/cleanup.js";
import { collectPromotionEvidence } from "../src/maintenance/promotion-score.js";
import { quarantineGeneratedMemories } from "../src/maintenance/provenance.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";

const repo = "fixture/sample-project";
const rule = "Always use the sample renderer for rendering requests.";
const timestamp = "2026-12-01T12:00:00.000Z";
const routedBrief = `[routed worker] You are a routed worker (run fixture, depth 1, role implementer). Do this task yourself.\n${rule}`;
const openDbs: RecallDb[] = [];
const temporaryDirs: string[] = [];

function freshDb(): RecallDb {
  const directory = mkdtempSync(join("/tmp", "recall-agent-provenance-"));
  temporaryDirs.push(directory);
  const db = initStandaloneDb(join(directory, "recall.db"));
  openDbs.push(db);
  return db;
}

function createRule(db: RecallDb, context: string, confidence = 0.6, session = "synthetic-session"): string {
  return createMemory(db, {
    type: "rule",
    text: rule,
    scope: "repo",
    repo,
    source: "user_correction",
    confidence,
    dedupe: false,
    evidence: [{ type: "session_correction", session, timestamp, context }],
  });
}

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", "true");
});

afterEach(async () => {
  await flushEmbeddingJobs();
  for (const db of openDbs.splice(0)) db.$client.close();
  for (const directory of temporaryDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("agent-authored evidence provenance", () => {
  it("treats a mixture of generated, agent-written, task-limited, and fixed-reply evidence as non-durable", () => {
    const db = freshDb();
    const id = createRule(db, routedBrief);
    appendEvidence(db, id, {
      type: "session_correction", session: "generated-session", timestamp,
      context: "<system>synthetic generated instruction</system>",
    });
    appendEvidence(db, id, {
      type: "session_correction", session: "task-session", timestamp,
      context: "For the current task, use the sample renderer.",
    });
    appendEvidence(db, id, {
      type: "review_feedback", reported_by_user: true, reviewer: "fixture-reviewer", timestamp,
      context: "Always reply exactly 'fixture-token'.",
    });

    const memory = getMemory(db, id)!;
    expect(hasOnlyGeneratedEvidence(memory)).toBe(false);
    expect(hasOnlyAgentAuthoredEvidence(memory)).toBe(false);
    expect(hasNonDurableProvenance(memory)).toBe(true);
  });

  it("keeps a same-session user correction beside an agent or generated entry", () => {
    const db = freshDb();
    for (const [index, context] of [
      routedBrief,
      "<system>synthetic generated instruction</system>",
    ].entries()) {
      const session = `same-session-${index}`;
      const id = createRule(db, context, 0.6, session);
      appendEvidence(db, id, {
        type: "session_correction", session, timestamp,
        context: "Always use the sample renderer for rendering requests.",
      });

      const memory = getMemory(db, id)!;
      expect(memory.evidence).toHaveLength(2);
      expect(memory.evidence.some((entry) => "context" in entry && entry.context === rule)).toBe(true);
      expect(hasNonDurableProvenance(memory)).toBe(false);
    }

    const userId = createRule(db, rule, 0.6, "same-user-session");
    appendEvidence(db, userId, {
      type: "session_correction", session: "same-user-session", timestamp,
      context: "A second user-authored correction in this session.",
    });
    expect(getMemory(db, userId)?.evidence).toHaveLength(1);
  });

  it("does not let one agent entry reject genuine evidence or set the non-user promotion guard", () => {
    const db = freshDb();
    const id = createRule(db, routedBrief, 0.5, "agent-session");
    appendEvidence(db, id, {
      type: "session_correction", session: "human-session", timestamp,
      context: rule,
    });

    const cleanup = runDeterministicCleanup(db, {
      dryRun: false,
      only: "reject_fragment_candidate",
    });
    expect(cleanup.plan.some((item) => "memory_id" in item && item.memory_id === id)).toBe(false);
    expect(getMemory(db, id)?.status).toBe("candidate");

    const promotion = collectPromotionEvidence(db, id)!;
    expect(promotion.guards.non_user_capture).toBe(false);
    expect(promotion.guards.non_durable_provenance).toBe(false);
  });

  it("keeps explicitly confirmed and reactivated rules through deterministic cleanup", () => {
    const db = freshDb();
    const confirmedId = createRule(db, routedBrief, 0.5);
    expect(confirmMemory(db, confirmedId)).toBe(true);
    expect(quarantineGeneratedMemories(db, true)).toEqual([]);
    const confirmedCleanup = runDeterministicCleanup(db, {
      dryRun: false,
      only: "reject_fragment_candidate",
    });
    expect(confirmedCleanup.plan.some((item) => "memory_id" in item && item.memory_id === confirmedId)).toBe(false);
    expect(getMemory(db, confirmedId)?.status).toBe("active");

    const reactivatedId = createRule(db, routedBrief, 0.9, "rejected-session");
    expect(rejectMemory(db, reactivatedId)).toBe(true);
    expect(reactivateMemory(db, reactivatedId, {
      type: "session_correction",
      session: "user-reactivated",
      timestamp,
      context: rule,
    })).toBe(true);
    const reactivatedCleanup = runDeterministicCleanup(db, {
      dryRun: false,
      only: "reject_fragment_candidate",
    });
    expect(reactivatedCleanup.plan.some((item) => "memory_id" in item && item.memory_id === reactivatedId)).toBe(false);
    expect(getMemory(db, reactivatedId)?.status).toBe("candidate");
    expect(hasNonDurableProvenance(getMemory(db, reactivatedId)!)).toBe(false);
  });

  it("does not store agent-authored or generated report_review feedback", async () => {
    const db = freshDb();
    expect(await processReviewFeedback(db, routedBrief, { repo, sessionId: "review-fixture" })).toEqual([]);
    expect(await processReviewFeedback(
      db,
      "<system>synthetic generated review instruction</system>",
      { repo, sessionId: "review-fixture" },
    )).toEqual([]);
    expect(db.select().from(memories).all()).toEqual([]);
  });
});
