import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSessionList, type ToldLine } from "../src/compiler/session-list.js";
import { handleMemoriesRoutes } from "../src/daemon/routes/memories.js";
import { closeDb, initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { createMemory, rejectMemory } from "../src/models/memory.js";

const REPO = "owner/widget";
let db: RecallDb;

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_SESSION_LIST", undefined);
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-told-")), "test.db"));
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

/** What the user typed on these days. Two sessions are a confirmation. */
function said(text: string, days: string[], more: Record<string, unknown> = {}): string {
  const evidence = days.map((day, i) => ({ type: "session_correction", session: `s${i}`, timestamp: `${day}T09:30:00.000Z`, context: text }));
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo: REPO, source: "user_correction", confidence: days.length > 1 ? 0.9 : 0.5, evidence, dedupe: false, ...more,
  } as never);
}

async function told(query: string): Promise<{ status: number; body: { repo?: string; mode?: string; lines?: ToldLine[]; error?: string } }> {
  let answer = "";
  const res = { statusCode: 0, end: (text: string) => { answer = text; } };
  const url = new URL(`http://127.0.0.1/told${query}`);
  await handleMemoriesRoutes({ req: {} as IncomingMessage, res: res as unknown as ServerResponse, url, path: url.pathname, method: "GET", db });
  return { status: res.statusCode, body: JSON.parse(answer) };
}

describe("what the user told agents, for another program", () => {
  it("gives each line with its time, whether he confirmed it and where it holds", async () => {
    const once = said("Widget stays offline until I say yes.", ["2026-02-01"]);
    const twice = said("Prices of Widget include the tax.", ["2026-01-01", "2026-01-05"]);
    const everywhere = said("Answer in short sentences.", ["2026-01-03"], { scope: "global", repo: undefined });
    said("Gadget is free.", ["2026-01-04"], { repo: "owner/gadget" });
    expect(await told(`?repo=${REPO}`)).toEqual({ status: 200, body: { repo: REPO, mode: "all", lines: [
      { memory_id: everywhere, text: "Answer in short sentences.", said_at: "2026-01-03T09:30:00.000Z", confirmed: false, everywhere: true, replaced_by: null },
      { memory_id: twice, text: "Prices of Widget include the tax.", said_at: "2026-01-05T09:30:00.000Z", confirmed: true, everywhere: false, replaced_by: null },
      { memory_id: once, text: "Widget stays offline until I say yes.", said_at: "2026-02-01T09:30:00.000Z", confirmed: false, everywhere: false, replaced_by: null },
    ] } });
  });

  it.each([
    ["everywhere", ["2026-01-03", "2026-01-06"], ["2026-03-03"], true],
    ["here", ["2026-01-03"], ["2026-03-02", "2026-03-03"], false],
  ])("says of the same words in both places what holds for the confirmed one: %s", async (_, all, here, everywhere) => {
    const ids = [said("Answer in English.", all, { scope: "global", repo: undefined }), said("Answer in English.", here)];
    expect((await told(`?repo=${REPO}`)).body.lines).toEqual([
      { memory_id: ids[everywhere ? 0 : 1], text: "Answer in English.", said_at: "2026-03-03T09:30:00.000Z", confirmed: true, everywhere, replaced_by: null },
    ]);
  });

  it("names the later line when the older one stays without holding any more", async () => {
    const older = said("Always use tabs for indentation.", ["2026-01-01", "2026-01-02"]);
    const later = said("Always use spaces for indentation, no longer tabs.", ["2026-02-01"]);
    expect((await told(`?repo=${REPO}`)).body.lines).toMatchObject([
      { memory_id: older, text: "Always use tabs for indentation.", replaced_by: later },
      { memory_id: later, replaced_by: null },
    ]);
    expect(buildSessionList(db, { repo: REPO }).parts[0]!.text).toContain("Always use tabs for indentation. (no longer holds, see the line of 2026-02-01 ");
  });

  it("holds what stands on the list of a session, and nothing else", async () => {
    said("Always use tabs for indentation.", ["2026-01-01"]);
    said("Always use spaces for indentation, no longer tabs.", ["2026-02-01"]);
    said("The staging server is oak.", ["2026-01-02"], { evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-02T09:30:00.000Z", context: "x", reported_by_agent: true }] });
    rejectMemory(db, said("Deploy on fridays.", ["2026-01-03"]), "user");
    said("Only here.", ["2026-01-04"], { scope: "path", path_scope: "src/api" });
    const { lines } = (await told(`?repo=${REPO}`)).body;
    const list = buildSessionList(db, { repo: REPO }).parts[0]!.text.split("\n").filter((line) => /^\d{4}-/.test(line)).map((line) => line.slice(17));
    expect(lines!.map(({ text }) => text).sort()).toEqual([...list].sort());
    expect(list).toContain("Only here. (only for src/api)");
    expect(list.join()).not.toMatch(/oak|fridays/);
  });

  it("leaves nothing out, also when the list of a session is full", async () => {
    for (let i = 0; i < 150; i += 1) said(`Rule ${i} ${"word ".repeat(70)}`, ["2026-01-01"]);
    expect(buildSessionList(db, { repo: REPO }).omitted_count).toBeGreaterThan(0);
    expect((await told(`?repo=${REPO}`)).body.lines).toHaveLength(150);
  });

  it.each(["widget", "https://github.com/owner/widget.git", "git@github.com:owner/widget.git"])("knows the project as %s too", async (name) => {
    said("Prices of Widget include the tax.", ["2026-01-01"]);
    expect((await told(`?repo=${encodeURIComponent(name)}`)).body).toMatchObject({ repo: REPO, lines: [{ everywhere: false }] });
  });

  it("follows the choice of what agents may see", async () => {
    said("Said once.", ["2026-01-01"]);
    said("Said twice.", ["2026-01-02", "2026-01-03"]);
    vi.stubEnv("RECALL_SESSION_LIST", "confirmed");
    expect((await told(`?repo=${REPO}`)).body).toMatchObject({ mode: "confirmed", lines: [{ text: "Said twice." }] });
    vi.stubEnv("RECALL_SESSION_LIST", "off");
    expect((await told(`?repo=${REPO}`)).body).toEqual({ repo: REPO, mode: "off", lines: [] });
    vi.stubEnv("RECALL_SESSION_LIST", undefined);
    vi.stubEnv("RECALL_HOOK_INJECT_CONTEXT", "false");
    expect((await told(`?repo=${REPO}`)).body).toEqual({ repo: REPO, mode: "off", lines: [] });
  });

  it.each(["", "?repo=", "?repo=Projects"])("asks for a project when there is none: %j", async (query) => {
    expect(await told(query)).toEqual({ status: 400, body: { error: "repo required" } });
  });
});
