import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDaemonProviderEnvironment } from "../src/daemon/provider-env.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { readDispatcherHealth } from "../src/doctor/report-health.js";
import { formatDoctorReport } from "../src/doctor/report.js";
import type { DoctorReport } from "../src/doctor/report-types.js";
import { handlePromptHook, handleToolHook } from "../src/hooks/hook-handlers.js";
import { checkLimitMs, endChecks, profileOf } from "../src/llm/check-command.js";
import { OWN_CALL_TIMEOUT_MS, OWN_THOUGHT_TIMEOUT_MS } from "../src/llm/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { OWN_LEASE_SECONDS } from "../src/maintenance/own-retry.js";
import { listTasks } from "../src/maintenance/tasks.js";
import { queryMemories } from "../src/models/memory.js";
import { freshOwnStore, keepEnv, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";
import { endServices, startService } from "./helpers/service.js";

// A program of the user can compare the lines with his message in place of his own model, and ask a stronger one for it.

const MESSAGE = "dont get biased, the private sector pays more and faster";
const MISREAD = "Do not bias toward the private sector.";
const RIGHT = "Do not bias toward the public sector, because the private sector pays more.";
const SESSION = "/Users/me/.claude-work/projects/-Users-me-shop/s1.jsonl";
// The real service does this in a few seconds. A computer with much to do needs longer.
const LONG = { timeout: 50_000, interval: 250 };

keepEnv();
let stub: OwnStub;
let db: RecallDb;
let dir: string;

beforeEach(async () => {
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_OWN_LLM_KEY", "the-key-of-the-server");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", "false");
  dir = mkdtempSync(join(tmpdir(), "recall-check-"));
  db = freshOwnStore();
  stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules: [{ text: MISREAD, type: "rule", scope: "repo", confidence: 0.9, durability: "durable" }] }) } }] } }));
  stub.corrected = { notes: [{ note: 1, fault: null, why: null, text: MISREAD }], left_out: [] };
});
afterEach(async () => {
  endServices();
  closeDb();
  await stub.close();
  vi.unstubAllEnvs();
});

