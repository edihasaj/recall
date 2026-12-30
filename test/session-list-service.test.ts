import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { initStandaloneDb } from "../src/db/client.js";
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
  for (let i = 0; i < 120; i += 1) createMemory(db, {
    type: "rule", text: `rule ${i} ${"word ".repeat(30)}`, scope: "repo", repo: "owner/widget",
    source: "user_correction", confidence: 0.9, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }], dedupe: false,
  });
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
    expect(await response.json()).toMatchObject({ part: 2, text: expect.stringContaining("part 2 of"), transport: "daemon" });
    expect((await ask({ session_id: "s1", repo: "owner/widget" })).status).toBe(400);
  });

  it("prints it the way the agent reads it", () => {
    const run = (part: string) => spawnSync(process.execPath, [
      tsx, resolve(process.cwd(), "src/cli.ts"), "hook", "session-list", "--part", part, "--claude-code-stdin",
    ], { env, cwd: home, encoding: "utf8", input: JSON.stringify({ session_id: "s2", cwd: home, hook_event_name: "SessionStart", source: "startup" }) });
    const second = run("2");
    expect(second.status).toBe(0);
    expect(JSON.parse(second.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: expect.stringContaining("part 2 of") },
    });
    // There is no fourth part, and then nothing is printed.
    expect(run("4")).toMatchObject({ status: 0, stdout: "" });
  }, 60_000);

  it("gives all of it to another program as data", async () => {
    const response = await fetch(`${url}/told?repo=owner/widget`);
    expect([response.status, (await response.json() as { lines: unknown[] }).lines.length]).toEqual([200, 120]);
  });
});
