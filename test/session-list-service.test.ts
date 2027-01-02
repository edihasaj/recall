import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { initStandaloneDb } from "../src/db/client.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";
import { createMemory } from "../src/models/memory.js";

const tsx = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
const home = mkdtempSync(join(tmpdir(), "recall-session-list-service-"));
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("RECALL_"))),
  HOME: home,
  RECALL_DATA_DIR: join(home, "data"),
  RECALL_EMBEDDINGS_DISABLED: "true",
  RECALL_DISPATCHER_ENABLED: "false",
  RECALL_CLEANUP_ENABLED: "false",
  RECALL_QUALITY_SNAPSHOT_ENABLED: "false",
  RECALL_MAINTENANCE_ENABLED: "false",
  RECALL_REPO_OVERRIDE: "owner/widget",
  RECALL_SESSION_LIST_COMPACT: "true",
};
let daemon: ChildProcess | null = null;
let url = "";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  await new Promise((done) => server.close(done));
  return port;
}

beforeAll(async () => {
  mkdirSync(join(home, "data"));
  const db = initStandaloneDb(join(home, "data", "recall.db"));
  for (let i = 0; i < 200; i += 1) createMemory(db, {
    type: "rule", text: `rule ${i} ${"word ".repeat(30)}`, scope: "repo", repo: "owner/widget",
    source: "user_correction", confidence: 0.9, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }], dedupe: false,
  });
  await flushEmbeddingJobs();
  db.$client.close();
  env.RECALL_PORT = String(await freePort());
  url = `http://127.0.0.1:${env.RECALL_PORT}`;
  daemon = spawn(process.execPath, [tsx, resolve(process.cwd(), "src/daemon.ts")], { env, stdio: "ignore" });
  for (let i = 0; i < 150 && !(await fetch(`${url}/health`).then((r) => r.ok, () => false)); i += 1)
    await new Promise((wait) => setTimeout(wait, 100));
}, 30_000);

afterAll(async () => {
  if (daemon) await new Promise<void>((done) => { daemon!.once("exit", () => done()); daemon!.kill("SIGTERM"); });
  rmSync(home, { recursive: true, force: true });
});

describe("the parts of the session list through the service", () => {
  const ask = (body: unknown) => fetch(`${url}/hook/session-list`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  it("hands out the part that is asked for", async () => {
    const response = await ask({ session_id: "s1", agent: "claude-code", repo: "owner/widget", part: 2 });
    expect(response.status).toBe(200);
    const last = await response.json() as { text: string };
    expect(last).toMatchObject({ part: 2, text: expect.stringContaining("part 2 of"), transport: "daemon" });
    const thirdResponse = await ask({ session_id: "s1", agent: "claude-code", repo: "owner/widget", part: 3 });
    expect(thirdResponse.status).toBe(200);
    expect(((await thirdResponse.json()) as { text?: string }).text).toContain("older ones are not shown");
    const extra = await ask({ session_id: "s1", agent: "claude-code", repo: "owner/widget", part: 4 });
    expect(extra.status).toBe(200);
    expect(await extra.json()).not.toHaveProperty("text");
    expect((await ask({ session_id: "s1", repo: "owner/widget" })).status).toBe(400);
  });

  it("prints it the way the agent reads it", async () => {
    // Let fetch process the daemon's idle socket closure while the two CLI runs finish.
    const run = async (part: string): Promise<string> => {
      const result = promisify(execFile)(process.execPath, [
        tsx, resolve(process.cwd(), "src/cli.ts"), "hook", "session-list", "--part", part, "--claude-code-stdin",
      ], { env, cwd: home, encoding: "utf8", timeout: 25_000 });
      result.child.stdin?.end(JSON.stringify({ session_id: "s2", cwd: home, hook_event_name: "SessionStart", source: "startup" }));
      return (await result).stdout;
    };
    expect(JSON.parse(await run("2"))).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: expect.stringContaining("part 2 of") },
    });
    // There is no fourth part, and then nothing is printed.
    expect(await run("4")).toBe("");
  }, 60_000);

  it("says nothing to the messages of an agent that was started with the opt-out", async () => {
    const answerTo = async (more: NodeJS.ProcessEnv): Promise<string> => {
      const result = promisify(execFile)(process.execPath, [
        tsx, resolve(process.cwd(), "src/cli.ts"), "hook", "prompt", "--claude-code-stdin",
      ], { env: { ...env, ...more }, cwd: home, encoding: "utf8", timeout: 25_000 });
      result.child.stdin?.end(JSON.stringify({ session_id: "s3", cwd: home, hook_event_name: "UserPromptSubmit", prompt: "How are you?" }));
      return (await result).stdout;
    };
    // Only who has got the list is reminded of it.
    await ask({ session_id: "s3", agent: "claude-code", repo: "owner/widget", part: 2 });
    expect(await answerTo({})).toContain("Before you answer");
    expect(await answerTo({ RECALL_HOOK_INJECT_PROMPT: "false" })).toBe("");
  }, 60_000);

  it("gives all of it to another program as data", async () => {
    const response = await fetch(`${url}/told?repo=owner/widget`);
    expect([response.status, (await response.json() as { lines: unknown[] }).lines.length]).toEqual([200, 200]);
  });
});