/** A program that gets the question on its standard input. What it is told is kept beside it. */
function program(body: string): void {
  const file = join(dir, "check");
  writeFileSync(file, `#!${process.execPath}\nconst { appendFileSync, readFileSync } = require("node:fs");\nconst asked = JSON.parse(readFileSync(0, "utf8"));\n`
    + `appendFileSync(${JSON.stringify(join(dir, "asked"))}, JSON.stringify({ ...asked, env: process.env }) + "\\n");\n${body}\n`, { mode: 0o755 });
  vi.stubEnv("RECALL_CHECK_COMMAND", file);
}
const asked = (): Array<Record<string, any>> => (existsSync(join(dir, "asked")) ? readFileSync(join(dir, "asked"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
const says = (answer: unknown): string => `process.stdout.write(${JSON.stringify(typeof answer === "string" ? answer : JSON.stringify(answer))});`;

async function read(): Promise<string[]> {
  await handlePromptHook({ text: MESSAGE, repo: "acme/shop", session_id: "s1", agent: "claude-code", typed: true, transcript_path: SESSION }, { db });
  await dispatchPendingTasks(db, { provider: "own", kinds: ["extract_rules_from_prompt"] });
  return queryMemories(db, { repo: "acme/shop" }).map(({ text }) => text);
}
const lastCheck = () => readDispatcherHealth(db.$client.name)!.last_check;

describe("a program that checks the lines", () => {
  it("compares them with the message in place of the own model", async () => {
    program(says({ notes: [{ note: 1, fault: "turned", why: "the other way round", text: RIGHT }], left_out: [] }));
    expect(await read()).toEqual([RIGHT]);
    expect(stub.proofread).toHaveLength(0);
    expect(asked()).toHaveLength(2);
    expect(asked()[0]).toMatchObject({ agent: "claude-code", profile: "/Users/me/.claude-work", repo: "acme/shop", system: expect.stringContaining("You proofread the notes"), user: expect.stringContaining(MESSAGE) });
    expect(lastCheck()).toEqual({ at: expect.any(String), error: null });
  });

  it("gets nothing of the service but what a program needs to run", async () => {
    vi.stubEnv("OPENAI_API_KEY", "a-key-of-somebody");
    program(says({ notes: [], left_out: [] }));
    await read();
    const needed = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];
    // macOS gives this one to each program itself.
    expect(Object.keys(asked()[0]!.env).filter((name) => ![...needed, "__CF_USER_TEXT_ENCODING"].includes(name))).toEqual([]);
    expect(JSON.stringify(asked())).not.toMatch(/the-key-of-the-server|a-key-of-somebody/);
  });

  it.skipIf(process.platform === "win32")("leaves nothing behind that it has started, and nobody waits for that", async () => {
    program(`const child = require("node:child_process").spawn("sleep", ["60"], { stdio: "inherit" });\nchild.unref();\nrequire("node:fs").writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(child.pid));\n${says({ notes: [{ note: 1, fault: "turned", why: "the other way round", text: RIGHT }] })}`);
    expect(await read()).toEqual([RIGHT]);
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  });

  it.skipIf(process.platform === "win32")("listens to nobody any more who writes without an end in a group of his own", async () => {
    program(`const child = require("node:child_process").spawn("yes", { detached: true, stdio: ["ignore", "inherit", "ignore"] });\nchild.unref();\nrequire("node:fs").writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(child.pid));`);
    expect(await read()).toEqual([MISREAD]);
    expect(lastCheck()?.error).toBe("it wrote too much");
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  });

  it.skipIf(process.platform === "win32")("is ended only once, because somebody else can have its number later", async () => {
    vi.stubEnv("RECALL_CHECK_TIMEOUT_MS", "500");
    const ended = vi.spyOn(process, "kill");
    program("setTimeout(() => {}, 60_000);");
    await read();
    endChecks();
    const groups = ended.mock.calls.filter(([, signal]) => signal === "SIGKILL").map(([group]) => group);
    ended.mockRestore();
    expect([groups.length, new Set(groups).size]).toEqual([2, 2]);
  });

  it.skipIf(process.platform === "win32")("ends with the service", async () => {
    program(`require("node:fs").writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));\nsetTimeout(() => {}, 600_000);`);
    const service = await startService(dir, { RECALL_CHECK_COMMAND: process.env.RECALL_CHECK_COMMAND });
    await service.type({ text: MESSAGE, agent: "claude-code", transcript_path: SESSION });
    await vi.waitFor(() => expect(existsSync(join(dir, "pid"))).toBe(true), LONG);
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    expect(process.kill(pid, 0)).toBe(true);
    await service.stop();
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), LONG);
  }, 180_000);

  it("does not let a message wait that he types while another one is read", async () => {
    program(`Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_200);\n${says({ notes: [], left_out: [] })}`);
    const service = await startService(dir, { RECALL_CHECK_COMMAND: process.env.RECALL_CHECK_COMMAND });
    await service.type({ text: MESSAGE, agent: "claude-code", transcript_path: SESSION });
    await vi.waitFor(() => expect(asked()).toHaveLength(1), LONG);
    await service.type({ text: "the shop in peja closes at noon on saturdays", agent: "claude-code", transcript_path: SESSION });
    await vi.waitFor(() => expect(service.tasks().map(({ status }) => status)).toEqual(["completed", "completed"]), LONG);
    await service.stop();
  }, 180_000);

  it("reads what had to wait when its time has come, without a new message", async () => {
    const service = await startService(dir, {});
    stub.respond(() => ({ status: 503, json: {} }));
    await service.type({ text: MESSAGE, agent: "claude-code" });
    await vi.waitFor(() => expect(service.tasks()).toMatchObject([{ status: "pending", not_before: expect.any(String) }]), LONG);
    // A quarter of an hour is too long for a test. The next round sees the new time.
    service.putOff(new Date(Date.now() + 7_000).toISOString());
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: '{"rules":[]}' } }] } }));
    await service.type({ text: "the shop in peja closes at noon on saturdays", agent: "claude-code" });
    await vi.waitFor(() => expect(service.tasks().map(({ status }) => status)).toEqual(["completed", "completed"]), LONG);
    await service.stop();
  }, 180_000);

  it.each([
    ["ends with a fault", "process.exit(3);", "it ended with 3"],
    ["answers and ends with a fault", `${says({ notes: [] })}\nprocess.exitCode = 1;`, "it ended with 1"],
    ["says something that is no answer", says("I cannot do that."), "no answer that can be used"],
    ["answers without notes", says({ error: "limit reached" }), "no answer that can be used"],
    ["writes without an end", "const more = () => process.stdout.write('x'.repeat(65_536), more); more();", "it wrote too much"],
    ["takes too long", "setTimeout(() => {}, 60_000);", "it took too long"],
  ])("is no loss when it %s: then the own model is asked", async (_, body, error) => {
    vi.stubEnv("RECALL_CHECK_TIMEOUT_MS", "1500");
    program(body);
    expect(await read()).toEqual([MISREAD]);
    expect(stub.proofread).toHaveLength(2);
    expect(listTasks(db, { status: "pending" })).toHaveLength(0);
    expect(lastCheck()?.error).toBe(error);
  });

  it.each([["is not there", "/nowhere/check", "it could not be started"], ["is no absolute path", "check", "RECALL_CHECK_COMMAND is no absolute path"]])("is no loss when it %s", async (_, command, error) => {
    vi.stubEnv("RECALL_CHECK_COMMAND", command);
    expect(await read()).toEqual([MISREAD]);
    expect(stub.proofread).toHaveLength(2);
    expect(lastCheck()?.error).toBe(error);
  });

  it.skipIf(process.platform === "win32")("takes along what it has started when it takes too long", async () => {
    vi.stubEnv("RECALL_CHECK_TIMEOUT_MS", "1500");
    program(`const { pid } = require("node:child_process").spawn("sleep", ["60"]);\nrequire("node:fs").writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(pid));\nsetTimeout(() => {}, 60_000);`);
    await read();
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
  });

  it("is asked nothing else, and nothing at all without the setting", async () => {
    program(says({ notes: [], left_out: [] }));
    await read();
    expect(asked().every(({ system }) => system.startsWith("You proofread the notes"))).toBe(true);
    const before = asked().length;
    vi.stubEnv("RECALL_CHECK_COMMAND", " ");
    closeDb();
    db = freshOwnStore();
    expect(await read()).toEqual([MISREAD]);
    expect([asked().length, lastCheck()]).toEqual([before, null]);
  });

  it("knows the account also for an answer on a card", async () => {
    await handlePromptHook({ text: "look at the shop", repo: "acme/shop", session_id: "s1", agent: "claude-code", typed: true, transcript_path: SESSION }, { db });
    await handleToolHook({ name: "AskUserQuestion", exit_code: 0, repo: "acme/shop", session_id: "s1", agent: "claude-code", typed: true, transcript_path: SESSION, answers: [{ asked: "Shall the shop close on Sundays?", text: "yes, always close it on Sundays from now on", picked: false }] }, { db });
    expect(listTasks(db, {}).map(({ payload }) => payload.profile)).toEqual(["/Users/me/.claude-work", "/Users/me/.claude-work"]);
  });
});

