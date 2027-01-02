import { describe, expect, it, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import { initStandaloneDb } from "../src/db/client.js";
import { createMemory } from "../src/models/memory.js";
import { buildSessionList, toldLines } from "../src/compiler/session-list.js";
import { mentionsRepoName } from "../src/capture/scope.js";

function freshDb() {
  const db = initStandaloneDb(":memory:");
  onTestFinished(() => { db.$client.close(); });
  return db;
}
beforeEach(() => { vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true"); });
afterEach(() => { vi.unstubAllEnvs(); });

const at = (day: number) => new Date(Date.UTC(2026, 0, 1 + day)).toISOString();
function add(db: ReturnType<typeof freshDb>, text: string, repo: string | undefined, day: number, confirmed = false) {
  return createMemory(db, {
    type: "rule", text, scope: repo ? "repo" : "global", repo, source: "user_correction",
    confidence: confirmed ? 0.9 : 0.5,
    evidence: [
      { type: "session_correction", session: "s0", timestamp: at(day), context: "x" },
      ...(confirmed ? [{ type: "session_correction", session: "s1", timestamp: at(day), context: "x" }] : []),
    ],
    dedupe: false,
  } as never);
}
const joined = (db: ReturnType<typeof freshDb>, repo: string | null) =>
  buildSessionList(db, { repo }).parts.map((p) => p.text).join("\n");

describe("the whole list", () => {
  it("outside a project shows every project, bracketed, oldest first in each group", () => {
    const db = freshDb();
    add(db, "global rule", undefined, 0);
    add(db, "later shop rule", "acme/shop", 2);
    add(db, "earlier shop rule", "acme/shop", 1);
    add(db, "widget rule", "owner/widget", 3);
    const text = joined(db, null);
    expect(text.indexOf("earlier shop rule")).toBeLessThan(text.indexOf("later shop rule"));
    expect(text).toContain("(in the project acme/shop) earlier shop rule");
    expect(text).toContain("(in the project owner/widget) widget rule");
    expect(text).toContain("global rule");
    expect(text).not.toContain("(in the project acme/shop) global rule");
  });

  it("in a project shows other projects only when they name it or an alias", () => {
    const db = freshDb();
    add(db, "own rule", "owner/widget", 0);
    add(db, "mention owner/widget here", "acme/shop", 1);
    add(db, "mention widget here", "acme/shop", 2);
    add(db, "unrelated rule", "acme/shop", 3);
    const text = joined(db, "owner/widget");
    expect(text).toContain("(in the project acme/shop) mention owner/widget here");
    expect(text).toContain("(in the project acme/shop) mention widget here");
    expect(text).not.toContain("unrelated rule");
    expect(text).not.toContain("(in the project owner/widget) own rule");
  });

  it("does not match ordinary words for short names", () => {
    expect(mentionsRepoName("the app crashes", ["acme/app", "app"])).toBe(false);
    expect(mentionsRepoName("the web is slow", ["acme/web", "web"])).toBe(false);
    expect(mentionsRepoName("the web project is slow", ["acme/web", "web"])).toBe(true);
    expect(mentionsRepoName("the neni repo is slow", ["neni"])).toBe(true);
    expect(mentionsRepoName("neni2 is slow", ["neni"])).toBe(false);
    expect(mentionsRepoName("see acme/widget now", ["acme/widget"])).toBe(true);
    for (const text of ["every agent writes notes", "the Manager decides"]) expect(mentionsRepoName(text, ["acme/agent", "agent", "acme/manager", "manager"])).toBe(false);
    for (const text of ["the agent repo has the rules", "push acme/manager today"]) expect(mentionsRepoName(text, ["acme/agent", "agent", "acme/manager", "manager"])).toBe(true);
  });

  it("in a project named app does not show lines that only use the word app", () => {
    const db = freshDb();
    add(db, "own app rule", "acme/app", 0);
    add(db, "the app crashes often", "acme/other", 1);
    add(db, "the app project uses tabs", "acme/other", 2);
    const text = joined(db, "acme/app");
    expect(text).not.toContain("the app crashes often");
    expect(text).toContain("(in the project acme/other) the app project uses tabs");
  });

  it("keeps same words in different projects as two lines, and one for the same place", () => {
    const db = freshDb();
    add(db, "use tabs", "acme/shop", 0);
    add(db, "use tabs", "owner/widget", 1);
    add(db, "use tabs", "owner/widget", 2);
    const text = joined(db, null);
    expect(text.match(/use tabs/g)).toHaveLength(2);
  });

  it("a later line of one project ends nothing that was said for another one, or for all others", () => {
    const db = freshDb();
    add(db, "Deploys go out on Monday.", "owner/widget", 0);
    add(db, "Deploys go out on Monday!", undefined, 1);
    add(db, "Deploys go out on Friday now, no longer on Monday.", "acme/shop", 2);
    const everywhere = joined(db, null);
    for (const line of ["(in the project owner/widget) Deploys go out on Monday.", "Deploys go out on Monday!", "(in the project acme/shop) Deploys go out on Friday now"]) expect(everywhere).toContain(line);
    // In the project itself it ends what holds for all.
    expect(joined(db, "acme/shop")).not.toContain("Deploys go out on Monday!");
    add(db, "Deploys go out on Sunday now, no longer on Monday.", "owner/widget", 3);
    expect(joined(db, null)).not.toContain("(in the project owner/widget) Deploys go out on Monday.");
  });

  it("says what the brackets mean only where there are some", () => {
    const db = freshDb();
    add(db, "use tabs", "acme/shop", 0);
    expect(joined(db, "acme/shop")).not.toContain("in brackets");
    expect(joined(db, null)).toContain("A line with a project in brackets holds for that project");
  });

  it("other programs that ask for a project get nothing that was said for another one", () => {
    const db = freshDb();
    add(db, "own rule", "owner/widget", 0);
    add(db, "rule for all", undefined, 1);
    add(db, "mention widget here", "acme/shop", 2);
    expect(toldLines(db, { repo: "owner/widget", mode: "all" }).map(({ text }) => text)).toEqual(["own rule", "rule for all"]);
  });

  it.each([["for it", "owner/widget"], ["for all", undefined]])("the same words for another project change nothing about those that hold here %s", (_, place) => {
    const db = freshDb();
    add(db, "Widget deploys go out on Monday.", place, 0);
    add(db, "Widget deploys go out on Monday.", "acme/shop", 1, true);
    const list = joined(db, "owner/widget");
    expect(list).toMatch(/Said once so far[^]*2026-01-01 \S+ Widget deploys go out on Monday\./);
    expect(list).not.toContain("acme/shop");
    add(db, "Widget deploys go out on Friday now, no longer on Monday.", "owner/widget", 2);
    expect(joined(db, "owner/widget")).not.toContain("Widget deploys go out on Monday.");
  });

  it("compact keeps in a project what was said for it, before what was said for another one", () => {
    vi.stubEnv("RECALL_SESSION_LIST_COMPACT", "true");
    const db = freshDb();
    const own = Array.from({ length: 70 }, (_, i) => add(db, `widget ${i}`, "owner/widget", i));
    Array.from({ length: 50 }, (_, i) => add(db, `global ${i}`, undefined, 100 + i));
    const others = Array.from({ length: 30 }, (_, i) => add(db, `the widget project ${i}`, "acme/shop", 200 + i));
    const ids = new Set(buildSessionList(db, { repo: "owner/widget" }).parts.flatMap((p) => p.memory_ids));
    expect(own.every((id) => ids.has(id))).toBe(true);
    expect(others.some((id) => ids.has(id))).toBe(false);
  });

  it("compact keeps everywhere lines over project lines when there is no room", () => {
    vi.stubEnv("RECALL_SESSION_LIST_COMPACT", "true");
    const db = freshDb();
    const globals = Array.from({ length: 10 }, (_, i) => add(db, `global ${i}`, undefined, i));
    const projects = Array.from({ length: 130 }, (_, i) => add(db, `project ${i}`, "acme/shop", 100 + i));
    const list = buildSessionList(db, { repo: null });
    const ids = new Set(list.parts.flatMap((p) => p.memory_ids));
    expect(list.parts.flatMap((p) => p.memory_ids)).toHaveLength(120);
    expect(globals.every((id) => ids.has(id))).toBe(true);
    expect(ids.has(projects[0]!)).toBe(false);
    expect(ids.has(projects[129]!)).toBe(true);
    expect(list.omitted_count).toBe(20);
  });
});
