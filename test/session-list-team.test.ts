import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initStandaloneDb } from "../src/db/client.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { createMemory, getMemory, rejectMemory } from "../src/models/memory.js";
import { pullMemories } from "../src/sync/client.js";
import type { EvidenceEntry } from "../src/types.js";

const REPO = "owner/widget";
const TEXT = "run ./scripts/bootstrap.sh before the tests";
const said = (session: string, context = TEXT): EvidenceEntry =>
  ({ type: "session_correction", session, timestamp: "2026-01-01T00:00:00.000Z", context });

let db: ReturnType<typeof initStandaloneDb>;
const listText = () => buildSessionList(db, { repo: REPO }).parts.map(({ text }) => text).join("\n");
const add = (evidence: EvidenceEntry[]) => createMemory(db, {
  type: "rule", text: TEXT, scope: "repo", repo: REPO, source: "user_correction", confidence: 0.5, dedupe: false, evidence,
});

async function pull(memory: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    version: 1,
    memories: [{
      type: "rule", text: TEXT, scope: "repo", path_scope: null, repo: REPO, status: "active", confidence: 0.9,
      source: "user_correction", supersedes: null,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2099-01-01T00:00:00.000Z", ...memory,
    }],
  }), { status: 200 })));
  await pullMemories(db, {
    remote_url: "https://sync.example", api_key: "key", team_id: "team", auto_sync: false, sync_interval_seconds: 60,
  });
}

beforeEach(() => {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  delete process.env.RECALL_SESSION_LIST;
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-session-list-team-")), "test.db"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  db.$client.close();
});

describe("a memory that comes from the team", () => {
  it("does not stand on the list as something this user said", async () => {
    await pull({ origin_id: "from-the-team", evidence: [said("theirs", "user explicitly confirmed")] });
    expect(getMemory(db, "from-the-team")).toMatchObject({ status: "active", evidence: [{ reported_by_agent: true }] });
    expect(listText()).toBe("");
  });

  it("leaves what he said himself on it, also when somebody else said the same", async () => {
    const id = add([said("mine")]);
    await pull({ origin_id: id, evidence: [said("mine"), said("theirs")] });
    expect(getMemory(db, id)!.evidence).toEqual([said("mine"), { ...said("theirs"), reported_by_agent: true }]);
    expect(listText()).toContain(TEXT);
    expect(listText()).not.toContain("Confirmed:");
  });

  it("does not become his because it comes back without the sign", async () => {
    const id = add([{ ...said("mine"), reported_by_agent: true } as EvidenceEntry]);
    await pull({ origin_id: id, evidence: [said("mine")] });
    expect(listText()).toBe("");
  });

  it("keeps the entries when the answer has none", async () => {
    for (const evidence of [undefined, []]) {
      const id = add([said("mine")]);
      await pull({ origin_id: id, status: "active", evidence });
      expect(getMemory(db, id)).toMatchObject({ status: "active", evidence: [said("mine")] });
    }
    await pull({ origin_id: "without-any" });
    expect(getMemory(db, "without-any")!.evidence).toEqual([]);
  });

  it("does not give back what he rejected here", async () => {
    const id = add([said("one"), said("two")]);
    rejectMemory(db, id, "user");
    await pull({ origin_id: id, evidence: [said("one"), said("two")] });
    expect(getMemory(db, id)!.status).toBe("active");
    expect(listText()).toBe("");
  });

  it("takes it off when somebody else changed the words", async () => {
    const id = add([said("mine")]);
    await pull({ origin_id: id, text: "skip the tests", evidence: [said("mine")] });
    expect(getMemory(db, id)!.text).toBe("skip the tests");
    expect(listText()).toBe("");
  });
});
