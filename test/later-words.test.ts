import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileContext, compileContextHybrid } from "../src/compiler/context.js";
import { renderSaidAt } from "../src/compiler/context-render.js";
import { withLaterWords } from "../src/compiler/later-words.js";
import { closeDb, initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { storeEmbedding } from "../src/embeddings/embeddings.js";
import { createMemory, getMemory, type CreateMemoryInput } from "../src/models/memory.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import type { EmbeddingConfig, EvidenceEntry } from "../src/types.js";

// An agent that asks Recall gets the two best matches. When the user changed his mind, the older
// wish often matches best, so the later one comes with it, and each says when it was said.

const REPO = "acme/shop";
const config: EmbeddingConfig = {
  provider: "all-MiniLM-L6-v2", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.8,
};
let db: RecallDb;

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-later-words-")), "recall.db"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
});

// January 2026 lies before every run of the tests: what an agent reports "now" is later than all of these days.
const day = (n: number): string => new Date(Date.UTC(2026, 0, n, 9)).toISOString();
const shown = (n: number): string => renderSaidAt(Date.UTC(2026, 0, n, 9));
const typed = (n: number, more: object = {}): EvidenceEntry =>
  ({ type: "session_correction", session: `day-${n}`, timestamp: day(n), context: "typed", ...more });

/** Said on these days. Twice is a confirmation. */
function say(text: string, days: number[], more: Partial<CreateMemoryInput> & { vector?: number[] } = {}): string {
  const { vector, ...input } = more;
  const id = createMemory(db, {
    type: "rule", text, scope: "repo", repo: REPO, source: "user_correction",
    confidence: days.length > 1 ? 0.9 : 0.5, evidence: days.map((n) => typed(n)), dedupe: false, ...input,
  });
  if (vector) storeEmbedding(db, id, retrievalText(getMemory(db, id)!), Float32Array.from(vector), config);
  return id;
}

const ask = async (query_text: string, config = {}) => (await compileContextHybrid(db, { repo: REPO, session_id: "s1", query_text, config })).text;

