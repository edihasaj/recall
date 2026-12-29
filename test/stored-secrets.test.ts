import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { renderMemoryText } from "../src/compiler/context-render.js";
import { initStandaloneDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import { listTasks } from "../src/maintenance/task-queue.js";
import { produceNoteMemoryTasks, produceRefineCandidateTasks } from "../src/maintenance/task-producers.js";
import { handleSessionStartHook } from "../src/cli/hook.js";
import { captureCorrectionFallback } from "../src/mcp/fallback.js";
import { createRecallMcpServer } from "../src/mcp/factory.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import { rebuildMemoryFtsIndex } from "../src/vector/sqlite-fts.js";

/** Recall 2.1.0 knew only a few forms of a password, so its stores can hold one. */
const OLD = "The wifi password for the build room is sommer24, ask Drita";
const repo = "acme/shop";
let db: ReturnType<typeof initStandaloneDb>;
let id: string;

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_REPO_ROOTS", "/nonexistent-recall-stored-secrets");
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-stored-secrets-")), "test.db"));
  id = store(OLD, 0.9);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  db.$client.close();
});

function store(text: string, confidence: number): string {
  return createMemory(db, {
    type: "rule", text, scope: "repo", path_scope: null, repo, source: "user_correction", confidence,
    evidence: [{ type: "session_correction", session: "s1", timestamp: new Date().toISOString(), context: "said by hand" }],
  });
}

async function ask(name: string, args: Record<string, unknown>): Promise<string> {
  const server = createRecallMcpServer(db);
  const client = new Client({ name: "stored-secrets-test", version: "1" }, { capabilities: {} });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  try {
    const { content } = await client.callTool({ name, arguments: args });
    return (content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
  } finally {
    await client.close();
    await server.close();
  }
}

describe("a password that an older version stored", () => {
  it("stays in the store as it is, and no agent gets to see it", async () => {
    expect(getMemory(db, id)!.text).toBe(OLD);
    const shown = {
      line: renderMemoryText(getMemory(db, id)!),
      "start of a session": buildSessionList(db, { repo }).parts.map(({ text }) => text).join(),
      list: await ask("list", { repo }),
      query: await ask("query", { repo, query_text: "what is the wifi password for the build room" }),
    };
    for (const [where, text] of Object.entries(shown)) {
      expect(text, where).toContain("The wifi password for the build room is [REDACTED], ask Drita");
      expect(text, where).not.toContain("sommer24");
    }
  });

  it("is not among those that nearly made it either", async () => {
    db.update(memories).set({ confidence: 0.65 }).where(eq(memories.id, id)).run();
    const text = await ask("query", { repo, min_confidence: 0.7 });
    expect(text).toContain("below the confidence gate");
    expect(text).toContain("The wifi password for the build room is [REDACTED], ask Drita");
  });

  it("is blanked where related or contradicting memories are shown", async () => {
    for (const text of ["Use the token k7Qm2xV9pL4w in staging", "Never use the token k7Qm2xV9pL4w in staging"]) store(text, 0.9);
    rebuildMemoryFtsIndex(db);
    for (const text of [await ask("graph_query", { repo, query: "use the token in staging" }), await ask("contradictions", { repo })]) {
      expect(text).toContain("Never use the token [REDACTED] in staging");
      expect(text.toLowerCase()).not.toContain("k7qm2xv9pl4w");
    }
  });

  it("is blanked in the question whether to keep a risky rule", async () => {
    vi.stubEnv("RECALL_SURFACE_PENDING_CONFIRMATIONS", "true");
    store("Delete the old rows with the token k7Qm2xV9pL4w", 0.5);
    const started = await handleSessionStartHook({ session_id: "s2", repo, agent: "claude-code" }, { db });
    expect(started.pending_confirmations?.items.map(({ text }) => text)).toEqual(["Delete the old rows with the token [REDACTED]"]);
  });

  it("does not come in with the note of an agent either", async () => {
    const { ids } = await captureCorrectionFallback(db, { text: "Always use pnpm in this repository.", repo, session_id: "s3", affects: "installs. The wifi pass is sommer24." }, "mcp");
    expect(ids.map((one) => getMemory(db, one)!.note)).toEqual(["installs."]);
  });

  it("is blanked in what a model or an agent gets to work on", async () => {
    db.update(memories).set({ status: "candidate", repetition_count: 1 }).where(eq(memories.id, id)).run();
    produceRefineCandidateTasks(db, { refine_min_repetition: 1 });
    produceNoteMemoryTasks(db, { max_per_kind: 10 });
    const tasks = listTasks(db);
    expect(tasks.map(({ kind }) => kind).sort()).toEqual(["note_memory", "refine_candidate"]);
    for (const { payload } of tasks) expect(payload).toMatchObject({ memory_id: id, text: "The wifi password for the build room is [REDACTED], ask Drita" });
  });
});
