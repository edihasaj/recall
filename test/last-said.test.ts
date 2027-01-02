import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastSaidAt } from "../src/capture/provenance.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { closeDb, initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { applyExtractRulesFromPrompt } from "../src/maintenance/appliers.js";
import { runDeterministicCleanup } from "../src/maintenance/cleanup.js";
import { enqueueExtractRulesFromPrompt } from "../src/maintenance/task-producers.js";
import { getTask } from "../src/maintenance/tasks.js";
import { appendEvidence, confirmMemory, createMemory, getMemory, queryMemories } from "../src/models/memory.js";
import type { EvidenceEntry } from "../src/types.js";

// Of two lines that contradict each other the later one holds. So each memory has to know when the
// user said it last: by himself, also a second time in the same session, and when he typed it, not
// when a model came to read it.

const REPO = "acme/shop";
const MONDAY = "2027-01-04T09:00:00.000Z";
const TUESDAY = "2027-01-05T09:00:00.000Z";
const FRIDAY = "2027-01-08T09:00:00.000Z";
let db: RecallDb;

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.useFakeTimers({ now: new Date(MONDAY), toFake: ["Date"] });
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-last-said-")), "recall.db"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  closeDb();
});

type Typed = Extract<EvidenceEntry, { type: "session_correction" }>;
const said = (timestamp: string, more: Partial<Typed> = {}): Typed =>
  ({ type: "session_correction", session: "s1", timestamp, context: "typed", ...more });
const save = (evidence: EvidenceEntry[]): string => createMemory(db, {
  type: "rule", text: "Use tabs.", scope: "repo", repo: REPO, source: "user_correction", confidence: 0.5, evidence, dedupe: false,
});
const last = (id: string): string => new Date(lastSaidAt(getMemory(db, id)!)).toISOString();

describe("when the user last said something", () => {
  it("is the newest thing he wrote, in whatever order it was stored", () => {
    expect(last(save([said(FRIDAY, { session: "s2" }), said(MONDAY)]))).toBe(FRIDAY);
  });

  it("is not when an agent reported it, or a program wrote it", () => {
    expect(last(save([
      said(MONDAY),
      said(FRIDAY, { session: "s2", reported_by_agent: true }),
      said(FRIDAY, { session: "s3", context: "<task-notification>done</task-notification>" }),
      { type: "tool_failure", session: "s4", timestamp: FRIDAY } as never,
    ]))).toBe(MONDAY);
  });

  it("is also when he confirmed it", () => {
    const id = save([said(MONDAY)]);
    vi.setSystemTime(new Date(FRIDAY));
    confirmMemory(db, id);
    expect(last(id)).toBe(FRIDAY);
  });

  it("is when it was saved, for what he never said", () => {
    expect(last(save([said(FRIDAY, { reported_by_agent: true })]))).toBe(MONDAY);
    expect(last(save([said("no time at all")]))).toBe(MONDAY);
  });
});

describe("what he says again in the same session", () => {
  it("counts once, and is said now", () => {
    const id = save([said(MONDAY)]);
    appendEvidence(db, id, said(TUESDAY));
    appendEvidence(db, id, said(FRIDAY, { context: "typed again" }));
    expect(getMemory(db, id)!.evidence).toEqual([said(MONDAY, { said_again_at: FRIDAY })]);
    expect(last(id)).toBe(FRIDAY);
  });

  it("is said again in that session, not in the one before", () => {
    const id = save([said(MONDAY, { session: "s0" }), said(MONDAY)]);
    appendEvidence(db, id, said(FRIDAY));
    expect(getMemory(db, id)!.evidence).toEqual([said(MONDAY, { session: "s0" }), said(MONDAY, { said_again_at: FRIDAY })]);
  });

  it("counts with its own last time, when it comes from another memory", () => {
    const id = save([said(MONDAY)]);
    appendEvidence(db, id, said(MONDAY, { said_again_at: FRIDAY }));
    expect(getMemory(db, id)!.evidence).toEqual([said(MONDAY, { said_again_at: FRIDAY })]);
  });

  it("is not earlier because an older message was read later", () => {
    const id = save([said(MONDAY, { said_again_at: FRIDAY })]);
    appendEvidence(db, id, said(TUESDAY));
    expect(last(id)).toBe(FRIDAY);
  });

  it("is not said by an agent of that session", () => {
    const id = save([said(MONDAY)]);
    appendEvidence(db, id, said(FRIDAY, { reported_by_agent: true }));
    expect(getMemory(db, id)!.evidence).toEqual([said(MONDAY)]);
  });

  it("belongs to his own words when an agent had reported it there too", () => {
    const report = said(MONDAY, { reported_by_agent: true });
    const id = save([report]);
    appendEvidence(db, id, said(TUESDAY));
    appendEvidence(db, id, said(FRIDAY));
    expect(getMemory(db, id)!.evidence).toEqual([report, said(TUESDAY, { said_again_at: FRIDAY })]);
  });

  it("changes nothing in another session", () => {
    const id = save([said(MONDAY)]);
    appendEvidence(db, id, said(FRIDAY, { session: "s2" }));
    expect(getMemory(db, id)!.evidence).toEqual([said(MONDAY), said(FRIDAY, { session: "s2" })]);
  });
});