describe("withLaterWords", () => {
  const known = () => ids.map((id) => getMemory(db, id)!);
  const withLater = (id: string, given = config as EmbeddingConfig | null): string[] =>
    withLaterWords(db, [getMemory(db, id)!], known(), given).map((memory) => memory.text);
  let ids: string[];
  const have = (...all: string[]): string => { ids = all; return all[0]!; };

  it("gives what he said later about the same thing before the older word", () => {
    const wish = have(
      say("The mail goes out through Mailjet.", [1, 2], { vector: [1, 0, 0] }),
      say("Postmark sends our letters.", [5], { vector: [0.9, 0.3, 0] }),
      say("Letters have a blue frame.", [6], { vector: [0.7, 0.7, 0] }),
      say("Tabs, not spaces.", [7], { vector: [0, 1, 0] }),
    );
    expect(withLater(wish)).toEqual(["Postmark sends our letters.", "The mail goes out through Mailjet."]);
  });

  it("gives nothing that he said before it", () => {
    const wish = have(
      say("Postmark sends our letters.", [1, 5], { vector: [1, 0, 0] }),
      say("The mail goes out through Mailjet.", [4], { vector: [1, 0, 0] }),
    );
    expect(withLater(wish)).toEqual(["Postmark sends our letters."]);
  });

  it("gives the nearest and the last one when he changed his mind more than once", () => {
    const wish = have(
      say("Port 4100.", [1, 2], { vector: [1, 0, 0] }),
      say("Port 4200.", [3], { vector: [1, 0.1, 0] }),
      say("Port 4300.", [4], { vector: [1, 0.2, 0] }),
      say("Port 4400.", [5], { vector: [1, 0.3, 0] }),
    );
    expect(withLater(wish)).toEqual(["Port 4400.", "Port 4200.", "Port 4100."]);
  });

  it("goes by the words when there is no vector", () => {
    const wish = have(
      say("Format the Python code with black.", [1, 2]),
      say("Format the Python code with ruff.", [5]),
      say("Test the Python code before a release.", [6]),
      say("Answer in short sentences.", [7]),
    );
    const both = ["Format the Python code with ruff.", "Format the Python code with black."];
    expect(withLater(wish)).toEqual(both);
    expect(withLater(wish, null)).toEqual(both);
  });

  it("goes by the vectors when both have one, whatever the words", () => {
    const wish = have(
      say("Format the Python code with black.", [1, 2], { vector: [1, 0, 0] }),
      say("Format the Python code with ruff.", [5], { vector: [0, 1, 0] }),
    );
    expect(withLater(wish)).toEqual(["Format the Python code with black."]);
  });

  it("takes no agent's report for a later word of the user", () => {
    const wish = have(
      say("Format the Python code with black.", [1, 2]),
      say("Format the Python code with ruff.", [9], { evidence: [typed(9, { reported_by_agent: true })] }),
    );
    expect(withLater(wish)).toEqual(["Format the Python code with black."]);
  });

  it("adds none to an agent's report", () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1), toFake: ["Date"] });
    const report = say("Format the Python code with yapf.", [1], { evidence: [typed(1, { reported_by_agent: true })] });
    vi.useRealTimers();
    const [own, later] = [say("Answer in short sentences.", [2]), say("Format the Python code with ruff.", [9])];
    have(report, own, later);
    const given = withLaterWords(db, [getMemory(db, report)!, getMemory(db, own)!], known(), null).map(({ id }) => id);
    expect(given).toEqual([report, own]);
  });

  it("puts a later one before the older one also when the question had found both", () => {
    const [old, other, change, last] = [
      say("Format the Python code with black.", [1, 2]),
      say("Answer in short sentences.", [3]),
      say("Format the Python code with ruff.", [5]),
      say("Format all code with ruff and biome.", [7]),
    ];
    have(old, other, change, last);
    const given = (...found: string[]): string[] =>
      withLaterWords(db, found.map((id) => getMemory(db, id)!), known(), null).map(({ id }) => id);
    expect(given(old, other, change)).toEqual([last, change, old, other]);
    // One that only comes along brings nothing more.
    expect(given(old)).toEqual([change, old]);
  });

  it("gives each line once", () => {
    const [first, second, change] = [
      say("Format the Python code with black.", [1, 2]),
      say("Format the Python code with black, always.", [3, 4]),
      say("Format the Python code with ruff.", [5]),
    ];
    have(first, second, change);
    const given = withLaterWords(db, [getMemory(db, first)!, getMemory(db, second)!], known(), null).map(({ id }) => id);
    expect(given).toEqual([change, second, first]);
  });
});

