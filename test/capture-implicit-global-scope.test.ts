import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import {
  confirmMemory,
  createMemory,
  getMemory,
  incrementMemoryRepetition,
  queryMemories,
} from "../src/models/memory.js";
import { processCorrection } from "../src/capture/correction.js";
import { qualityReasons } from "../src/maintenance/cleanup.js";
import { evaluatePromotionCandidates, planPromotions } from "../src/maintenance/promote.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";
import { applyExtractRulesFromPrompt } from "../src/maintenance/appliers.js";
import type { MaintenanceTask } from "../src/types.js";

function extractTask(sessionId: string, more: object = {}): MaintenanceTask {
  const now = new Date().toISOString();
  return {
    id: `task-${sessionId}`,
    kind: "extract_rules_from_prompt",
    status: "submitted",
    priority: 14,
    repo: null,
    target_key: `prompt:${sessionId}`,
    payload: { repo: null, path: null, session_id: sessionId, raw_prompt: "x", ...more },
    result: null,
    failure_reason: null,
    claimed_by: "test",
    claimed_at: now,
    claim_expires_at: null,
    submitted_at: now,
    completed_at: null,
    created_at: now,
    attempts: 1,
    max_attempts: 3,
  };
}

// A correction said in a session with no repo context used to fall through
// to scope "repo" with repo=null, which createMemory silently rewrote to
// "global". A project-specific rule ("always use pnpm in widgets") then
// became an active global rule after a few repeats. These tests pin the
// capture-layer fix: resolve the repo from the text when it names a known
// repo, otherwise store global but flag the scope as unresolved and keep the
// row out of every automatic promotion path.

let counter = 0;
function freshDb(): RecallDb {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-implicit-global-"));
  return initStandaloneDb(join(dir, `test-${counter++}.db`));
}

afterEach(async () => {
  await flushEmbeddingJobs();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
});

/** `recall repos` derives known repos from memories.repo; seed one row. */
function registerRepo(db: RecallDb, repo: string): void {
  createMemory(db, {
    type: "rule",
    text: `Baseline seeded rule for ${repo}.`,
    scope: "repo",
    repo,
    source: "repo_scan",
    confidence: 0.5,
  });
}

