import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { auditTrail, maintenanceCleanupLog, memories } from "../src/db/schema.js";
import {
  appendEvidence,
  confirmMemory,
  createMemory,
  getMemory,
  reactivateMemory,
  rejectMemory,
} from "../src/models/memory.js";
import { hasNonDurableProvenance, isAgentAuthoredEvidenceContext } from "../src/capture/provenance.js";
import { isAgentAuthoredPrompt } from "../src/capture/agent-authored.js";
import { isNonUserEvidenceContext } from "../src/capture/context.js";
import {
  applyQuarantineNonDurable,
  planQuarantineNonDurableMemories,
  quarantineGeneratedMemories,
} from "../src/maintenance/provenance.js";
import { planRejectFragments } from "../src/maintenance/cleanup-quality.js";
import { revertCleanupRun, runDeterministicCleanup } from "../src/maintenance/cleanup.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";

const timestamp = "2026-12-01T12:00:00.000Z";
const agentContext = "[routed worker] Synthetic fixture: use the sample formatter.";
const ruleText = "Always use the sample formatter for fixture output.";
const openDbs: RecallDb[] = [];
const temporaryDirs: string[] = [];

function freshDb(): RecallDb {
  const directory = mkdtempSync(join(tmpdir(), "recall-quarantine-test-"));
  temporaryDirs.push(directory);
  const db = initStandaloneDb(join(directory, "recall.db"));
  openDbs.push(db);
  return db;
}

function createAgentOnlyRule(db: RecallDb, confidence = 0.95): string {
  return createMemory(db, {
    type: "rule",
    text: ruleText,
    scope: "repo",
    repo: "fixture/quarantine",
    source: "user_correction",
    confidence,
    dedupe: false,
    evidence: [{
      type: "session_correction",
      session: "synthetic-agent-session",
      timestamp,
      context: agentContext,
    }],
  });
}