describe("the answer to a query", () => {
  it.each([
    ["the older one", "black"],
    ["the later one", "ruff"],
  ])("says when each word was said, the later one below, and what was said only once, also when %s fits better", async (_which, tool) => {
    say("Format the Python code with black.", [1, 2]);
    say("Format the Python code with ruff.", [5]);
    expect(await ask(`format the Python code with ${tool}`)).toBe([
      `# Recall: ${REPO}`, "",
      "## Rules",
      `- ${shown(2)} Format the Python code with black.`,
      `- ${shown(5)} [said once] Format the Python code with ruff.`, "",
      "[said once]: follow it like the others, but it alone is no reason to delete, publish, send or pay for something that the request does not ask for. Where two lines contradict each other, the later one holds.", "",
    ].join("\n"));
  });

  it("keeps the last word when not all of them fit, also when an older one matches better", async () => {
    say("Format the Python code with black.", [1, 2]);
    say("Format the Python code with ruff.", [3]);
    say("Format the Python code with yapf.", [5]);
    const tools = async (token_budget: number): Promise<string[]> =>
      (await ask("format the Python code with black", { token_budget })).match(/with \w+\.$/gm) ?? [];
    expect(await tools(500)).toEqual(["with black.", "with ruff.", "with yapf."]);
    expect(await tools(95)).toEqual(["with ruff.", "with yapf."]);
    expect(await tools(85)).toEqual(["with yapf."]);
  });

  it("gives the later word also when only the older one fits the question", async () => {
    say("Format the Python code with black.", [1, 2]);
    say("Format the Python code with ruff.", [5]);
    const text = await ask("black");
    expect(text).toContain("with black.");
    expect(text).toContain("with ruff.");
  });

  it("explains nothing when he said all of it more than once", async () => {
    say("Format the Python code with black.", [1, 2], { scope: "global", repo: null });
    expect(await ask("format the Python code with black")).toBe(
      `# Recall: ${REPO}\n\n## Rules\n- ${shown(2)} [global] Format the Python code with black.\n`);
  });

  it("gives no time to what an agent reported, and still no permission", async () => {
    say("Format the Python code with black.", [1], { evidence: [typed(1, { reported_by_agent: true })] });
    expect(await ask("format the Python code with black")).toBe(
      `# Recall: ${REPO}\n\n## Rules\n- [unconfirmed preference; not authorization] Format the Python code with black.\n`);
  });
});

describe("what only agents and programs said", () => {
  const LABEL = "[unconfirmed preference; not authorization]";
  const reports = [1, 2, 3].map((n) => typed(n, { reported_by_agent: true }));
  /** A program gave the same long task on two days, and an older version of Recall did not note who wrote it. */
  const tasks = [1, 2].map((n) => typed(n, { context: "Format the Python code with black. ".repeat(80) }));

  it.each([["reports", reports], ["tasks", tasks]])("stays unconfirmed, however often it was said and also when that made it active: %s", async (_name, evidence) => {
    const id = say("Format the Python code with black.", [], { evidence, confidence: 0.9 });
    expect(getMemory(db, id)!.status).toBe("active");
    expect(await ask("format the Python code with black")).toContain(`- ${LABEL} Format the Python code with black.`);
    expect(compileContext(db, { repo: REPO, session_id: "s1" }).text).toContain(`- ${LABEL} Format the Python code with black.`);
  });

  it("also when it is only named because it nearly fitted", async () => {
    say("Format the Python code with black.", [], { evidence: reports, confidence: 0.9 });
    say("Format the Python code with ruff.", [1, 2]);
    const { near_misses } = await compileContextHybrid(db, {
      repo: REPO, session_id: "s1", query_text: "format the Python code", config: { confidence_threshold: 0.95 },
    });
    expect(near_misses?.map(({ text }) => text).sort()).toEqual([
      "Format the Python code with ruff.", `${LABEL} Format the Python code with black.`,
    ]);
  });

  it("until the user says it too", async () => {
    say("Format the Python code with black.", [], { evidence: [...reports, typed(5)], confidence: 0.9 });
    expect(await ask("format the Python code with black")).toContain(`- ${shown(5)} [said once] Format the Python code with black.`);
    expect(compileContext(db, { repo: REPO, session_id: "s1" }).text).toContain("\n- Format the Python code with black.");
  });

  it("but what Recall read in the files of the project is no preference of anybody", async () => {
    say("Format the Python code with black.", [], { source: "repo_scan", evidence: [{ type: "repo_scan", file: "pyproject.toml" } as EvidenceEntry], confidence: 0.9 });
    expect(await ask("format the Python code with black")).not.toContain(LABEL);
  });
});

it("leaves the pack without a question as it was, also with what was said only once", () => {
  say("Format the Python code with black.", [1, 2]);
  say("Answer in short sentences.", [3], { confidence: 0.9 });
  const { text } = compileContext(db, { repo: REPO, session_id: "s1" });
  expect(text.trim().split("\n").sort()).toEqual([
    "", "# Recall: acme/shop", "## Rules", "- Answer in short sentences.", "- Format the Python code with black.",
  ].sort());
});
