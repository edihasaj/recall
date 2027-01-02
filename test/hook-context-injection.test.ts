import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { createMemory } from "../src/models/memory.js";
import {
  formatInjectionContext,
  handlePromptHook,
  handleSessionStartHook,
} from "../src/cli/hook.js";
import { createHistorySnippet } from "../src/history/snippets.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";

let dbCounter = 0;
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "recall-hook-inject-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

beforeEach(() => {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  delete process.env.RECALL_HOOK_INJECT_CONTEXT;
  delete process.env.RECALL_HOOK_INJECT_PROMPT;
  delete process.env.RECALL_HOOK_INJECT_STYLE;
  delete process.env.RECALL_SESSION_LIST;
});

afterEach(async () => {
  await flushEmbeddingJobs();
  vi.restoreAllMocks();
  delete process.env.RECALL_EMBEDDING_DIMS;
  delete process.env.RECALL_EMBEDDING_VERSION;
  closeDb();
});

describe("hook context injection", () => {
  it("handlePromptHook stays silent by default when hybrid can't score the prompt", async () => {
    // With embeddings disabled (as in these tests) hybrid retrieval cannot
    // rank memories against the prompt, so the prompt path returns nothing
    // — by design, since the previous fallback-to-full-compile behavior
    // produced per-turn noise. Real per-prompt enablement requires
    // embeddings to be on; that's covered by the integration tests.
    const db = freshDb();
    createMemory(db, {
      type: "rule",
      text: "always use uv, never pip in this repo",
      scope: "repo",
      repo: "edihasaj/recall",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    const result = await handlePromptHook(
      {
        session_id: "sess-1",
        repo: "edihasaj/recall",
        text: "how do I add a dependency",
        agent: "claude-code",
      },
      { db },
    );

    expect(result.injection).toBeUndefined();
  });

  it("retrieves review rules from intent before a long attached PR body", async () => {
    const db = freshDb();

    createMemory(db, {
      type: "rule",
      text: "Never mention internal verification infrastructure in a Dayshape PR review.",
      scope: "repo",
      repo: "dayshape/dayshape",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });
    createMemory(db, {
      type: "review_pattern",
      text: "During a PR review, verify the change against the linked ticket acceptance criteria.",
      scope: "repo",
      repo: "dayshape/dayshape",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    const prompt = [
      "let's do a review of DEVO-29447 https://github.com/dayshape/dayshape/pull/7001",
      "",
      "## Pull request description",
      "This change updates filtered schedule availability and the reporting pipeline.",
      ...Array.from(
        { length: 40 },
        (_, index) => `Implementation detail ${index}: adjusted query joins, fixtures, and generated snapshots.`,
      ),
    ].join("\n");

    const result = await handlePromptHook(
      {
        session_id: "sess-long-pr-review",
        repo: "dayshape/dayshape",
        text: prompt,
        agent: "codex",
      },
      { db },
    );

    expect(result.injection?.text).toContain("Never mention internal verification infrastructure");
    expect(result.injection?.text).toContain("verify the change against the linked ticket");
  });

  it("handlePromptHook respects RECALL_HOOK_INJECT_PROMPT=false opt-out", async () => {
    const db = freshDb();
    createMemory(db, {
      type: "rule",
      text: "always use uv, never pip in this repo",
      scope: "repo",
      repo: "edihasaj/recall",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    process.env.RECALL_HOOK_INJECT_PROMPT = "false";
    const result = await handlePromptHook(
      {
        session_id: "sess-optout",
        repo: "edihasaj/recall",
        text: "how do I add a dependency",
        agent: "claude-code",
      },
      { db },
    );

    expect(result.injection).toBeUndefined();
  });

  it("handlePromptHook omits injection by default when repo has no active memories", async () => {
    const db = freshDb();
    const result = await handlePromptHook(
      {
        session_id: "sess-1",
        repo: "edihasaj/empty-repo",
        text: "hello",
        agent: "claude-code",
      },
      { db },
    );
    expect(result.injection).toBeUndefined();
  });

  it("injects a review rule for a short request followed by attached PR metadata", async () => {
    const db = freshDb();
    createMemory(db, {
      type: "rule",
      text: "Always validate review fixes with relevant unit tests and affected evals",
      scope: "repo",
      repo: "dayshape/dayshape",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    const result = await handlePromptHook(
      {
        session_id: "sess-pr-review",
        repo: "dayshape/dayshape",
        text: `let's do a review of DEVO-29447 https://github.com/dayshape/dayshape/pull/7001

GitHub PR #7001: DEVO-29447: changes to materialization and added tests
Base: beta-develop

## What's Changed?

${"Economic materialization details. ".repeat(100)}`,
        agent: "codex",
      },
      { db },
    );

    expect(result.injection?.text).toContain("Always validate review fixes");
  });

  it("handleSessionStartHook still returns injection for repo with memories", async () => {
    const db = freshDb();
    createMemory(db, {
      type: "command",
      text: "pnpm test runs vitest",
      scope: "repo",
      repo: "edihasaj/recall",
      source: "user_correction",
      confidence: 0.85,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    const result = await handleSessionStartHook(
      {
        session_id: "sess-2",
        agent: "claude-code",
        repo: "edihasaj/recall",
      },
      { db },
    );

    expect(result.injection).toBeDefined();
    expect(result.injection!.text).toContain("pnpm test");
  });

  it("brings a line that Recall found by itself with a fitting message, not at the start", async () => {
    const db = freshDb();
    createMemory(db, {
      type: "command",
      text: "pnpm test runs vitest",
      scope: "repo",
      repo: "edihasaj/recall",
      source: "repo_scan",
      confidence: 0.85,
    });
    const session = { session_id: "sess-found", agent: "claude-code", repo: "edihasaj/recall" } as const;

    expect((await handleSessionStartHook(session, { db })).injection).toBeUndefined();
    const asked = await handlePromptHook({ ...session, text: "does pnpm test run vitest here" }, { db });
    expect(asked.injection?.text).toContain("pnpm test runs vitest");
  });

  it("respects RECALL_HOOK_INJECT_CONTEXT=false on session-start", async () => {
    const db = freshDb();
    createMemory(db, {
      type: "rule",
      text: "never commit secrets",
      scope: "repo",
      repo: "edihasaj/recall",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    process.env.RECALL_HOOK_INJECT_CONTEXT = "false";
    const result = await handleSessionStartHook(
      {
        session_id: "sess-3",
        agent: "claude-code",
        repo: "edihasaj/recall",
      },
      { db },
    );
    expect(result.injection).toBeUndefined();
  });

  it("UserPromptSubmit does NOT fall back to a full-repo compile when hybrid is empty", async () => {
    // With embeddings disabled the hybrid path yields no ranked results for a
    // prompt. The collector used to fall through to compileContext (the full
    // repo dump) — that produced re-injection noise on every turn. Now the
    // prompt path just returns undefined so the hook goes silent.
    const db = freshDb();
    createMemory(db, {
      type: "rule",
      text: "use conventional commits",
      scope: "repo",
      repo: "edihasaj/recall",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    const result = await handlePromptHook(
      {
        session_id: "sess-4",
        repo: "edihasaj/recall",
        text: "some unrelated prompt text",
        agent: "claude-code",
      },
      { db },
    );
    expect(result.injection).toBeUndefined();
  });

  it("handleSessionStartHook does fall back to compileContext (first-touch dump)", async () => {
    const db = freshDb();
    createMemory(db, {
      type: "rule",
      text: "use conventional commits",
      scope: "repo",
      repo: "edihasaj/recall",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    const result = await handleSessionStartHook(
      {
        session_id: "sess-4b",
        agent: "claude-code",
        repo: "edihasaj/recall",
      },
      { db },
    );
    expect(result.injection).toBeDefined();
    expect(result.injection!.text).toContain("conventional commits");
  });

  it("handleSessionStartHook skips history-only context to keep startup compact", async () => {
    const db = freshDb();
    createHistorySnippet(db, {
      repo: "edihasaj/recall",
      kind: "decision_summary",
      text: "Repo: edihasaj/recall\nFrequent user decisions:\n- (1) User direction: do phase 3.",
    });

    const result = await handleSessionStartHook(
      {
        session_id: "sess-history",
        agent: "claude-code",
        repo: "edihasaj/recall",
      },
      { db },
    );

    expect(result.injection).toBeUndefined();
  });

  it("handleSessionStartHook limits startup injection to three memory lines with RECALL_SESSION_LIST=off", async () => {
    process.env.RECALL_SESSION_LIST = "off";
    const db = freshDb();
    for (const text of [
      "rule one",
      "rule two",
      "rule three",
      "rule four",
      "test: `vitest run`",
    ]) {
      createMemory(db, {
        type: text.includes("vitest") ? "command" : "rule",
        text,
        scope: "repo",
        repo: "edihasaj/recall",
        source: "user_correction",
        confidence: 0.9,
        evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
      });
    }

    const result = await handleSessionStartHook(
      {
        session_id: "sess-compact",
        agent: "claude-code",
        repo: "edihasaj/recall",
      },
      { db },
    );

    expect(result.injection).toBeDefined();
    expect(result.injection!.text.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(3);
  });

  it("per-session dedup: SessionStart fires once, subsequent opt-in prompt hooks skip if all ids already injected", async () => {
    const db = freshDb();
    createMemory(db, {
      type: "rule",
      text: "always use uv, never pip in this repo",
      scope: "repo",
      repo: "edihasaj/recall",
      source: "user_correction",
      confidence: 0.9,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }],
    });

    const sessionId = "sess-dedup";

    // First-touch SessionStart delivers the memory.
    const started = await handleSessionStartHook(
      { session_id: sessionId, agent: "claude-code", repo: "edihasaj/recall" },
      { db },
    );
    expect(started.injection).toBeDefined();

    // Per-prompt injection is on by default. A prompt that semantically
    // matches the same memory should NOT re-emit it because the session has
    // already seen it — only the session-list reminder comes back.
    const prompted = await handlePromptHook(
      {
        session_id: sessionId,
        repo: "edihasaj/recall",
        text: "how do I add a python dependency with uv",
        agent: "claude-code",
      },
      { db },
    );
    expect(prompted.injection?.memories_included).toEqual([]);
    expect(prompted.injection?.text).toBe(
      "Before you answer: go through all that Recall told you at the start of this session. When a line fits this request, follow it. When a later line says something else, follow the later one. A line about something else changes nothing in your answer, and you leave it unsaid.",
    );
  });
});

describe("formatInjectionContext", () => {
  const surface = {
    text: "# Recall: edihasaj/recall\n\n## Commands\n- dev: tsup --watch\n",
    memories_included: ["a"],
    history_included: [],
    token_estimate: 10,
  };

  it("defaults to minimal style — replaces the verbose repo header with a compact attribution", () => {
    const line = formatInjectionContext(surface);
    expect(line).not.toMatch(/Recall memory for this repo/);
    expect(line).not.toMatch(/# Recall:/);
    // Compact attribution still present so foreign agents can identify the
    // injection as Recall-sourced, not prompt injection content.
    expect(line.startsWith("Recall (edihasaj/recall):")).toBe(true);
    expect(line).toContain("## Commands");
    expect(line).toContain("dev: tsup --watch");
    expect(line.endsWith("\n")).toBe(false);
  });

  it("verbose style keeps the historical prefix + header", () => {
    process.env.RECALL_HOOK_INJECT_STYLE = "verbose";
    const line = formatInjectionContext(surface);
    expect(line).toMatch(/^Recall memory for this repo:/);
    expect(line).toContain("# Recall: edihasaj/recall");
  });
});