it.each([
  [SESSION, "/Users/me/.claude-work"],
  ["/Users/me/projects/x/.claude/projects/-x/1.jsonl", "/Users/me/projects/x/.claude"],
  ["/Users/me/.codex/sessions/2027/01/02/rollout-1.jsonl", "/Users/me/.codex"],
  ["C:\\Users\\me\\.claude\\projects\\-x\\1.jsonl", "C:\\Users\\me\\.claude"],
  ["/Users/me/.gemini/antigravity-cli/brain/5d1c/.system_generated/logs/transcript_full.jsonl", "/Users/me/.gemini"],
  ["/Users/me/.t3/userdata/providers/antigravity/ac0a/antigravity-acp/brain/5d1c/.system_generated/logs/transcript_full.jsonl", "/Users/me/.t3/userdata/providers/antigravity/ac0a"],
  ["/Users/me/brain/5d1c/1.jsonl", undefined],
  ["/tmp/1.jsonl", undefined], [null, undefined], [undefined, undefined],
])("takes the folder of the account from %s", (path, folder) => expect(profileOf(path)).toBe(folder));

it.each([["1500", 1_500], ["600000", 120_000], ["long", 120_000], ["-5", 120_000], ["0", 120_000], [undefined, 120_000]])("waits for %s no longer than the claim time allows", (setting, limit) => {
  vi.stubEnv("RECALL_CHECK_TIMEOUT_MS", setting);
  expect(checkLimitMs()).toBe(limit);
});

it("has its place in the settings of the service, in the claim time and in the doctor", () => {
  expect(resolveDaemonProviderEnvironment({ RECALL_CHECK_COMMAND: "/usr/local/bin/check" })).toEqual({ RECALL_CHECK_COMMAND: "/usr/local/bin/check" });
  expect(OWN_LEASE_SECONDS).toBeGreaterThanOrEqual((9 * OWN_CALL_TIMEOUT_MS + 2 * (OWN_THOUGHT_TIMEOUT_MS + 120_000)) / 1000 + 60);
  const doctor = (last_check: { at: string; error: string | null } | null) => formatDoctorReport({
    db_path: "/tmp/recall.db", db_user_version: 17, db_target_version: 17, embeddings: null, launchd: null, systemd: null, agents: [], upgrade: { available: false, reasons: [] }, cleanup: null,
    dispatcher: { providers_configured: ["own"], selected_provider: "own", own_issue: null, own_server: "ok", pending_tasks: {}, last_dispatch_at: null, last_dispatch_outcome: null, last_check },
    app_registrations: { supported: false, installed_registered: false, stray_paths: [] },
  } as unknown as DoctorReport);
  expect(doctor({ at: "2027-01-02T10:00:00.000Z", error: null })).toContain("Check command: 2027-01-02T10:00:00 (it answered)");
  expect(doctor({ at: "2027-01-02T10:00:00.000Z", error: "it took too long" })).toContain("(no answer, so the own model checked: it took too long)");
  expect(doctor(null)).not.toContain("Check command");
});
