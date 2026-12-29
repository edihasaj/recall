import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { closeDb, initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { claudePromptWriter, codexPromptWriter } from "../src/hooks/prompt-writer.js";
import { readClaudeCodePromptInputFromStdin, readCodexPromptInputFromStdin } from "../src/hooks/hook-input.js";
import { handleAgentHttpHook } from "../src/hooks/http-agent.js";
import { handlePromptHook } from "../src/cli/hook.js";
import { isAgentAuthoredPrompt } from "../src/capture/agent-authored.js";
import { confirmMemory, createMemory, queryMemories } from "../src/models/memory.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { claimTask, enqueueExtractRulesFromPrompt, submitTask } from "../src/maintenance/tasks.js";
import { APP_SESSION } from "../src/capture/provenance.js";
import { memoryMaintenanceTasks } from "../src/db/schema.js";
import type { EvidenceEntry } from "../src/types.js";

const REPO = "acme/shop";
const dir = mkdtempSync(join(tmpdir(), "recall-who-typed-"));
/** What a program gives an agent to do: 2,400 characters with a rule in them. */
const TASK = `don't use pip, use uv\n\n${"The shop sells books and toys to schools in town. ".repeat(48)}`.trim();
const REMARK = "don't use pip, use uv";

let counter = 0;
const freshDb = () => initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-who-typed-db-")), `test-${counter++}.db`));
const list = (db: RecallDb) => buildSessionList(db, { repo: REPO }).parts.map((part) => part.text).join("\n");
const said = (session: string, context: string, over = {}): EvidenceEntry =>
  ({ type: "session_correction", session, timestamp: new Date().toISOString(), context, ...over });
const add = (db: RecallDb, evidence: EvidenceEntry[], confidence = 0.5) =>
  createMemory(db, { type: "rule", text: "use uv for the dependencies", scope: "repo", repo: REPO, source: "user_correction", confidence, dedupe: false, evidence });

function rollout(source: unknown, originator?: string): string {
  const path = join(dir, `rollout-2026-10-28T10-00-00-${counter++}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: "session_meta", payload: { source, originator } })}\n`);
  return path;
}

beforeEach(() => { vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true"); vi.stubEnv("RECALL_SESSION_LIST", undefined); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); closeDb(); });

describe("who writes the prompts of a session", () => {
  it.each([
    ["cli", "person"], ["claude-vscode", "person"], ["claude-desktop", "person"], ["t3-code", "person"],
    ["sdk-cli", "program"], ["mcp", "program"], ["claude-code-github-action", "program"],
    ["sdk-ts", null], ["sdk-py", null], ["a-new-app", null], [undefined, null],
  ])("Claude Code started as %s: %s", (start, writer) => {
    expect(claudePromptWriter({ CLAUDE_CODE_ENTRYPOINT: start })).toBe(writer);
  });

  it("nobody types in a Claude session that is not saved, whatever name it inherited", () => {
    expect(claudePromptWriter({ CLAUDE_CODE_ENTRYPOINT: "t3-code", CLAUDE_CODE_STARTER_SAVES_NOTHING: "1" })).toBe("program");
  });

  it.each([
    ["exec", undefined, "program"], ["mcp", undefined, "program"], [{ subagent: { thread_spawn: {} } }, undefined, "program"], ["exec", "Codex Desktop", "program"],
    ["cli", "codex-tui", "person"], ["vscode", "codex_vscode", "person"], ["vscode", "Codex Desktop", "person"], ["vscode", "T3 Code", "person"],
    ["vscode", "a_program", null], ["vscode", undefined, null], ["unknown", "T3 Code", null],
  ])("a Codex thread from %j, opened by %s: %s", (source, originator, writer) => {
    expect(codexPromptWriter(rollout(source, originator))).toBe(writer);
  });

  it("nobody types in a Codex thread that is not saved, but a file that cannot be read says nothing", () => {
    expect(codexPromptWriter(null)).toBe("program");
    for (const path of [undefined, join(dir, "missing.jsonl"), join(dir, "rollout.jsonl.zst")]) expect(codexPromptWriter(path)).toBeNull();
  });

  it("the hook hears it from the start of Claude Code and from the thread of Codex", async () => {
    const read = (reader: () => Promise<unknown>, payload: object) => {
      vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([JSON.stringify({ session_id: "s1", prompt: REMARK, ...payload })]) as never);
      return reader();
    };
    for (const [start, mark] of [["cli", { typed: true }], ["sdk-cli", { automated: true }]] as const) {
      vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", start);
      expect(await read(readClaudeCodePromptInputFromStdin, {})).toMatchObject(mark);
    }
    // Codex does not go by the name that Claude Code left in the shell.
    expect(await read(readCodexPromptInputFromStdin, { transcript_path: rollout("cli") })).toMatchObject({ typed: true });
    expect(await read(readCodexPromptInputFromStdin, { transcript_path: null })).toMatchObject({ automated: true });
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "sdk-ts");
    vi.stubEnv("CLAUDE_CODE_STARTER_SAVES_NOTHING", undefined);
    const nobody = await read(readClaudeCodePromptInputFromStdin, {});
    expect(nobody).not.toHaveProperty("typed");
    expect(nobody).not.toHaveProperty("automated");
  });

  it("and so does the hook over HTTP", async () => {
    const db = freshDb();
    const send = (session_id: string, transcript_path: string | null) =>
      handleAgentHttpHook(db, "codex", "UserPromptSubmit", { session_id, cwd: dir, repo: REPO, prompt: TASK, transcript_path });
    await send("a", null);
    expect(queryMemories(db, {})).toHaveLength(0);
    await send("b", rollout("vscode", "Codex Desktop"));
    expect(list(db)).toContain("uv");
  });
});

describe("a long text is the user's word only where a person types", () => {
  it("when it is typed, and not when nobody knows", async () => {
    for (const typed of [true, undefined]) {
      const db = freshDb();
      await handlePromptHook({ session_id: "s1", repo: REPO, agent: "claude-code", text: TASK, typed }, { db });
      expect(queryMemories(db, {})).toHaveLength(1);
      expect(list(db).includes("uv")).toBe(typed === true);
    }
  });

  it("the same when a model reads it later", () => {
    for (const typed of [true, false]) {
      const db = freshDb();
      const task = enqueueExtractRulesFromPrompt(db, { prompt_id: "p1", raw_prompt: TASK, repo: REPO, path: null, agent: "claude-code", session_id: "s1", typed })!;
      claimTask(db, task, "recall-dispatcher");
      submitTask(db, task, "recall-dispatcher", { rules: [{ text: "Use uv for the dependencies", type: "rule", scope: "repo", confidence: 0.9, durability: "durable" }] });
      expect(queryMemories(db, {})[0]!.evidence[0]).toMatchObject({ context: TASK });
      expect(list(db).includes("uv")).toBe(typed);
    }
  });

  it("and the hook tells the model's task", async () => {
    vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", "false");
    vi.stubEnv("RECALL_OWN_LLM_URL", "http://127.0.0.1:9/v1");
    vi.stubEnv("RECALL_OWN_LLM_MODEL", "small");
    const db = freshDb();
    for (const typed of [true, undefined]) await handlePromptHook({ session_id: `s-${typed}`, repo: REPO, agent: "claude-code", text: TASK, typed }, { db });
    const payloads = db.select().from(memoryMaintenanceTasks).all().map((task) => task.payload as { session_id: string; typed?: boolean });
    expect(payloads.map(({ session_id, typed }) => [session_id, typed])).toEqual([["s-true", true], ["s-undefined", undefined]]);
  });

  it("a short one counts as before", async () => {
    const db = freshDb();
    await handlePromptHook({ session_id: "s1", repo: REPO, agent: "another-agent", text: REMARK }, { db });
    expect(list(db)).toContain("uv");
  });

  it("a task that a program gave in many sessions confirms nothing, also when an older version saved it", () => {
    const db = freshDb();
    const id = add(db, ["a", "b", "c"].map((session) => said(session, TASK)), 0.9);
    expect(list(db)).not.toContain("uv");
    confirmMemory(db, id);
    expect(list(db)).toContain("uv");
  });

  it("what the user typed into the app himself counts at any length", () => {
    const db = freshDb();
    add(db, [said(APP_SESSION, TASK)], 0.9);
    expect(list(db)).toContain("uv");
  });

  it("nor does an agent's report become his word because it came from his terminal", () => {
    const db = freshDb();
    add(db, [said("s1", REMARK, { typed: true, reported_by_agent: true })]);
    expect(list(db)).not.toContain("uv");
  });
});

describe("what programs write in the user's place", () => {
  it.each([
    "Pull request #12 (https://github.com/acme/shop/pull/12) was merged into main by sam as 1a2b3c4, so T3 Code stopped watching it.",
    "Pull request #12 (https://github.com/acme/shop/pull/12) was closed without merging, so T3 Code stopped watching it. If it is reopened, call watch_pull_request to watch it again.",
    "# Autonomous loop check\n\nYou're being invoked on a timer while the user is away or occupied.",
  ])("%j", (text) => expect(isAgentAuthoredPrompt(text)).toBe(true));

  it.each([
    "Pull request #12 was merged into main, so always delete its branch.",
    "Pull request #12 (https://github.com/acme/shop/pull/12) was merged into main. Always delete the branch after that.",
    "# Autonomous loops\n\nNever run them at night.",
  ])("but this is a person: %j", (text) => expect(isAgentAuthoredPrompt(text)).toBe(false));
});
