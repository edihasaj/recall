import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initStandaloneDb } from "../src/db/client.js";
import { handlePromptHook } from "../src/hooks/hook-handlers.js";
import { processCorrection } from "../src/capture/correction.js";
import { applyExtractRulesFromPrompt } from "../src/maintenance/appliers.js";
import { claimTask, listTasks, peekTasks, submitTask } from "../src/maintenance/tasks.js";
import { getMemory, queryMemories, rejectMemory } from "../src/models/memory.js";
import { recordAudit } from "../src/audit/trail.js";
import { describeCaptureTask, excerptForReceipt, listCaptureReceipts, explainCapture, promptHash } from "../src/capture/receipts.js";
import { createActivityEvent, listActivityEvents } from "../src/models/activity.js";
import { pruneOldActivityEvents } from "../src/maintenance/lifecycle-pruning.js";
import { produceSummarizeSessionTasks } from "../src/maintenance/task-producers.js";
import type { MaintenanceTask } from "../src/types.js";

let dbCounter = 0;
const saved: Record<string, string | undefined> = {};
for (const k of ["OPENAI_API_KEY", "RECALL_LLM_CAPTURE_DISABLED"]) saved[k] = process.env[k];

function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-receipts-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}
function noLlm() { process.env.RECALL_LLM_CAPTURE_DISABLED = "true"; delete process.env.OPENAI_API_KEY; }
function withLlm() { process.env.RECALL_LLM_CAPTURE_DISABLED = "false"; process.env.OPENAI_API_KEY = "test-key"; }

beforeEach(noLlm);
afterEach(() => { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v; });