function cleanupOnly(db: RecallDb) {
  return runDeterministicCleanup(db, { dryRun: false, only: "quarantine_non_durable" });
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

describe("quarantine_non_durable cleanup", () => {
  it("demotes an active agent-only rule, logs it, and plans nothing on the next run", () => {
    const db = freshDb();
    const id = createAgentOnlyRule(db);
    db.update(memories).set({ repetition_count: 4 }).where(eq(memories.id, id)).run();
    const before = getMemory(db, id)!;
    expect(before.status).toBe("active");
    expect(before.auto_inject).toBe(true);
    expect(before.confidence).toBe(0.95);
    expect(before.repetition_count).toBe(4);
    expect(hasNonDurableProvenance(before)).toBe(true);

    const report = cleanupOnly(db);

    expect(report.plan.some((item) => item.kind === "quarantine_non_durable" && item.memory_id === id)).toBe(true);
    expect(report.counts.non_durable_quarantines).toBe(1);
    expect(getMemory(db, id)).toMatchObject({
      status: "candidate",
      auto_inject: false,
      confidence: 0.35,
      repetition_count: 0,
    });
    const log = db.select().from(maintenanceCleanupLog)
      .where(eq(maintenanceCleanupLog.run_id, report.run_id)).all()
      .find((row) => row.action === "quarantine_non_durable" && row.memory_id === id);
    expect(log).toBeDefined();
    expect(log?.before_snapshot).toMatchObject({ status: "active", auto_inject: true, confidence: 0.95, repetition_count: 4 });
    expect(log?.after_snapshot).toMatchObject({ status: "candidate", auto_inject: false, confidence: 0.35, repetition_count: 0 });
    const audit = db.select().from(auditTrail).all()
      .find((row) => row.memory_id === id && row.action === "demoted" && row.actor === "maintenance:provenance");
    expect(audit?.before_snapshot).toContain('"status":"active"');
    expect(audit?.after_snapshot).toContain('"auto_inject":false');

    const second = runDeterministicCleanup(db, { dryRun: true, only: "quarantine_non_durable" });
    expect(second.counts.non_durable_quarantines).toBe(0);
    expect(second.plan).toEqual([]);
  });

  it("never runs as part of a default cleanup run, which is what the daemon tick uses", () => {
    const db = freshDb();
    const id = createAgentOnlyRule(db);
    db.update(memories).set({ repetition_count: 4 }).where(eq(memories.id, id)).run();
    expect(getMemory(db, id)?.status).toBe("active");
    expect(planQuarantineNonDurableMemories(db).map((item) => item.memory_id)).toEqual([id]);

    const report = runDeterministicCleanup(db, { dryRun: false });

    expect(report.counts.non_durable_quarantines).toBe(0);
    expect(report.plan.some((item) => item.kind === "quarantine_non_durable")).toBe(false);
    expect(getMemory(db, id)).toMatchObject({
      status: "active",
      auto_inject: true,
      confidence: 0.95,
      repetition_count: 4,
    });
  });

  it("leaves every field unchanged during a dry run", () => {
    const db = freshDb();
    const id = createAgentOnlyRule(db);
    db.update(memories).set({ repetition_count: 2 }).where(eq(memories.id, id)).run();
    const before = getMemory(db, id)!;
    expect(before.status).toBe("active");
    expect(before.auto_inject).toBe(true);
    expect(before.confidence).toBe(0.95);
    expect(before.repetition_count).toBe(2);

    const report = runDeterministicCleanup(db, { dryRun: true, only: "quarantine_non_durable" });

    expect(report.counts.non_durable_quarantines).toBe(1);
    expect(getMemory(db, id)).toMatchObject({
      status: "active",
      auto_inject: true,
      confidence: 0.95,
      repetition_count: 2,
    });
    expect(db.select().from(maintenanceCleanupLog).all()).toEqual([]);
  });

  it("keeps genuine user evidence, explicit confirmation, reactivation, and user repetition", () => {
    const db = freshDb();

    const mixedId = createAgentOnlyRule(db, 0.55);
    expect(appendEvidence(db, mixedId, {
      type: "session_correction",
      session: "synthetic-user-session",
      timestamp,
      context: "Always use the sample formatter for fixture output.",
    })).toBe(true);

    const confirmedId = createAgentOnlyRule(db, 0.55);
    expect(confirmMemory(db, confirmedId)).toBe(true);

    const reactivatedId = createAgentOnlyRule(db, 0.55);
    expect(rejectMemory(db, reactivatedId, "synthetic-test")).toBe(true);
    expect(reactivateMemory(db, reactivatedId, {
      type: "session_correction",
      session: "synthetic-reactivation-session",
      timestamp,
      context: "Always use the sample formatter for fixture output.",
    })).toBe(true);

    const repeatedId = createAgentOnlyRule(db, 0.55);
    expect(appendEvidence(db, repeatedId, {
      type: "session_correction",
      session: "synthetic-repeat-one",
      timestamp,
      context: "Always use the sample formatter for fixture output.",
    })).toBe(true);
    expect(appendEvidence(db, repeatedId, {
      type: "session_correction",
      session: "synthetic-repeat-two",
      timestamp,
      context: "Use the sample formatter every time fixture output is rendered.",
    })).toBe(true);

    for (const id of [mixedId, confirmedId, reactivatedId, repeatedId]) {
      const memory = getMemory(db, id)!;
      expect(["active", "candidate"]).toContain(memory.status);
      expect(hasNonDurableProvenance(memory)).toBe(false);
    }
    expect(getMemory(db, confirmedId)?.status).toBe("active");
    expect(getMemory(db, reactivatedId)?.status).toBe("candidate");
    expect(getMemory(db, repeatedId)?.evidence.filter((entry) => entry.type === "session_correction")).toHaveLength(3);

    const report = cleanupOnly(db);
    expect(report.counts.non_durable_quarantines).toBe(0);
    expect(report.plan).toEqual([]);
  });

  it("--only filtering runs this action without applying another eligible cleanup", () => {
    const db = freshDb();
    const quarantineId = createAgentOnlyRule(db);
    const fragmentId = createMemory(db, {
      type: "rule",
      text: "Always use the sample formatter or whatever.",
      scope: "repo",
      repo: "fixture/quarantine",
      source: "user_correction",
      confidence: 0.95,
      dedupe: false,
    });
    expect(getMemory(db, quarantineId)?.status).toBe("active");
    expect(getMemory(db, fragmentId)?.status).toBe("active");
    expect(planRejectFragments(db).some((item) => item.memory_id === fragmentId)).toBe(true);

    const report = cleanupOnly(db);

    expect(report.plan.map((item) => item.kind)).toEqual(["quarantine_non_durable"]);
    expect(report.counts.non_durable_quarantines).toBe(1);
    expect(report.counts.fragment_rejections).toBe(0);
    expect(getMemory(db, fragmentId)?.status).toBe("active");
    expect(getMemory(db, quarantineId)?.status).toBe("candidate");
  });

  it("restores the snapshot on revert", () => {
    const db = freshDb();
    const id = createAgentOnlyRule(db);
    db.update(memories).set({ repetition_count: 3 }).where(eq(memories.id, id)).run();
    const before = getMemory(db, id)!;
    expect(before.status).toBe("active");
    expect(before.auto_inject).toBe(true);
    expect(before.confidence).toBe(0.95);

    const report = cleanupOnly(db);
    expect(getMemory(db, id)?.status).toBe("candidate");
    expect(revertCleanupRun(db, report.run_id).reverted).toBe(1);
    expect(getMemory(db, id)).toMatchObject({
      status: "active",
      auto_inject: true,
      confidence: 0.95,
      repetition_count: 3,
    });
    expect(db.select().from(maintenanceCleanupLog)
      .where(eq(maintenanceCleanupLog.run_id, report.run_id)).all()[0]?.reverted).toBe(true);
  });

  it("shares the selected ids with the quarantine-generated CLI function", () => {
    const db = freshDb();
    const activeId = createAgentOnlyRule(db, 0.95);
    const candidateId = createAgentOnlyRule(db, 0.55);
    const active = getMemory(db, activeId)!;
    const candidate = getMemory(db, candidateId)!;
    expect(active.status).toBe("active");
    expect(candidate.status).toBe("candidate");

    const cliIds = quarantineGeneratedMemories(db);
    const actionIds = planQuarantineNonDurableMemories(db).map((item) => item.memory_id);
    const cleanupPlan = runDeterministicCleanup(db, {
      dryRun: true,
      only: "quarantine_non_durable",
    }).plan;
    const cleanupIds = cleanupPlan.flatMap((item) =>
      item.kind === "quarantine_non_durable" ? [item.memory_id] : [],
    );

    expect(cliIds.sort()).toEqual([activeId, candidateId].sort());
    expect(actionIds.sort()).toEqual(cliIds);
    expect(cleanupIds.sort()).toEqual(cliIds);
    expect(getMemory(db, activeId)?.status).toBe("active");
    expect(getMemory(db, candidateId)?.status).toBe("candidate");
  });

  it("re-reads eligibility before applying a previously planned item", () => {
    const db = freshDb();
    const id = createAgentOnlyRule(db);
    const plan = planQuarantineNonDurableMemories(db).find((item) => item.memory_id === id)!;
    expect(getMemory(db, id)?.status).toBe("active");
    expect(plan).toBeDefined();
    expect(confirmMemory(db, id)).toBe(true);

    expect(applyQuarantineNonDurable(db, plan, { runId: "synthetic-run-id" })).toBe(false);
    expect(getMemory(db, id)?.status).toBe("active");
    expect(db.select().from(maintenanceCleanupLog).all()).toEqual([]);
  });

  it("never selects a UMP source record with either command", () => {
    const db = freshDb();
    const id = createMemory(db, {
      type: "rule",
      text: "Production hosting is the sample provider.",
      scope: "repo",
      repo: "fixture/quarantine",
      source: "user_correction",
      confidence: 0.95,
      dedupe: false,
      capture_context: { ump_record: null as never },
      evidence: [{ type: "session_correction", session: "synthetic-agent-session", timestamp, context: agentContext }],
    });
    const before = getMemory(db, id)!;
    expect(before.status).toBe("active");
    expect(hasNonDurableProvenance(before)).toBe(true);

    expect(planQuarantineNonDurableMemories(db, "misattributed")).toEqual([]);
    expect(planQuarantineNonDurableMemories(db, "all")).toEqual([]);
    expect(quarantineGeneratedMemories(db, true)).toEqual([]);
    expect(cleanupOnly(db).counts.non_durable_quarantines).toBe(0);
    expect(getMemory(db, id)).toMatchObject({ status: "active", confidence: 0.95 });
  });

  it("leaves imported memories and confirmed fixed-reply rules to quarantine-generated", () => {
    const db = freshDb();
    const importedId = createMemory(db, {
      type: "gotcha",
      text: "The sample exporter needs the fixture flag to be set first.",
      scope: "repo",
      repo: "fixture/quarantine",
      source: "tool_outcome",
      confidence: 0.4,
      dedupe: false,
      evidence: [{
        type: "session_correction",
        session: "synthetic-import",
        timestamp,
        context: "<agent-response> synthetic import of a fixture note",
      }],
    });
    const fixedReplyId = createMemory(db, {
      type: "rule",
      text: 'Always reply exactly "ACK_READY".',
      scope: "repo",
      repo: "fixture/quarantine",
      source: "user_correction",
      confidence: 0.55,
      dedupe: false,
    });
    expect(confirmMemory(db, fixedReplyId)).toBe(true);
    const imported = getMemory(db, importedId)!;
    const fixedReply = getMemory(db, fixedReplyId)!;
    expect(imported.status).toBe("candidate");
    expect(fixedReply.status).toBe("active");
    expect(hasNonDurableProvenance(imported)).toBe(true);
    expect(hasNonDurableProvenance(fixedReply)).toBe(true);

    const report = runDeterministicCleanup(db, { dryRun: false, only: "quarantine_non_durable" });

    expect(report.plan).toEqual([]);
    expect(getMemory(db, importedId)).toMatchObject({ status: "candidate", confidence: 0.4 });
    expect(getMemory(db, fixedReplyId)?.status).toBe("active");
    expect(planQuarantineNonDurableMemories(db, "all").map((item) => item.memory_id).sort())
      .toEqual([importedId, fixedReplyId].sort());
  });

  it("keeps transient rows within reach of quarantine-generated only", () => {
    const db = freshDb();
    const id = createMemory(db, {
      type: "rule",
      text: "Always use the sample formatter for transient fixture output.",
      scope: "repo",
      repo: "fixture/quarantine",
      source: "user_correction",
      confidence: 0.1,
      dedupe: false,
      evidence: [{
        type: "session_correction",
        session: "synthetic-generated-session",
        timestamp,
        context: "<system-reminder> synthetic generated note",
      }],
    });
    expect(getMemory(db, id)?.status).toBe("transient");

    expect(planQuarantineNonDurableMemories(db, "misattributed")).toEqual([]);
    expect(quarantineGeneratedMemories(db)).toEqual([id]);
  });

  it("keeps a rule whose stored handoff still carries the user's message", () => {
    const db = freshDb();
    const handoff = (tail: string) => `Context handoff (summary): synthetic history of an earlier thread.${tail}`;
    const create = (context: string) => createMemory(db, {
      type: "rule",
      text: ruleText,
      scope: "repo",
      repo: "fixture/quarantine",
      source: "user_correction",
      confidence: 0.95,
      dedupe: false,
      evidence: [{ type: "session_correction", session: "synthetic-handoff-session", timestamp, context }],
    });
    const withUserMessageId = create(handoff("\n\nUser message:\nAlways use the sample formatter for fixture output."));
    const truncatedId = create(handoff(" The stored context ends before any user message."));
    expect(getMemory(db, withUserMessageId)?.status).toBe("active");
    expect(getMemory(db, truncatedId)?.status).toBe("active");

    expect(hasNonDurableProvenance(getMemory(db, withUserMessageId)!)).toBe(false);
    expect(hasNonDurableProvenance(getMemory(db, truncatedId)!)).toBe(true);
    expect(cleanupOnly(db).plan.map((item) => "memory_id" in item ? item.memory_id : null)).toEqual([truncatedId]);
    expect(getMemory(db, withUserMessageId)).toMatchObject({ status: "active", auto_inject: true });
  });

  it("judges stored handoffs conservatively", () => {
    const body = "Context handoff (summary): synthetic history of an earlier thread.";
    const separator = "\n\nUser message:\n";
    const rule = "Always use the sample formatter for fixture output.";

    // No user message survived, or the only one is itself agent-written.
    expect(isAgentAuthoredEvidenceContext(body)).toBe(true);
    expect(isAgentAuthoredEvidenceContext(`${body}${separator}`)).toBe(true);
    expect(isAgentAuthoredEvidenceContext(`${body}${separator}[routed worker] Do this task yourself.`)).toBe(true);
    expect(isAgentAuthoredEvidenceContext(`${body}${separator}<system-reminder> synthetic note`)).toBe(true);
    // A user message survived, or the separators are ambiguous: keep the rule.
    expect(isAgentAuthoredEvidenceContext(`${body}${separator}${rule}`)).toBe(false);
    expect(isAgentAuthoredEvidenceContext(`${body}${separator}${rule}${separator}${rule}`)).toBe(false);
    expect(isNonUserEvidenceContext(`${body}${separator}${rule}`)).toBe(false);
    expect(isNonUserEvidenceContext(body)).toBe(true);
  });

  it("does not disown a stored rule because its prompt reads like a delegation brief", () => {
    const db = freshDb();
    const context = "Do the work yourself. Do not start subagents. Always use the sample formatter for fixture output.";
    expect(isAgentAuthoredPrompt(context)).toBe(true);
    expect(isAgentAuthoredEvidenceContext(context)).toBe(false);
    const id = createMemory(db, {
      type: "rule",
      text: ruleText,
      scope: "repo",
      repo: "fixture/quarantine",
      source: "user_correction",
      confidence: 0.95,
      dedupe: false,
      evidence: [{ type: "session_correction", session: "synthetic-brief-session", timestamp, context }],
    });
    expect(getMemory(db, id)?.status).toBe("active");

    expect(hasNonDurableProvenance(getMemory(db, id)!)).toBe(false);
    expect(cleanupOnly(db).plan).toEqual([]);
    expect(quarantineGeneratedMemories(db, true)).toEqual([]);
    expect(getMemory(db, id)).toMatchObject({ status: "active", auto_inject: true });
  });

  it("does not let dedupe merge a durable copy into one that cannot be injected", () => {
    const db = freshDb();
    const agentOnlyId = createAgentOnlyRule(db);
    db.update(memories).set({ injection_count: 9 }).where(eq(memories.id, agentOnlyId)).run();
    const confirmedId = createAgentOnlyRule(db, 0.55);
    expect(confirmMemory(db, confirmedId)).toBe(true);
    expect(getMemory(db, agentOnlyId)).toMatchObject({ status: "active", injection_count: 9 });
    expect(getMemory(db, confirmedId)).toMatchObject({ status: "active", injection_count: 0 });
    expect(hasNonDurableProvenance(getMemory(db, agentOnlyId)!)).toBe(true);
    expect(hasNonDurableProvenance(getMemory(db, confirmedId)!)).toBe(false);

    const report = runDeterministicCleanup(db, { dryRun: false, only: "dedupe_exact_merge" });

    expect(report.plan).toEqual([]);
    expect(getMemory(db, confirmedId)?.status).toBe("active");
    expect(getMemory(db, agentOnlyId)?.status).toBe("active");
  });

  it("still merges duplicates when the survivor has durable provenance", () => {
    const db = freshDb();
    const confirmedId = createAgentOnlyRule(db);
    expect(confirmMemory(db, confirmedId)).toBe(true);
    db.update(memories).set({ injection_count: 9 }).where(eq(memories.id, confirmedId)).run();
    const agentOnlyId = createAgentOnlyRule(db);
    expect(getMemory(db, confirmedId)?.status).toBe("active");
    expect(getMemory(db, agentOnlyId)?.status).toBe("active");

    const report = runDeterministicCleanup(db, { dryRun: false, only: "dedupe_exact_merge" });

    expect(report.plan).toHaveLength(1);
    expect(report.plan[0]).toMatchObject({ winner_id: confirmedId, loser_ids: [agentOnlyId] });
    expect(getMemory(db, confirmedId)?.status).toBe("active");
    expect(getMemory(db, agentOnlyId)?.status).toBe("rejected");
  });
});
