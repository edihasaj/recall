import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handlePromptHook, handleSessionListHook, handleSessionStartHook } from "../src/cli/hook.js";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { confirmMemory, createMemory, queryMemories, type CreateMemoryInput } from "../src/models/memory.js";
import { renderSaidAt } from "../src/compiler/context-render.js";
import { buildSessionList, SESSION_LIST_CONFIRMED_HEADING, SESSION_LIST_REMINDER, SESSION_LIST_WAITING_HEADING } from "../src/compiler/session-list.js";

// A chat does not have to be about a project. What the user told agents about working with them holds there as well.

let db: ReturnType<typeof initStandaloneDb>;
beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  for (const name of ["RECALL_SESSION_LIST", "RECALL_HOOK_INJECT_CONTEXT", "RECALL_HOOK_INJECT_PROMPT"]) vi.stubEnv(name, undefined);
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-no-project-")), "test.db"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
});

const said = (session: string) => ({ type: "session_correction" as const, session, timestamp: "2027-01-04T09:00:00.000Z", context: "typed" });
const SAID_AT = renderSaidAt(Date.parse("2027-01-04T09:00:00.000Z"));
function tell(text: string, more: Partial<CreateMemoryInput> = {}): void {
  createMemory(db, { type: "rule", text, scope: "global", source: "user_correction", confidence: 0.5, evidence: [said("a")], ...more });
}
const everywhere = (): void => {
  tell("Answer in short sentences.", { confidence: 0.9, evidence: [said("a"), said("b")] });
  tell("Ask before you send a mail.");
  tell("Use tabs in the shop.", { scope: "repo", repo: "acme/shop" });
  tell("Run the seed script first.", { capture_context: { scope_unresolved: true, scope_reason: "tool name" } });
};
const start = async (more: { repo?: string; repo_path?: string; source?: string } = {}) =>
  (await handleSessionStartHook({ session_id: "s1", agent: "claude-code", ...more }, { db })).injection?.text;
const nextMessage = async () => (await handlePromptHook({ session_id: "s1", agent: "claude-code", text: "what is left for today" }, { db })).injection?.text;

describe("a session outside of any project", () => {
  it("gets what holds everywhere and the lines of projects, with their project in brackets", async () => {
    everywhere();
    const [intro, ...groups] = (await start())!.split("\n\n");
    expect(intro).toMatch(/^Recall: what the user has told you about working with them\. .* Follow it without asking which one is right\. A line with a project in brackets holds for that project, also when you work on it from here\.$/);
    expect(groups).toEqual([
      `${SESSION_LIST_CONFIRMED_HEADING}\n${SAID_AT} Answer in short sentences.`,
      // For which project he said the second one nobody knows. Here it stands as he said it.
      `${SESSION_LIST_WAITING_HEADING}\n${SAID_AT} Ask before you send a mail.\n${SAID_AT} Run the seed script first.\n${SAID_AT} (in the project acme/shop) Use tabs in the shop.`,
    ]);
    expect(await nextMessage()).toBe(SESSION_LIST_REMINDER);
  });

  it("gets what he also said in a project with its project only", async () => {
    tell("Use tabs.", { capture_context: { scope_unresolved: true, scope_reason: "tool name" } });
    tell("Use tabs.", { scope: "repo", repo: "acme/shop" });
    expect((await start())!.split("\n").filter((line) => line.includes("Use tabs."))).toEqual([`${SAID_AT} (in the project acme/shop) Use tabs.`]);
  });

  it("gets what he said there in two sessions as confirmed, also when he said it for one project, too", () => {
    tell("Use tabs.", { capture_context: { scope_unresolved: true }, confidence: 0.9, evidence: [said("a"), said("b")] });
    tell("Use tabs.", { scope: "repo", repo: "acme/shop" });
    expect(buildSessionList(db, { repo: null }).parts[0]!.text).toContain(SESSION_LIST_CONFIRMED_HEADING);
  });

  it("gets what he confirmed for all of them as confirmed, like each project, also when one has the same words", () => {
    tell("Use tabs.", { capture_context: { scope_unresolved: true } });
    confirmMemory(db, queryMemories(db, {})[0]!.id);
    tell("Use tabs.", { scope: "repo", repo: "acme/shop" });
    for (const repo of [null, "acme/shop"]) expect(buildSessionList(db, { repo }).parts[0]!.text).toContain(SESSION_LIST_CONFIRMED_HEADING);
  });

  it("gets the line of a project, and the reminder of it, when nothing holds everywhere", async () => {
    tell("Use tabs in the shop.", { scope: "repo", repo: "acme/shop" });
    expect(await start()).toContain(`(in the project acme/shop) Use tabs in the shop.`);
    expect(await nextMessage()).toBe(SESSION_LIST_REMINDER);
  });

  it("gets nothing, and no reminder of it, when there is no line at all", async () => {
    expect(await start()).toBeUndefined();
    expect(await nextMessage()).toBeUndefined();
  });

  it("gets it once, and the list of a project when it goes on in one", async () => {
    everywhere();
    expect(await start()).toContain("Ask before you send a mail.");
    expect(await start({ source: "resume" })).toBeUndefined();
    const inShop = await start({ source: "resume", repo: "acme/shop" });
    expect(inShop).toMatch(/^Recall \(acme\/shop\): what the user has told you about this project and about working with them\./);
    expect(inShop).toContain("Use tabs in the shop.");
    expect(inShop).not.toContain("Run the seed script first.");
  });

  it("gets a long list in parts", async () => {
    for (let i = 0; i < 90; i += 1) tell(`Rule ${i}: ${"word ".repeat(25)}`);
    expect(await start()).toMatch(/^Recall, part 1 of 2: /);
    const second = await handleSessionListHook({ session_id: "s1", agent: "claude-code", part: 2 }, { db });
    expect(second).toMatchObject({ repo: null, part: 2, total_parts: 2, text: expect.stringMatching(/^Recall, part 2 of 2: /) });
  });

  // "Projects" is the folder above all projects, also when somebody has made a repository of it. "shop" has no owner in its name.
  it.each([["Projects", null], ["shop", "shop"]])("gets the parts of one list when the project is called %j", async (name, listed) => {
    for (let i = 0; i < 90; i += 1) tell(`Rule ${i}: ${"word ".repeat(25)}`);
    tell("Use tabs in there.", { scope: "repo", repo: name });
    const repo_path = join(mkdtempSync(join(tmpdir(), "recall-folder-")), name);
    execFileSync("git", ["init", "-q", repo_path]);
    const where = listed ? { repo: name } : { repo_path };
    const heading = (part: number) => `Recall${listed ? ` (${listed})` : ""}, part ${part} of 2: `;
    const first = await start(where);
    const second = await handleSessionListHook({ session_id: "s1", agent: "claude-code", part: 2, ...where }, { db });
    expect([first, second.text].map((text) => text!.slice(0, text!.indexOf(": ") + 2))).toEqual([heading(1), heading(2)]);
    // A project line is shown outside a project too, with its project in brackets.
    expect([first, second.text].join("\n").includes("Use tabs in there.")).toBe(true);
  });

  it("gets none when the list is switched off", async () => {
    vi.stubEnv("RECALL_SESSION_LIST", "off");
    everywhere();
    expect(await start()).toBeUndefined();
  });
});
