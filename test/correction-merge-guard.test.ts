import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initStandaloneDb } from "../src/db/client.js";
import { createMemory, getMemory, queryMemories } from "../src/models/memory.js";
import { detectCorrections, processCorrection } from "../src/capture/correction.js";
import { mergeConflict } from "../src/capture/merge-guard.js";
import { checkContradiction, listContradictions } from "../src/contradictions/detector.js";
import { polarityFlips } from "../src/contradictions/polarity.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";
import { applyExtractRulesFromPrompt } from "../src/maintenance/appliers.js";
import type { MaintenanceTask } from "../src/types.js";

let counter = 0;
function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-merge-guard-"));
  return initStandaloneDb(join(dir, `test-${counter++}.db`));
}

afterEach(async () => {
  await flushEmbeddingJobs();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
});

// The two statements from the 5 December 2026 report: the older global rule
// excluded edi-aios, the new one makes it the default on one host.
const OLD_RULE =
  "The default GitHub (gh) account on Edi's machines/servers must be edihasaj. If the active gh account is anything else (e.g. edi-aios), switch it back to edihasaj.";
const NEW_RULE =
  "On macbook-work keep edi-aios as the default gh account and use edihasaj only through a repo-local git credential helper in edihasaj-owned repos";

describe("explicit rule capture keeps the whole statement", () => {
  it("keeps a meaningful clause before always/never/must", () => {
    const text =
      "On macbook-work, edi-aios stays the default gh account; never switch the active gh account or export a GitHub token in ~/.profile.";
    const [match] = detectCorrections(text);
    expect(match.text).toContain("On macbook-work");
    expect(match.text).toContain("never switch the active gh account");
  });

  it("keeps the subject of a must-rule", () => {
    const [match] = detectCorrections("The default gh account on Studio must be edihasaj");
    expect(match.text).toBe("The default gh account on Studio must be edihasaj");
  });

  it("still drops filler before the modal", () => {
    const [match] = detectCorrections("please always run tests before pushing");
    expect(match.text).toBe("always run tests before pushing");
  });

  it("stores an explicit capture verbatim instead of the regex rewrite", async () => {
    const db = freshDb();
    const text = "On Windows hosts don't use npm, use pnpm";
    const { ids } = await processCorrection(db, text, {
      sessionId: "cli",
      repo: "test/repo",
      force_semantic_capture: true,
    });
    expect(getMemory(db, ids[0])!.text).toBe("On Windows hosts don't use npm, use pnpm.");
  });
});

describe("dedupe does not merge contradicting rules", () => {
  it("detects the edi-aios polarity flip in the real statements", () => {
    expect(polarityFlips(OLD_RULE, NEW_RULE).map((flip) => flip.term)).toContain("edi-aios");
    const base = {
      id: "00000000-0000-4000-8000-000000000001",
      type: "rule",
      scope: "global",
      repo: null,
      path_scope: null,
      supersedes: null,
    } as const;
    const conflict = mergeConflict({ ...base, text: OLD_RULE } as never, NEW_RULE);
    expect(conflict?.contradiction?.type).toBe("direct_negation");
    expect(
      checkContradiction({ ...base, text: OLD_RULE } as never, { ...base, text: NEW_RULE } as never),
    ).not.toBeNull();
  });

  it("creates a separate candidate and flags the conflict", async () => {
    const db = freshDb();
    const existing = createMemory(db, {
      type: "rule",
      text: "On macbook-work never use edi-aios and keep edihasaj as the default gh account.",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.5,
    });

    const { ids } = await processCorrection(
      db,
      "On macbook-work never use edihasaj and keep edi-aios as the default gh account",
      { sessionId: "cli", repo: "test/repo", force_semantic_capture: true },
    );

    expect(ids).toHaveLength(1);
    expect(ids[0]).not.toBe(existing);
    expect(getMemory(db, existing)!.repetition_count).toBe(0);
    expect(getMemory(db, existing)!.evidence).toHaveLength(0);
    const flagged = listContradictions(db, { resolved: false });
    expect(flagged.some((row) =>
      [row.memory_a_id, row.memory_b_id].sort().join() === [existing, ids[0]].sort().join(),
    )).toBe(true);
  });

  it("still merges a genuine restatement", async () => {
    const db = freshDb();
    const existing = createMemory(db, {
      type: "rule",
      text: "always run tests before pushing",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.5,
    });
    const { ids } = await processCorrection(db, "always run tests before pushing", {
      sessionId: "s2",
      repo: "test/repo",
    });
    expect(ids).toEqual([existing]);
  });
});

describe("LLM-extracted rules use the same merge guard", () => {
  it("does not reinforce the rule a new extraction contradicts", () => {
    const db = freshDb();
    const repo = "test/repo";
    const existing = createMemory(db, {
      type: "rule",
      text: "On macbook-work never use edi-aios and keep edihasaj as the default gh account",
      scope: "repo",
      repo,
      source: "user_correction",
      confidence: 0.5,
    });
    const at = "2026-12-05T00:00:00.000Z";
    const task: MaintenanceTask = {
      id: "task", kind: "extract_rules_from_prompt", status: "submitted", priority: 14,
      repo, target_key: "prompt:test", payload: { repo, raw_prompt: "switch defaults", session_id: "s2" },
      result: null, failure_reason: null, claimed_by: "test", claimed_at: at, claim_expires_at: null,
      submitted_at: at, completed_at: null, created_at: at, attempts: 1, max_attempts: 3,
    };
    applyExtractRulesFromPrompt(db, task, {
      rules: [{
        text: "On macbook-work never use edihasaj and keep edi-aios as the default gh account",
        type: "rule",
        scope: "repo",
        confidence: 0.6,
        durability: "durable",
      }],
    });
    expect(getMemory(db, existing)!.evidence).toHaveLength(0);
    expect(queryMemories(db, { repo })).toHaveLength(2);
    expect(listContradictions(db, { resolved: false })).toHaveLength(1);
  });
});
