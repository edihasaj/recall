import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { activityEvents, feedbackEvents, memoryInjections, memoryValueEvents } from "../src/db/schema.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import { handlePromptHook, handleSessionEndHook, handleSessionStartHook, handleToolHook } from "../src/cli/hook.js";

const at = { agent: "claude-code", repo: "owner/widget" };
let db: ReturnType<typeof initStandaloneDb>;

beforeEach(() => {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  delete process.env.RECALL_SESSION_LIST;
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-session-list-evidence-")), "test.db"));
});
afterEach(() => { closeDb(); delete process.env.RECALL_HOOK_INJECT_PROMPT; });

const add = (text: string, confidence: number) =>
  createMemory(db, { type: "rule", text, scope: "repo", repo: "owner/widget", source: "user_correction", confidence, dedupe: false, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }] });

/** A session in which the agent does what both memories say, and the user corrects something. */
async function session(session_id: string) {
  await handleSessionStartHook({ ...at, session_id }, { db });
  await handleToolHook({ ...at, session_id, name: "Bash", input_summary: "pnpm install && pnpm run lint", exit_code: 0 }, { db });
  await handlePromptHook({ ...at, session_id, text: "no, never do it like that again" }, { db });
  await handleSessionEndHook({ ...at, session_id }, { db });
}

// Every session gets the whole list. If that counted, whatever was said once would
// confirm itself after a few days, and one correction would weaken everything.
describe("standing on the list", () => {
  it("is no evidence for or against a memory", async () => {
    // A match of a message still counts as before, so there is none here.
    process.env.RECALL_HOOK_INJECT_PROMPT = "false";
    const confirmed = add("always run pnpm run lint before a commit", 0.9);
    const once = add("use pnpm install for the dependencies", 0.5);
    const before = [confirmed, once].map((id) => getMemory(db, id)!);
    for (const id of ["s1", "s2", "s3", "s4", "s5"]) await session(id);

    expect(db.select().from(memoryInjections).all()).toEqual([]);
    expect(db.select().from(memoryValueEvents).all().filter(({ event_type }) => event_type !== "retrieval_miss")).toEqual([]);
    expect(db.select().from(feedbackEvents).all()).toEqual([]);
    const after = [confirmed, once].map((id) => getMemory(db, id)!);
    expect(after.map(({ status, confidence, injection_count }) => ({ status, confidence, injection_count })))
      .toEqual(before.map(({ status, confidence, injection_count }) => ({ status, confidence, injection_count })));
  });

  it("costs one entry for each part", async () => {
    for (let i = 0; i < 40; i += 1) add(`rule number ${i}`, 0.9);
    await handleSessionStartHook({ ...at, session_id: "s1" }, { db });
    const named = (name: string) => db.select().from(activityEvents).all().filter(({ request }) => JSON.stringify(request).includes(name));
    // What Recall picked for a session is written down under another name. The list was not picked.
    expect(named("memory_emitted")).toEqual([]);
    const entries = named("session_list_delivered");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.memory_ids).toHaveLength(40);
  });

  it("does not count standing on the list as bringing it, so a repeat is a miss as with the list off", async () => {
    const withList = add("never commit generated files to the repository", 0.5);
    const withoutList = add("never push generated files to the repository", 0.5);
    const correct = (session_id: string, text: string) =>
      handlePromptHook({ ...at, session_id, text }, { db });
    const misses = () => db.select().from(memoryValueEvents).all().filter(({ event_type }) => event_type === "retrieval_miss").length;
    await handleSessionStartHook({ ...at, session_id: "with" }, { db });
    await correct("with", "no, never commit generated files to the repository");
    expect(misses()).toBe(1);
    expect(getMemory(db, withList)?.status).toBe("active");
    process.env.RECALL_SESSION_LIST = "off";
    await handleSessionStartHook({ ...at, session_id: "off" }, { db });
    await correct("off", "no, never push generated files to the repository");
    expect(misses()).toBe(2);
    expect(getMemory(db, withoutList)?.status).toBe("active");
  });
});
