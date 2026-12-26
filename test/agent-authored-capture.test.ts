import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { eq } from "drizzle-orm";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { memoryInjections, memoryValueEvents } from "../src/db/schema.js";
import { agentAuthoredEnvelope, isAgentAuthoredPrompt, userAuthoredPortion } from "../src/capture/agent-authored.js";
import { hasOnlyAgentAuthoredEvidence, hasNonDurableProvenance } from "../src/capture/provenance.js";
import { compileContext, compileContextHybrid } from "../src/compiler/context.js";
import { handlePromptHook } from "../src/hooks/hook-handlers.js";
import { confirmMemory, createMemory, getMemory, promoteMemory, queryMemories } from "../src/models/memory.js";
import { recordMemoryInjections } from "../src/models/memory-injections.js";
import { isNonUserCaptureContext } from "../src/capture/context.js";
import { processCorrection } from "../src/capture/correction-capture.js";
import { redactSensitiveText } from "../src/security/redaction.js";
import { MAX_PROMPT_TEXT_LENGTH } from "../src/hooks/hook-types.js";
import { quarantineGeneratedMemories } from "../src/maintenance/provenance.js";
import { planPromoteRepeats } from "../src/maintenance/cleanup.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";

const repo = "fixture/sample-project";
const rule = "Always use the sample rendering mode.";
const timestamp = "2026-12-01T12:00:00.000Z";
const routedBrief = `[routed worker] You are a routed worker (run 00000000-0000-0000-0000-000000000001, depth 1, role implementer). Do this task yourself.\n${rule}`;

const envelopePrompts = [
  `Delegated task node:delegated-task:item%3A42 (Update sample rendering) in child thread thread:delegated-task:child-42 [completed]:\n${rule}`,
  `Delegated task "Review the sample renderer (verifier)" [completed] in child thread thread:delegated-task:child-42 (\u20264947):\n${rule}`,
  `Update on pull request #42 (https://github.com/fixture/sample-project/pull/42), which T3 Code is watching for you:\n- 1 new comment:\n  - reviewer: ${rule}`,
  routedBrief,
  `[T3 Code: the agent in T3 thread "thread:sample-42" sent this message, not the user.]\n${rule}`,
  `[T3 Code: the agent in T3 thread "thread:sample-43" on linked environment "environment:sample" sent this message, not the user.]\n${rule}`,
  `[T3 Code: scheduled task "task:sample" sent this prompt, not the user typing in this chat.]\n${rule}`,
  `[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n${rule}`,
  `Worktree: /synthetic/project\nWork only there.\n${rule}`,
];

const handoff = (portion: string, history = "Earlier history.") => [
  "Context handoff (full_thread_summary):",
  "Provider context handoff. Thread: thread:sample-42.",
  history,
  "",
  "User message:",
  portion,
].join("\n");

const openDbs: RecallDb[] = [];
const temporaryDirs: string[] = [];

function freshDb(): RecallDb {
  const directory = mkdtempSync(join("/tmp", "recall-agent-capture-"));
  temporaryDirs.push(directory);
  const db = initStandaloneDb(join(directory, "recall.db"));
  openDbs.push(db);
  return db;
}

function createRule(db: RecallDb, text: string, context: string, confidence = 0.9): string {
  return createMemory(db, {
    type: "rule",
    text,
    scope: "repo",
    repo,
    source: "user_correction",
    confidence,
    evidence: [{ type: "session_correction", session: "synthetic-session", timestamp, context }],
  });
}

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", "true");
  vi.stubEnv("RECALL_HOOK_INJECT_PROMPT", "true");
});