describe("correction capture without repo context", () => {
  it("stores a correction naming a known repo against that repo", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    registerRepo(db, "acme/gadgets");

    const { ids } = await processCorrection(db, "Always run pnpm build in acme/widgets.", {
      sessionId: "s1",
    });
    expect(ids).toHaveLength(1);
    const mem = getMemory(db, ids[0]);
    expect(mem?.repo).toBe("acme/widgets");
    expect(mem?.scope).toBe("repo");
    expect(mem?.capture_context?.scope_unresolved).toBeUndefined();
  });

  it("resolves a unique short name used as a repo name", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    registerRepo(db, "acme/gadgets");

    const { ids } = await processCorrection(db, "Always run pnpm builds in the widgets repo.", {
      sessionId: "s1",
    });
    const mem = getMemory(db, ids[0]);
    expect(mem?.repo).toBe("acme/widgets");
    expect(mem?.capture_context?.scope_unresolved).toBeUndefined();
  });

  it("does not resolve a repo from a path or a backticked tool name", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    registerRepo(db, "acme/shotgrab");
    registerRepo(db, "acme/docs");

    for (const text of [
      "Never write scratch files under Projects/widgets/tmp, even from another repository.",
      "Always capture screenshots with `shotgrab`.",
      "Always keep docs/README.md short.",
    ]) {
      const { ids } = await processCorrection(db, text, { sessionId: `s-${text.length}` });
      const mem = getMemory(db, ids[0]);
      expect(mem?.repo, text).toBeNull();
      expect(mem?.scope, text).toBe("global");
    }
  });

  it("flags only on signals in the correction text, not in the previous turn or tools", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");

    for (const [i, prev] of [
      "I'll go ahead and commit.",
      "Updated src/index.ts and ran pnpm test.",
    ].entries()) {
      const { ids } = await processCorrection(db, "Never add emojis to commit messages.", {
        sessionId: `prev-${i}`,
        prev_assistant_turn: prev,
        recent_tool_calls: [{ name: "Edit", path: "src/index.ts" }],
      });
      const mem = getMemory(db, ids[0]);
      expect(mem?.scope).toBe("global");
      expect(mem?.capture_context?.scope_unresolved, prev).toBeUndefined();
    }

    const { ids } = await processCorrection(db, "Don't go ahead and push without asking.", {
      sessionId: "go-ahead",
    });
    expect(getMemory(db, ids[0])?.capture_context?.scope_unresolved).toBeUndefined();
  });

  it("keeps a team-wide rule team-scoped", async () => {
    const db = freshDb();
    const { ids } = await processCorrection(db, "Team-wide, always squash merge pull requests.", {
      sessionId: "team",
    });
    const mem = getMemory(db, ids[0]);
    expect(mem?.scope).toBe("team");
    expect(mem?.capture_context?.scope_unresolved).toBeUndefined();
  });

  it("keeps a plain preference global when it only uses a repo name as an ordinary word", async () => {
    const db = freshDb();
    registerRepo(db, "acme/agent");
    registerRepo(db, "acme/gadgets");

    const { ids } = await processCorrection(db, "Never let the agent add emojis to commit messages.", {
      sessionId: "s1",
    });
    const mem = getMemory(db, ids[0]);
    expect(mem?.repo).toBeNull();
    expect(mem?.scope).toBe("global");
  });

  it("does not guess when the short name is shared by several known repos", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    registerRepo(db, "acme/gadgets");
    registerRepo(db, "tools/widgets");

    const { ids } = await processCorrection(db, "Always run pnpm builds in the widgets repo.", {
      sessionId: "s1",
    });
    const mem = getMemory(db, ids[0]);
    expect(mem?.repo).toBeNull();
    expect(mem?.scope).toBe("global");
    expect(mem?.capture_context?.scope_unresolved).toBe(true);
  });

  it("flags a repo-specific signal that matches no known repo and blocks auto-promotion", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    registerRepo(db, "acme/gadgets");
    const text = "Always use pnpm for installs.";
    // An agent name makes the shared capture context non-null, so the
    // duplicate path really rewrites capture_context and must preserve the
    // unresolved-scope flag through that rewrite.
    const { ids } = await processCorrection(db, text, { sessionId: "s1", agent: "vitest" });
    const id = ids[0];
    let mem = getMemory(db, id);
    expect(mem?.scope).toBe("global");
    expect(mem?.repo).toBeNull();
    expect(mem?.status).toBe("candidate");
    expect(mem?.capture_context?.scope_unresolved).toBe(true);
    expect(mem?.capture_context?.scope_reason).toContain("framework");
    // Still retrievable as a candidate, as before the fix.
    expect(queryMemories(db, { status: "candidate" }).some((m) => m.id === id)).toBe(true);

    // Repeats in distinct sessions accumulate evidence but never promote.
    await processCorrection(db, text, { sessionId: "s2", agent: "vitest" });
    await processCorrection(db, text, { sessionId: "s3", agent: "vitest" });
    mem = getMemory(db, id);
    expect(mem?.status).toBe("candidate");
    expect(mem?.repetition_count).toBeGreaterThanOrEqual(2);
    // Repeating a flagged memory must not erase the flag.
    expect(mem?.capture_context?.scope_unresolved).toBe(true);

    // Control: an unflagged candidate with the same repetition does plan.
    const controlId = createMemory(db, {
      type: "rule",
      text: "Always run the contract suite before release tags.",
      scope: "global",
      source: "user_correction",
      confidence: 0.45,
    });
    incrementMemoryRepetition(db, controlId);
    incrementMemoryRepetition(db, controlId);

    const plans = planPromotions(db, { fragmentReasons: qualityReasons });
    expect(plans.some((p) => p.memory_id === controlId)).toBe(true);
    expect(plans.find((p) => p.memory_id === id)).toBeUndefined();

    const flaggedEvaluation = evaluatePromotionCandidates(db, {
      fragmentReasons: qualityReasons,
    }).find((e) => e.memory_id === id);
    expect(flaggedEvaluation?.decision).toBe("suppressed");
    expect(flaggedEvaluation?.explanation).toContain("suppressed_due_to_scope_unresolved");

    // An explicit confirm still promotes it.
    expect(confirmMemory(db, id)).toBe(true);
    expect(getMemory(db, id)?.status).toBe("active");
  });

  it("keeps a plain preference global, unflagged, and repeat-promotable", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    registerRepo(db, "acme/gadgets");
    const text = "Never add emojis to commit messages.";

    const { ids } = await processCorrection(db, text, { sessionId: "s1" });
    const id = ids[0];
    let mem = getMemory(db, id);
    expect(mem?.scope).toBe("global");
    expect(mem?.repo).toBeNull();
    expect(mem?.status).toBe("candidate");
    expect(mem?.capture_context?.scope_unresolved).toBeUndefined();

    // Repeating it in another session promotes it, exactly as before.
    await processCorrection(db, text, { sessionId: "s2" });
    mem = getMemory(db, id);
    expect(mem?.status).toBe("active");
  });

  it("respects an explicit global marker even when the text names a known repo", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    registerRepo(db, "acme/gadgets");

    const { ids } = await processCorrection(db, "Always use pnpm everywhere in widgets.", {
      sessionId: "s1",
    });
    const mem = getMemory(db, ids[0]);
    expect(mem?.scope).toBe("global");
    expect(mem?.repo).toBeNull();
    expect(mem?.capture_context?.scope_unresolved).toBeUndefined();
  });

  it("leaves captures that already carry a repo unchanged", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    registerRepo(db, "acme/gadgets");

    const { ids } = await processCorrection(db, "Always use pnpm for installs.", {
      sessionId: "s1",
      repo: "acme/gadgets",
    });
    const mem = getMemory(db, ids[0]);
    expect(mem?.repo).toBe("acme/gadgets");
    expect(mem?.scope).toBe("repo");
    expect(mem?.capture_context?.scope_unresolved).toBeUndefined();
    expect(mem?.capture_context?.repo).toBe("acme/gadgets");
  });

  it("applies the same decision on the LLM capture path and keeps the flag through reinforcement", async () => {
    const db = freshDb();
    registerRepo(db, "acme/widgets");
    const rule = {
      text: "Always use pnpm for installs, never npm.",
      type: "rule" as const,
      scope: "repo" as const,
      path_scope: null,
      confidence: 0.95,
    };

    const { ids } = await processCorrection(db, rule.text, { sessionId: "s1", prev_assistant_turn: "Which one shall I use?" });
    expect(getMemory(db, ids[0])?.capture_context?.scope_unresolved).toBe(true);

    // About one of the later messages more is known than about the first one, and about the others less.
    for (const [session, more] of [["s2", {}], ["s3", { agent: "codex", path: "src/a.ts" }], ["s4", {}]] as const) {
      applyExtractRulesFromPrompt(db, extractTask(session, more), { rules: [rule] });
    }
    const after = getMemory(db, ids[0]);
    expect(after?.status).toBe("candidate");
    expect(after?.capture_context?.scope_unresolved).toBe(true);

    applyExtractRulesFromPrompt(db, extractTask("s5"), {
      rules: [{ ...rule, text: "Always run vitest with coverage in the widgets repo." }],
    });
    const resolved = queryMemories(db, { repo: "acme/widgets" })
      .find((memory) => memory.text.startsWith("Always run vitest"));
    expect(resolved?.repo).toBe("acme/widgets");

    // Said in a project for all of them, it holds in each one from then on.
    applyExtractRulesFromPrompt(db, extractTask("s6", { repo: "acme/widgets" }), { rules: [{ ...rule, scope: "global" }] });
    expect(getMemory(db, ids[0])).toMatchObject({ status: "active", repo: null, text: rule.text });
    expect(getMemory(db, ids[0])!.capture_context).not.toHaveProperty("scope_unresolved");
  });
});
