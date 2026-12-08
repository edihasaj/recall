import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

// Each route used to pass a missing body field straight into a handler that
// threw, so an empty request got a 500 and Sentry recorded a false error.
const ROUTES: Array<{ path: string; missing: string }> = [
  { path: "/feedback", missing: "memory_id, session_id, outcome" },
  { path: "/signal", missing: "memory_id, signal_type" },
  { path: "/eval/start", missing: "repo" },
  { path: "/eval/increment", missing: "session_id, field" },
  { path: "/correct", missing: "text" },
  { path: "/review", missing: "feedback" },
];

let daemon: ChildProcess | null = null;
let baseUrl = "";
let dataDir = "";

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("no port"));
      server.close(() => resolvePort(address.port));
    });
  });
}

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(`${url}/health`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((wait) => setTimeout(wait, 100));
  }
  throw new Error("daemon did not become ready");
}

beforeAll(async () => {
  const port = await getFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  dataDir = mkdtempSync(join(tmpdir(), "recall-daemon-fields-"));
  daemon = spawn(process.execPath, [
    resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs"),
    resolve(process.cwd(), "src/daemon.ts"),
  ], {
    env: {
      ...process.env,
      RECALL_PORT: String(port),
      RECALL_DATA_DIR: dataDir,
      RECALL_EMBEDDINGS_DISABLED: "true",
      RECALL_DISPATCHER_ENABLED: "false",
      RECALL_CLEANUP_ENABLED: "false",
      RECALL_QUALITY_SNAPSHOT_ENABLED: "false",
      RECALL_MAINTENANCE_ENABLED: "false",
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  await waitForHealth(baseUrl);
}, 30_000);

afterAll(async () => {
  if (daemon && !daemon.killed) {
    await new Promise<void>((done) => {
      daemon!.once("exit", () => done());
      daemon!.kill("SIGTERM");
      setTimeout(() => daemon?.kill("SIGKILL"), 3_000).unref?.();
    });
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe("daemon routes reject missing required fields", () => {
  it.each(ROUTES)("POST $path with an empty body answers 400", async ({ path, missing }) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: `missing required field(s): ${missing}` });
  });

  it("treats a blank string as missing", async () => {
    const response = await fetch(`${baseUrl}/correct`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    });
    expect(response.status).toBe(400);
  });
});