afterEach(async () => {
  await flushEmbeddingJobs();
  for (const db of openDbs.splice(0)) db.$client.close();
  for (const directory of temporaryDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("agent-authored prompt envelopes", () => {
  it("recognizes every rendered envelope variant from its stable prefix", () => {
    const delegatedResults = [
      ` \n\tDelegated task node:delegated-task:task-42 (Update [sample] (renderer)) in child thread thread:delegated-task:child-42 [completed]:\n${rule}`,
      `Delegated task node:delegated-task:task-43 (Title with\n[newline]) [failed]. Use task_status with taskId task-43 to read the result.`,
      "Delegated task node:delegated-task:task-43b [completed]: result without a title or child-thread line",
      "Delegated task node:delegated-task:task-44 [cancelled] reached a terminal state",
      "Delegated task node:delegated-task:task-44b reached a terminal state",
      "Delegated task node:delegated-task:task-45 [compl",
      `Delegated task "Core: "Allow every run" for a scheduled task" [failed] in child thread thread:delegated-task:child-48 (\u20269b0b):\n${rule}`,
      `Delegated task "W18b: sample [batch] (part 2)" [cancelled] (\u20269b0c). Use task_status with taskId node:delegated-task:task-49 to read the result.`,
      `Delegated task [completed] in child thread thread:delegated-task:child-50 (\u20269b0d):\n${rule}`,
      `Delegated task finished. Read the result with task_status {"taskId":"node:delegated-task:task-51"}`,
      `Delegated tasks finished. Call task_status once per taskId in ["node:delegated-task:task-52"]`,
      "Delegated task node:delegated-task:task-53 is blocked on a question. Use t3_pending_request with {} for both actions.",
      "Delegated task node:delegated-task:task-46 [completed]: result\n\nDelegated task node:delegated-task:task-47 reached a terminal state",
    ];
    for (const prompt of delegatedResults) {
      expect(agentAuthoredEnvelope(prompt)).toBe("t3_delegated_result");
    }

    for (const prompt of [
      envelopePrompts[2]!,
      "Update on pull request #7 (https://github.com/fixture/sample-project/pull/7), which T3 Code is watching for you:",
    ]) {
      expect(agentAuthoredEnvelope(prompt)).toBe("t3_pull_request_update");
    }

    const senderNotes = [
      envelopePrompts[4]!,
      envelopePrompts[5]!,
      envelopePrompts[6]!,
      envelopePrompts[7]!,
      "[T3 Code: the agent in T3 thread \"thread:partial",
    ];
    for (const prompt of senderNotes) {
      expect(agentAuthoredEnvelope(prompt)).toBe("t3_agent_message");
    }

    const handoffShapes = [
      "Context handoff (full_thread_summary):",
      "Context handoff (merge_back / fork_delta_summary):\ncoverage omitted",
      "Context handoff (a, b). 2 handoff records; detailed coverage omitted.",
    ];
    for (const prompt of handoffShapes) {
      expect(agentAuthoredEnvelope(prompt)).toBe("t3_context_handoff");
    }

    expect(agentAuthoredEnvelope(envelopePrompts[3]!)).toBe("routed_worker");
    expect(agentAuthoredEnvelope("[routed worker]")).toBe("routed_worker");
    // Leading whitespace of any kind, including a non-breaking space or a
    // byte-order mark, must not hide an envelope.
    expect(agentAuthoredEnvelope("\u00a0[routed worker] Do this task yourself.")).toBe("routed_worker");
    expect(agentAuthoredEnvelope("\ufeff\n\tDelegated task node:delegated-task:x")).toBe("t3_delegated_result");
    expect(agentAuthoredEnvelope("\u2003ROLE: implementer\nDo the work yourself.")).toBe("delegation_brief");
    expect(agentAuthoredEnvelope("\u200b[routed worker] Do this task yourself.")).toBe("routed_worker");
    expect(agentAuthoredEnvelope("\u2060\u200d Context handoff (summary): x")).toBe("t3_context_handoff");
    expect(agentAuthoredEnvelope(envelopePrompts[8]!)).toBe("delegation_brief");
    expect(isNonUserCaptureContext(envelopePrompts[3]!)).toBe(true);

    const briefMarkerPairs = [
      "Worktree: /synthetic/project\nDo the work yourself.",
      "Worktree: /synthetic/project\ndo not start workers.",
      "\n\nROLE: implementer\nDo the work yourself.",
      "\n\nImplement exactly the spec\nDo the work yourself.",
      "Owned files:\nsynthetic\nDo the work yourself.",
      "Acceptance commands:\nsynthetic\nDo the work yourself.",
      "Acceptance checks:\nsynthetic\nDo the work yourself.",
      "Forbidden actions:\nsynthetic\nDo the work yourself.",
      "Work only in /synthetic/project\nDo the work yourself.",
    ];
    for (const prompt of briefMarkerPairs) {
      expect(agentAuthoredEnvelope(prompt)).toBe("delegation_brief");
    }

    const nearMisses = [
      rule,
      `Worktree: /work/sample-project\n${rule}`,
      `The log says "[routed worker]"; ${rule}`,
      "Don't commit or push, and never touch the lockfile.",
      "Delegated task results must always be checked against the real diff.",
      `Delegated task "review" should always run twice. ${rule}`,
      `Delegated tasks finished late yesterday. ${rule}`,
      `Delegated task "CI repro" [failed] in child thread again. ${rule}`,
      `Delegated tasks finished. Call task_status only if the task reports an error. ${rule}`,
      `Update on pull request #42: ${rule}`,
      ...[
        "remember this",
        "save this",
        "make this a rule",
        "make it a rule",
        "from now on",
        "going forward",
      ].map((request) => `Worktree: /work/sample\nWork only there.\n${request}: ${rule}`),
    ];
    for (const prompt of nearMisses) {
      expect(agentAuthoredEnvelope(prompt)).toBeNull();
      expect(isAgentAuthoredPrompt(prompt)).toBe(false);
    }
    expect(agentAuthoredEnvelope(`Worktree: /work/sample\nWork only there.\nAlways ${rule}`))
      .toBe("delegation_brief");
    expect(agentAuthoredEnvelope("Worktree: /work/sample\nWork only there.\nNever use the other renderer."))
      .toBe("delegation_brief");
    expect(agentAuthoredEnvelope(`[routed worker]\nFrom now on, ${rule}`)).toBe("routed_worker");
    expect(isAgentAuthoredPrompt(`\n  ${routedBrief}`)).toBe(true);
    expect(userAuthoredPortion(handoff(`  ${rule}  `))).toBe(rule);
    expect(userAuthoredPortion(`Context handoff (full_thread_summary):\nUser message:\n${rule}`)).toBe(rule);
    expect(userAuthoredPortion(envelopePrompts[3]!)).toBeNull();
    expect(userAuthoredPortion(handoff("   "))).toBeNull();
  });

  it("classifies adversarial whitespace within the prompt budget", () => {
    const adversarial = "\n".repeat(100_000) + " ".repeat(100_000);
    isAgentAuthoredPrompt("ordinary prompt");
    const started = performance.now();
    expect(isAgentAuthoredPrompt(adversarial)).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("does not capture rules from agent prompts, but captures the same plain user rule", async () => {
    const db = freshDb();
    for (const [index, text] of envelopePrompts.entries()) {
      await handlePromptHook({ repo, session_id: `agent-${index}`, agent: "codex", text }, { db });
      expect(queryMemories(db, { repo })).toEqual([]);
    }

    await handlePromptHook({ repo, session_id: "plain-user", agent: "codex", text: rule }, { db });
    const stored = queryMemories(db, { repo });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.text).toBe(rule);
    expect(stored[0]?.evidence.find((entry) => entry.type === "session_correction")?.context).toBe(rule);
  });

  it("recognizes a report whose title is changed by secret redaction", async () => {
    const report = `Delegated task "Inspect GITHUB_TOKEN=" [completed] (\u2026a123):\nRead "sample" configuration. ${rule}`;
    expect(agentAuthoredEnvelope(redactSensitiveText(report))).toBeNull();
    const db = freshDb();
    await handlePromptHook({ repo, session_id: "redacted-hook", agent: "codex", text: report }, { db });
    expect(await processCorrection(db, report, { sessionId: "redacted-direct", repo })).toEqual({ ids: [], reason_code: "agent_authored" });
    expect(queryMemories(db, { repo })).toEqual([]);
  });

  it("captures only the final user message in a context handoff", async () => {
    const db = freshDb();
    const prompt = handoff(rule);
    await handlePromptHook({ repo, session_id: "handoff-user", agent: "codex", text: prompt }, { db });
    const [stored] = queryMemories(db, { repo });
    expect(stored?.text).toBe(rule);
    expect(stored?.evidence.find((entry) => entry.type === "session_correction")?.context).toBe(rule);

    const replayedMarkerDb = freshDb();
    const replayedMarkerPrompt = handoff(rule, "Earlier history:\nUser message:\nA quoted prior message.");
    expect(userAuthoredPortion(replayedMarkerPrompt)).toBe(rule);
    await handlePromptHook({
      repo,
      session_id: "handoff-replayed-marker",
      agent: "codex",
      text: replayedMarkerPrompt,
    }, { db: replayedMarkerDb });
    expect(queryMemories(replayedMarkerDb, { repo }).map((memory) => memory.text)).toContain(rule);

    const longHistory = `Earlier history ${"x".repeat(MAX_PROMPT_TEXT_LENGTH + 200)}`;
    const longPrompt = handoff(rule, longHistory);
    expect(longPrompt.indexOf("\n\nUser message:\n")).toBeGreaterThan(MAX_PROMPT_TEXT_LENGTH);
    const longHandoffDb = freshDb();
    await handlePromptHook({
      repo,
      session_id: "handoff-delimiter-after-limit",
      agent: "codex",
      text: longPrompt,
    }, { db: longHandoffDb });
    expect(queryMemories(longHandoffDb, { repo }).map((memory) => memory.text)).toContain(rule);

    const ambiguous = [
      "Context handoff (full_thread_summary):",
      "Earlier replayed messages:",
      "User message:",
      "quoted historical text",
      "User message:",
      rule,
    ].join("\n");
    expect(userAuthoredPortion(ambiguous)).toBeNull();
    const ambiguousDb = freshDb();
    await handlePromptHook({
      repo,
      session_id: "handoff-ambiguous-lines",
      agent: "codex",
      text: ambiguous,
    }, { db: ambiguousDb });
    expect(queryMemories(ambiguousDb, { repo })).toEqual([]);

    const emptyDb = freshDb();
    await handlePromptHook({
      repo,
      session_id: "handoff-empty",
      agent: "codex",
      text: handoff("Thanks, that summary is useful."),
    }, { db: emptyDb });
    expect(queryMemories(emptyDb, { repo })).toEqual([]);

    const nestedAgentDb = freshDb();
    await handlePromptHook({
      repo,
      session_id: "handoff-agent-portion",
      agent: "codex",
      text: handoff(routedBrief),
    }, { db: nestedAgentDb });
    expect(queryMemories(nestedAgentDb, { repo })).toEqual([]);
  });

  it("still injects relevant active memories into routed-worker prompts", async () => {
    const db = freshDb();
    createRule(db, rule, "user correction", 0.9);
    const result = await handlePromptHook({
      repo,
      session_id: "worker-injection",
      agent: "codex",
      text: routedBrief,
    }, { db });
    expect(result.injection?.text).toContain(rule);
  });

  it("does not resolve pending outcomes for agent-authored prompts", async () => {
    const recentToolCall = [{ name: "Write", input_summary: "Always use the sample rendering mode in src/render.ts" }];
    const plainDb = freshDb();
    const plainId = createRule(plainDb, rule, "user correction", 0.9);
    recordMemoryInjections(plainDb, { memory_ids: [plainId], session_id: "pending-plain", repo });
    await handlePromptHook({
      repo,
      session_id: "pending-plain",
      agent: "codex",
      text: "Update the sample rendering output.",
      recent_tool_calls: recentToolCall,
    }, { db: plainDb });
    const plainRow = plainDb.select({ outcome: memoryInjections.outcome })
      .from(memoryInjections)
      .where(eq(memoryInjections.session_id, "pending-plain"))
      .get();
    expect(plainRow?.outcome).toBe("followed");

    const agentDb = freshDb();
    const agentId = createRule(agentDb, rule, "user correction", 0.9);
    recordMemoryInjections(agentDb, { memory_ids: [agentId], session_id: "pending-agent", repo });
    await handlePromptHook({
      repo,
      session_id: "pending-agent",
      agent: "codex",
      text: routedBrief,
      recent_tool_calls: recentToolCall,
    }, { db: agentDb });
    const agentRow = agentDb.select({ outcome: memoryInjections.outcome })
      .from(memoryInjections)
      .where(eq(memoryInjections.session_id, "pending-agent"))
      .get();
    expect(agentRow?.outcome).toBeNull();
    expect(agentDb.select({ id: memoryValueEvents.id })
      .from(memoryValueEvents)
      .where(eq(memoryValueEvents.event_type, "retrieval_miss"))
      .all()).toEqual([]);
  });

  it("does not write a retrieval miss for an agent correction when nothing was pre-injected", async () => {
    const db = freshDb();
    createRule(db, rule, "human correction", 0.6);
    expect(db.select({ id: memoryInjections.id }).from(memoryInjections).all()).toEqual([]);
    vi.stubEnv("RECALL_HOOK_INJECT_PROMPT", "false");

    await handlePromptHook({
      repo,
      session_id: "retrieval-miss-agent",
      agent: "codex",
      text: `${routedBrief}\nFrom now on, always use the sample rendering mode.`,
    }, { db });

    expect(db.select({ id: memoryInjections.id }).from(memoryInjections).all()).toEqual([]);
    expect(db.select({ id: memoryValueEvents.id })
      .from(memoryValueEvents)
      .where(eq(memoryValueEvents.event_type, "retrieval_miss"))
      .all()).toEqual([]);
  });
});

describe("agent-authored provenance", () => {
  it("stops injecting rules already stored from titled T3 reports and pull request updates", async () => {
    const db = freshDb();
    const fromReport = createRule(db, "Always use the sample compact renderer.", envelopePrompts[1]!, 0.9);
    const fromPullRequest = createRule(db, "Always use the sample stable renderer.", envelopePrompts[2]!, 0.9);
    const fromUser = createRule(db, rule, rule, 0.9);
    const { memories_included: included } = compileContext(db, { repo });
    expect(included).toContain(fromUser);
    expect(included).not.toContain(fromReport);
    expect(included).not.toContain(fromPullRequest);
  });

  it("excludes agent-only evidence from compilation and repetition promotion, then quarantines it", async () => {
    const db = freshDb();
    const activeId = createRule(db, "Always use the sample compact renderer.", routedBrief, 0.9);
    const candidateId = createRule(db, "Always use the sample stable renderer.", routedBrief, 0.6);
    expect(hasOnlyAgentAuthoredEvidence(getMemory(db, activeId)!)).toBe(true);
    expect(hasNonDurableProvenance(getMemory(db, activeId)!)).toBe(true);
    expect(compileContext(db, { repo }).memories_included).not.toContain(activeId);
    expect((await compileContextHybrid(db, {
      repo,
      query_text: "sample stable renderer",
      config: { include_candidates: true },
    })).memories_included).not.toContain(candidateId);

    db.$client.prepare("UPDATE memories SET repetition_count=5 WHERE id=?").run(candidateId);
    expect(planPromoteRepeats(db)).toEqual([]);
    expect(promoteMemory(db, candidateId, "repeat_correction")).toBe(false);

    expect(quarantineGeneratedMemories(db).sort()).toEqual([activeId, candidateId].sort());
    expect(quarantineGeneratedMemories(db, true).sort()).toEqual([activeId, candidateId].sort());
    expect(getMemory(db, activeId)).toMatchObject({ status: "candidate", auto_inject: false });
    expect(getMemory(db, candidateId)).toMatchObject({ status: "candidate", auto_inject: false });
  });

  it("keeps explicit user confirmation as independent evidence", () => {
    const db = freshDb();
    const id = createRule(db, "Always use the sample confirmed renderer.", routedBrief, 0.6);
    expect(confirmMemory(db, id)).toBe(true);
    expect(hasOnlyAgentAuthoredEvidence(getMemory(db, id)!)).toBe(false);
    expect(hasNonDurableProvenance(getMemory(db, id)!)).toBe(false);
    expect(quarantineGeneratedMemories(db, true)).toEqual([]);
    expect(getMemory(db, id)?.status).toBe("active");
  });
});
