import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDaemonProviderEnvironment } from "../src/daemon/provider-env.js";
import { closeDb, initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { readDispatcherHealth } from "../src/doctor/report-health.js";
import { formatDoctorReport } from "../src/doctor/report.js";
import type { DoctorReport } from "../src/doctor/report-types.js";
import { handlePromptHook, handleToolHook } from "../src/hooks/hook-handlers.js";
import { checkLimitMs, profileOf } from "../src/llm/check-command.js";
import { OWN_CALL_TIMEOUT_MS, OWN_THOUGHT_TIMEOUT_MS } from "../src/llm/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { OWN_LEASE_SECONDS } from "../src/maintenance/own-retry.js";
import { listTasks } from "../src/maintenance/tasks.js";
import { queryMemories } from "../src/models/memory.js";
import { freshOwnStore, keepEnv, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// A program of the user can compare the lines with his message in place of his own model, and ask a stronger one for it.

const MESSAGE = "dont get biased, the private sector pays more and faster";
const MISREAD = "Do not bias toward the private sector.";
const RIGHT = "Do not bias toward the public sector, because the private sector pays more.";
const SESSION = "/Users/me/.claude-work/projects/-Users-me-shop/s1.jsonl";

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
    expect(asked()[0]).toMatchObject({ agent: "claude-code", profile: "/Users/me/.claude-work", system: expect.stringContaining("You proofread the notes"), user: expect.stringContaining(MESSAGE) });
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

  it.skipIf(process.platform === "win32")("ends with the service", async () => {
    program(`require("node:fs").writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));\nsetTimeout(() => {}, 60_000);`);
    const settings = Object.fromEntries(["URL", "MODEL", "KEY"].map((name) => [`RECALL_OWN_LLM_${name}`, process.env[`RECALL_OWN_LLM_${name}`]]));
    const quiet = Object.fromEntries(["CLEANUP", "QUALITY_SNAPSHOT", "MAINTENANCE"].map((name) => [`RECALL_${name}_ENABLED`, "false"]));
    mkdirSync(join(dir, "data"));
    db = initStandaloneDb(join(dir, "data", "recall.db"));
    await handlePromptHook({ text: MESSAGE, repo: "acme/shop", session_id: "s1", agent: "claude-code", typed: true, transcript_path: SESSION }, { db });
    db.$client.close();
    const port = await new Promise<number>((done) => { const one = createServer().listen(0, "127.0.0.1", () => { const at = (one.address() as { port: number }).port; one.close(() => done(at)); }); });
    // Without the wrapper of tsx, which ends in another way than the service does.
    const service = spawn(process.execPath, ["--import", "tsx", resolve("src/daemon.ts")], {
      stdio: "ignore", env: { PATH: process.env.PATH, HOME: dir, RECALL_DATA_DIR: join(dir, "data"), RECALL_PORT: String(port), RECALL_EMBEDDINGS_DISABLED: "true", RECALL_CHECK_COMMAND: process.env.RECALL_CHECK_COMMAND, ...settings, ...quiet },
    });
    try {
      await vi.waitFor(async () => {
        await fetch(`http://127.0.0.1:${port}/dispatch/wake`, { method: "POST" });
        expect(existsSync(join(dir, "pid"))).toBe(true);
      }, { timeout: 15_000, interval: 200 });
      const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
      expect(process.kill(pid, 0)).toBe(true);
      await new Promise((done) => { service.once("exit", done); service.kill("SIGTERM"); });
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3_000 });
    } finally {
      service.kill("SIGKILL");
    }
  });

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