describe("the same words in two entries", () => {
  it("become one that knows when he said the other one, and nothing of what an agent reported", () => {
    const [first, second, reported] = [said(MONDAY), said(FRIDAY, { session: "s2" }), said(FRIDAY, { session: "s3", reported_by_agent: true })];
    const ids = [save([first]), save([second, reported])];
    runDeterministicCleanup(db, { dryRun: false, only: "dedupe_exact_merge" });
    expect(ids.map((id) => getMemory(db, id)!.status)).toEqual(["candidate", "rejected"]);
    expect(getMemory(db, ids[0]!)!.evidence).toEqual([first, second]);
    expect(last(ids[0]!)).toBe(FRIDAY);
  });
});

describe("a message that a model reads later", () => {
  const type = (text: string, at: string, session_id: string, repo = REPO): string => {
    vi.setSystemTime(new Date(at));
    return enqueueExtractRulesFromPrompt(db, {
      prompt_id: `${session_id}-${text}`, raw_prompt: text, repo, path: null, agent: "claude-code", session_id,
    })!;
  };
  const read = (task: string, text: string, at: string, scope = "repo"): void => {
    vi.setSystemTime(new Date(at));
    applyExtractRulesFromPrompt(db, getTask(db, task)!, {
      rules: [{ text, type: "decision", scope, confidence: 0.9, durability: "durable" }],
    } as never);
  };

  it("was said when it was typed, so that the change of Tuesday is not older than the wish of Monday", () => {
    const wish = type("deploys go to harbor-02", MONDAY, "s1");
    const change = type("deploys go to harbor-07 now", TUESDAY, "s2");
    read(change, "Deploys go to harbor-07.", TUESDAY);
    read(wish, "Deploys go to harbor-02.", FRIDAY);
    const lines = buildSessionList(db, { repo: REPO }).parts[0]!.text.split("\n").slice(-2);
    expect(lines.map((line) => line.slice("2027-01-04 10:00 ".length))).toEqual(["Deploys go to harbor-02.", "Deploys go to harbor-07."]);
  });

  it("is said again when it holds for every project, in whichever one he says it", () => {
    for (const [at, session, repo] of [[MONDAY, "s1", REPO], [TUESDAY, "s2", REPO], [FRIDAY, "s3", "acme/office"]] as const) {
      read(type("no meetings on fridays, in all projects", at, session, repo), "Plan no meetings on Fridays, in any project.", at, "global");
      const [line, ...others] = queryMemories(db, {});
      expect([last(line!.id), line!.repo, others]).toEqual([at, null, []]);
    }
  });

  it("still puts away what only an agent reported since then", () => {
    vi.setSystemTime(new Date(TUESDAY));
    const report = createMemory(db, {
      type: "rule", text: "Use pnpm as the package manager.", scope: "repo", repo: REPO, source: "user_correction", confidence: 0.5,
      evidence: [said(TUESDAY, { session: "s2", reported_by_agent: true })], dedupe: false,
    });
    const wish = type("use npm here", MONDAY, "s1");
    read(wish, "Use npm as the package manager.", FRIDAY);
    expect(getMemory(db, report)!.status).toBe("rejected");
  });

  it("does not put away the tool that he chose since then", () => {
    const wish = type("use npm here", MONDAY, "s1");
    const change = type("use pnpm here, not npm", TUESDAY, "s2");
    read(change, "Use pnpm as the package manager, not npm.", TUESDAY);
    read(wish, "Use npm as the package manager.", FRIDAY);
    expect(queryMemories(db, { repo: REPO, status: "candidate" }).map(({ text }) => text)).toContain("Use pnpm as the package manager, not npm.");
  });
});
