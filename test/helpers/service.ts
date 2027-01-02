import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

// The real service as a process of its own, with a home and a store in a folder of the test, and the settings of the
// own model that the test has.

const services: ChildProcess[] = [];
/** Nothing of a test goes on after it, also when it has failed. */
export const endServices = (): void => services.splice(0).forEach((service) => service.kill("SIGKILL"));

export interface Service {
  /** What he types in an agent, as the hook hands it over. */
  type: (message: { text: string; agent: string; transcript_path?: string }) => Promise<void>;
  tasks: () => Array<{ status: string; not_before: string | null }>;
  /** Changes until when each message waits. */
  putOff: (until: string) => void;
  stop: () => Promise<void>;
}

export async function startService(home: string, more: NodeJS.ProcessEnv): Promise<Service> {
  const data = join(home, "data");
  mkdirSync(data);
  const settings = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("RECALL_OWN_LLM_")));
  const quiet = Object.fromEntries(["CLEANUP", "QUALITY_SNAPSHOT", "MAINTENANCE", "RELIABILITY_PROBE"].map((name) => [`RECALL_${name}_ENABLED`, "false"]));
  const port = await freePort();
  // Without the wrapper of tsx, which ends in another way than the service does.
  const service = spawn(process.execPath, ["--import", "tsx", resolve("src/daemon.ts")], {
    stdio: "ignore", env: { PATH: process.env.PATH, HOME: home, RECALL_DATA_DIR: data, RECALL_PORT: String(port), RECALL_EMBEDDINGS_DISABLED: "true", ...settings, ...quiet, ...more },
  });
  services.push(service);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150 && !(await fetch(`${url}/health`).then((r) => r.ok, () => false)); i += 1) await new Promise((wait) => setTimeout(wait, 100));
  const inStore = <T>(use: (store: Database.Database) => T): T => {
    const store = new Database(join(data, "recall.db"));
    try { return use(store); } finally { store.close(); }
  };
  const post = (path: string, body: object) => fetch(`${url}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return {
    type: async (message) => { await post("/hook/prompt", { repo: "acme/shop", session_id: "s1", typed: true, ...message }); },
    tasks: () => inStore((store) => store.prepare("select status, not_before from memory_maintenance_tasks order by created_at").all() as Array<{ status: string; not_before: string | null }>),
    putOff: (until) => inStore((store) => { store.prepare("update memory_maintenance_tasks set not_before = ?").run(until); }),
    stop: () => new Promise((done) => { service.once("exit", () => done()); service.kill("SIGTERM"); }),
  };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  await new Promise((done) => server.close(done));
  return port;
}