describe("capture receipts", () => {
  it("(a) a sentence the filter misses gives no_rule_signal", async () => {
    const db = freshDb();
    await handlePromptHook({ session_id: "s1", repo: "test/repo", text: "the button should be green" }, { db });
    const receipts = listCaptureReceipts(db, promptHash("the button should be green"));
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ reason_code: "no_rule_signal", stage: "prompt_hook", outcome: "skipped" });
    expect(queryMemories(db, {})).toHaveLength(0);
  });

  it("(b) queued correction whose extraction returns zero rules", async () => {
    withLlm();
    const db = freshDb();
    const result = await processCorrection(db, "always use tabs in Go files", { sessionId: "s1", repo: "test/repo", receipt_stage: "prompt_hook" });
    expect(result.pendingTaskId).toBeTruthy();
    expect(result.reason_code).toBe("queued_for_extraction");
    const pending = peekTasks(db, { kinds: ["extract_rules_from_prompt"] });
    expect(pending).toHaveLength(1);
    claimTask(db, pending[0]!.id, "test-agent");
    const submitted = submitTask(db, pending[0]!.id, "test-agent", { rules: [] });
    expect(submitted.status).toBe("applied");
    const receipts = listCaptureReceipts(db, promptHash("always use tabs in Go files"));
    expect(receipts.map((r) => r.reason_code)).toContain("extraction_no_rule");
    expect(queryMemories(db, {})).toHaveLength(0);
  });

  it("(c) blocked because it resembles a rejected memory", async () => {
    const db = freshDb();
    const first = await processCorrection(db, "always squash merge every branch", { sessionId: "s1", repo: "test/repo" });
    rejectMemory(db, first.ids[0]!);
    recordAudit(db, first.ids[0]!, "rejected", "cli", "user rejected");
    // Direct capture path (the hook's fallback force-semantic rewrite changes
    // the final token, a pre-existing quirk unrelated to receipts).
    const second = await processCorrection(db, "always squash merge every branch", { sessionId: "s2", repo: "test/repo" });
    expect(second.ids).toHaveLength(0);
    expect(second.reason_code).toBe("similar_to_rejected");
    const receipts = listCaptureReceipts(db, promptHash("always squash merge every branch"));
    expect(receipts[0]).toMatchObject({ reason_code: "similar_to_rejected", outcome: "blocked" });
  });

  it("(d) stored via hook, and explain afterwards finds its receipt", async () => {
    const db = freshDb();
    await handlePromptHook({ session_id: "s1", repo: "test/repo", text: "always use pnpm not npm" }, { db });
    expect(queryMemories(db, { repo: "test/repo" })).toHaveLength(1);
    const explained = await explainCapture(db, "always use pnpm not npm", { repo: "test/repo" });
    expect(explained.past_receipts).toHaveLength(1);
    expect(explained.past_receipts[0]!.reason_code).toMatch(/^stored_/);
    expect(explained.past_receipts[0]!.memory_ids).toEqual(queryMemories(db, { repo: "test/repo" }).map((m) => m.id));
  });

  it("(e) an agent-written report gives agent_authored", async () => {
    const db = freshDb();
    await handlePromptHook({ session_id: "s1", repo: "test/repo", text: "[routed worker] role: implementer. Always use pnpm." }, { db });
    const receipts = listCaptureReceipts(db, promptHash("[routed worker] role: implementer. Always use pnpm."));
    expect(receipts[0]).toMatchObject({ reason_code: "agent_authored" });
    expect(queryMemories(db, {})).toHaveLength(0);
  });

  it("(f) explain writes nothing (row counts of every table)", async () => {
    const db = freshDb();
    await handlePromptHook({ session_id: "s1", repo: "test/repo", text: "always use pnpm not npm" }, { db });
    const tables = (db.$client.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
    const before = Object.fromEntries(tables.map((t) => [t, (db.$client.prepare(`select count(*) as c from "${t}"`).get() as { c: number }).c]));
    await explainCapture(db, "always use pnpm not npm", { repo: "test/repo" });
    await explainCapture(db, "the button should be green", { repo: "test/repo" });
    const after = Object.fromEntries(tables.map((t) => [t, (db.$client.prepare(`select count(*) as c from "${t}"`).get() as { c: number }).c]));
    expect(after).toEqual(before);
  });

  it("(g) a receipt never contains the prompt text", async () => {
    const db = freshDb();
    await handlePromptHook({ session_id: "s1", repo: "test/repo", text: "always use pnpm not npm" }, { db });
    const rows = db.$client.prepare("select request, result from activity_events").all() as { request: string; result: string }[];
    const receiptRows = rows.filter((r) => r.request.includes("capture_receipt"));
    expect(receiptRows.length).toBeGreaterThan(0);
    for (const r of receiptRows) expect(JSON.stringify(r)).not.toContain("pnpm not npm");
    expect(listActivityEvents(db, { limit: 10 }).length).toBeGreaterThan(0);
  });

  it("(h) captures the same memories when no receipt can be written", async () => {
    const sentences = ["always use pnpm not npm", "never commit secrets to the repo", "the button should be green", "we prefer vitest over jest", "just for now use spaces"];
    const capture = async (receipts: boolean) => {
      const db = freshDb();
      if (!receipts) {
        db.$client.exec("create trigger no_receipts before insert on activity_events when new.event_type = 'capture_receipt' begin select raise(abort, 'receipts are down'); end");
      }
      const out: string[] = [];
      for (const [i, s] of sentences.entries()) {
        const r = await processCorrection(db, s, { sessionId: `s${i}`, repo: "test/repo" });
        out.push(...r.ids.map((id) => getMemory(db, id)?.text ?? id));
      }
      expect(listCaptureReceipts(db)).toHaveLength(receipts ? sentences.length : 0);
      return out;
    };
    const withReceipts = await capture(true);
    expect(withReceipts.length).toBeGreaterThan(0);
    expect(await capture(false)).toEqual(withReceipts);
  });

  it("does not count receipts as work when it decides whether to summarize a session", async () => {
    const db = freshDb();
    for (const text of ["always use pnpm not npm", "the button should be green", "never commit secrets to the repo"]) {
      await handlePromptHook({ session_id: "short", repo: "test/repo", text }, { db });
    }
    createActivityEvent(db, { session_id: "short", repo: "test/repo", source: "hook", event_type: "session_end" });
    const all = listActivityEvents(db, { session_id: "short", limit: 100 });
    const receipts = all.filter((event) => event.event_type === "capture_receipt");
    expect(receipts).toHaveLength(3);
    const work = all.length - receipts.length;
    const produce = (session_min_activity_events: number) =>
      produceSummarizeSessionTasks(db, { session_min_activity_events, summary_max_age_days: 7 });
    expect(produce(work + 1)).toBe(0);
    expect(produce(work)).toBe(1);
    expect(listTasks(db, { kinds: ["summarize_session"] })[0]!.payload).toMatchObject({ event_count: work });
  });

  it("extraction applier records stored and ephemeral outcomes", () => {
    const db = freshDb();
    const task = (id: string, raw: string): MaintenanceTask => ({
      id, kind: "extract_rules_from_prompt", status: "submitted", priority: 14, repo: "test/repo",
      target_key: `prompt:${id}`, payload: { repo: "test/repo", path: null, session_id: "s1", raw_prompt: raw },
      result: null, failure_reason: null, claimed_by: "test", claimed_at: new Date().toISOString(),
      claim_expires_at: null, submitted_at: new Date().toISOString(), completed_at: null,
      created_at: new Date().toISOString(), attempts: 1, max_attempts: 3,
    });
    applyExtractRulesFromPrompt(db, task("t1", "always use pnpm"), { rules: [{ text: "Always use pnpm", type: "rule", scope: "repo", confidence: 0.9 }] });
    expect(listCaptureReceipts(db, promptHash("always use pnpm")).at(-1)?.reason_code).toBe("stored_candidate");
    applyExtractRulesFromPrompt(db, task("t2", "just this task"), { rules: [{ text: "Skip commits", type: "rule", scope: "session", confidence: 0.9 }] });
    expect(listCaptureReceipts(db, promptHash("just this task"))[0]?.reason_code).toBe("extraction_ephemeral");
  });

  it("finds a receipt by hash and in --last after 1,500 unrelated events, with excerpt", async () => {
    const db = freshDb();
    await handlePromptHook({ session_id: "sess-old", repo: "test/repo", text: "always use pnpm not npm" }, { db });
    for (let i = 0; i < 1500; i++) {
      createActivityEvent(db, { session_id: `noise-${i}`, repo: "test/repo", source: "hook", event_type: "query", request: { i }, result: { i } });
    }
    const found = listCaptureReceipts(db, promptHash("always use pnpm not npm"));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ reason_code: "stored_candidate" });
    const recent = listCaptureReceipts(db, undefined, 5);
    expect(recent.some((r) => r.prompt_hash === promptHash("always use pnpm not npm"))).toBe(true);
    expect(excerptForReceipt(db, found[0]!)).toContain("always use pnpm not npm");
    // Receipts are pruned with other activity events.
    const old = new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString();
    db.$client.prepare("update activity_events set created_at = ? where event_type = 'capture_receipt'").run(old);
    expect(pruneOldActivityEvents(db, 30)).toBeGreaterThan(0);
    expect(listCaptureReceipts(db, promptHash("always use pnpm not npm"))).toHaveLength(0);
  });

  it("shows queued task state: waiting, then failed for good", async () => {
    withLlm();
    const db = freshDb();
    await processCorrection(db, "always use tabs in Go files", { sessionId: "s1", repo: "test/repo" });
    const receipt = listCaptureReceipts(db, promptHash("always use tabs in Go files"))[0]!;
    expect(receipt.outcome).toBe("queued");
    expect(describeCaptureTask(db, receipt.task_id)?.state).toBe("waiting");
    // Fail the task permanently via a bad result shape, repeatedly.
    const pending = peekTasks(db, { kinds: ["extract_rules_from_prompt"] });
    claimTask(db, pending[0]!.id, "test-agent");
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = submitTask(db, pending[0]!.id, "test-agent", { rules: "not-an-array" });
      expect(res.status).toBe("rejected");
      if (res.status === "rejected" && res.abandoned) break;
      claimTask(db, pending[0]!.id, "test-agent");
    }
    const state = describeCaptureTask(db, receipt.task_id);
    expect(state?.state).toBe("failed");
    expect(state?.failure_reason).toBeTruthy();
  });

  it("explain agrees with the real hook receipt, with and without a provider", async () => {
    const pasted = `check autoreview for this failure:

✏️ review: request-changes — org/repo#7040 · 0/2 gates passed
Touch-map:
repo notes: Local review only. Agents never commit or push in ~/Projects/repo.

❌ test: pnpm test
Usage Error: dependencies missing
${"failure output\n".repeat(40)}
(no provider review — verdict from gates only)`;
    const cases: Array<{ text: string; automated?: boolean }> = [
      { text: "always use pnpm not npm" },
      { text: "never commit secrets to the repo" },
      { text: "don't use npm, use pnpm" },
      { text: "always use tabs in Go files" },
      { text: "we prefer vitest over jest" },
      { text: "review said to use pnpm" },
      { text: "the button should be green" },
      { text: "should the button be green?" },
      { text: "how do I run the tests?" },
      { text: "gjithmonë përdor pnpm në këtë depo" },
      { text: "just for now, always use spaces" },
      { text: "always use pnpm and" },
      { text: pasted },
      { text: "[routed worker] role: implementer. Always use pnpm." },
      { text: "always squash merge every branch before opening a pull request" },
      { text: "never use em dashes in replies" },
      { text: "use uv instead of pip for this repo" },
      { text: "remember to always run the typecheck before pushing" },
      { text: "fix the bug in src/foo.ts" },
      { text: "please always rebase, not merge" },
      { text: "always use pnpm not npm", automated: true },
      { text: "what does this function do?" },
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const withProvider of [false, true]) {
      for (const [index, { text, automated }] of cases.entries()) {
        if (withProvider) withLlm(); else noLlm();
        const db = freshDb();
        if (text === "always squash merge every branch before opening a pull request") {
          noLlm(); // seed synchronously, then restore the provider mode for the hook
          const seeded = await processCorrection(db, text, { sessionId: "seed", repo: "test/repo" });
          rejectMemory(db, seeded.ids[0]!);
          recordAudit(db, seeded.ids[0]!, "rejected", "cli", "user rejected");
          if (withProvider) withLlm();
        }
        // Explain first: it is a dry run, so the hook still runs on a clean db.
        const explained = await explainCapture(db, text, { repo: "test/repo", automated });
        await handlePromptHook({ session_id: `sess-${index}`, repo: "test/repo", text, automated }, { db });
        const receipt = listCaptureReceipts(db, promptHash(text))[0]!;
        expect({ withProvider, text, receipt: receipt.reason_code, explained: explained.reason_code })
          .toEqual({ withProvider, text, receipt: receipt.reason_code, explained: receipt.reason_code });
      }
    }
  });
});
