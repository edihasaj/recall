import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { llmUsage, memoryMaintenanceTasks } from "../src/db/schema.js";
import { callLlm, checkOwnLlmServer } from "../src/llm/client.js";
import { clearKeychainReadCache, decodeOwnAnswerStart, getProviderConfig, listCredentials, ownConfigIssue, resolveLlmProvider } from "../src/credentials/keychain.js";
import { parseDispatcherKinds } from "../src/maintenance/dispatcher.js";
import { truncateOwnCaptureText } from "../src/capture/correction-detect.js";
import { assertOwnLlmUrlAllowed, isLoopbackOrPrivateIp, normalizeOwnLlmBaseUrl } from "../src/security/outbound-url.js";
import { processCorrection } from "../src/capture/correction-capture.js";
import { isEligibleForOwnCapture } from "../src/capture/correction-detect.js";
import { enqueueExtractRulesFromPrompt, listTasks, peekTasks } from "../src/maintenance/tasks.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { formatDoctorReport } from "../src/doctor/report.js";
import { readDispatcherHealth } from "../src/doctor/report-health.js";
import { purgeLocalData } from "../src/data/purge.js";
import { resolveDaemonProviderEnvironment } from "../src/daemon/provider-env.js";
import { keepEnv } from "./helpers/own-server.js";

const OWN_ENV = [
  "RECALL_OWN_LLM_URL", "RECALL_OWN_LLM_MODEL", "RECALL_OWN_LLM_KEY", "RECALL_OWN_LLM_KEY_FILE",
  "RECALL_OWN_LLM_BODY", "RECALL_OWN_LLM_ANSWER_START",
] as const;
keepEnv();
let server: Server | null = null;
let redirectTo: string | null = null;
let requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
let responder: (req: { url: string; body: unknown }) => { status: number; json: unknown } = () => ({
  status: 200,
  json: { choices: [{ message: { content: '{"rules":[]}' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
});

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "recall-own-model-"));
  return initStandaloneDb(join(dir, "own.db"));
}

async function startServer() {
  requests = [];
  redirectTo = null;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ url: req.url ?? "", headers: req.headers as Record<string, string>, body });
      if (redirectTo) { res.writeHead(307, { Location: redirectTo }); res.end(); return; }
      const { status, json } = responder({ url: req.url ?? "", body });
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}/v1`;
}

beforeEach(() => {
  clearKeychainReadCache();
  for (const key of OWN_ENV) delete process.env[key];
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.AZURE_OPENAI_ENDPOINT;
  delete process.env.AZURE_OPENAI_DEPLOYMENT;
  delete process.env.AZURE_OPENAI_API_VERSION;
  delete process.env.AZURE_OPENAI_API_KEY;
  delete process.env.RECALL_LLM_CAPTURE_DISABLED;
  process.env.PATH = "/nonexistent";
});

afterEach(async () => {
  closeDb();
  if (server) { await new Promise<void>((resolve) => server!.close(() => resolve())); server = null; }
});

describe("own model URL checks", () => {
  it("accepts https and local http, rejects bad forms in plain words", async () => {
    expect(normalizeOwnLlmBaseUrl("http://127.0.0.1:11434/v1/")).toBe("http://127.0.0.1:11434/v1");
    await expect(assertOwnLlmUrlAllowed("https://example.test/v1")).resolves.toBeUndefined();
    await expect(assertOwnLlmUrlAllowed("http://192.168.1.20:8000/v1")).resolves.toBeUndefined();
    await expect(assertOwnLlmUrlAllowed("http://169.254.169.254/v1")).rejects.toThrow(/private network/);
    await expect(assertOwnLlmUrlAllowed("http://8.8.8.8/v1")).rejects.toThrow(/private network/);
    await expect(assertOwnLlmUrlAllowed("http://user:pass@127.0.0.1:11434/v1")).rejects.toThrow(/user name/);
    await expect(assertOwnLlmUrlAllowed("http://127.0.0.1:11434/v1?x=1")).rejects.toThrow(/query/);
    await expect(assertOwnLlmUrlAllowed("http://127.0.0.1:11434/other")).rejects.toThrow(/\/v1/);
  });

  it("checks every resolved address for http hostnames", async () => {
    const finds = (...addresses: string[]) => async () => addresses.map((address) => ({ address }));
    const allowed = (...addresses: string[]) => assertOwnLlmUrlAllowed("http://myserver.local/v1", finds(...addresses));
    await expect(allowed("10.0.0.5")).resolves.toBeUndefined();
    await expect(allowed("10.0.0.5", "8.8.8.8")).rejects.toThrow(/private network/);
    await expect(allowed()).rejects.toThrow(/private network/);
    await expect(assertOwnLlmUrlAllowed("http://myserver.local/v1", async () => { throw new Error("no such name"); })).rejects.toThrow(/could not be checked/);
    await expect(assertOwnLlmUrlAllowed("https://myserver.local/v1", finds("8.8.8.8"))).resolves.toBeUndefined();
  });

  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.20", "100.64.0.1", "100.127.255.254", "::1", "fc00::1", "fd12::1", "::ffff:10.0.0.5"])(
    "calls %s this computer or a private network", (address) => expect(isLoopbackOrPrivateIp(address)).toBe(true));

  it.each(["8.8.8.8", "0.0.0.0", "172.15.0.1", "172.32.0.1", "192.169.0.1", "100.63.0.1", "100.128.0.1", "169.254.169.254", "::", "fe80::1", "fb00::1", "fe00::1", "2001:db8::1", "fc:1::1", "::ffff:8.8.8.8", "myserver"])(
    "does not call %s one", (address) => expect(isLoopbackOrPrivateIp(address)).toBe(false));
});

describe("own model credentials and order", () => {
  it("reads env config and prefers own over paid providers", () => {
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    process.env.OPENAI_API_KEY = "sk-test";
    expect(getProviderConfig("own")).toMatchObject({ provider: "own", url: "http://127.0.0.1:11434/v1", model: "my-model", key: null });
    expect(resolveLlmProvider()).toBe("own");
    expect(resolveLlmProvider("openai")).toBe("openai");
    expect(listCredentials().find((c) => c.provider === "own")?.detail).toContain("my-model");
  });

  it("rejects a request body that replaces messages or model", () => {
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    process.env.RECALL_OWN_LLM_BODY = '{"model":"other"}';
    expect(getProviderConfig("own")).toBeNull();
  });
});

describe("own model client", () => {
  it("sends max_tokens, merged body and answer-start flags, no auth header without a key, cost 0", async () => {
    const url = await startServer();
    process.env.RECALL_OWN_LLM_URL = url;
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    process.env.RECALL_OWN_LLM_BODY = '{"reasoning_effort":"none"}';
    process.env.RECALL_OWN_LLM_ANSWER_START = "<think>\n\n</think>\n\n";
    const db = freshDb();
    const res = await callLlm(db, { provider: "own", system: "s", user: "u", json_output: true, task_kind: "extract_rules_from_prompt" });
    expect(res.provider).toBe("own");
    expect(res.usage.cost_usd).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("/v1/chat/completions");
    expect(requests[0].headers.authorization).toBeUndefined();
    const body = requests[0].body as Record<string, unknown>;
    expect(body.max_tokens).toBe(2048);
    expect(body.max_completion_tokens).toBeUndefined();
    expect(body.reasoning_effort).toBe("none");
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.continue_final_message).toBe(true);
    expect(body.add_generation_prompt).toBe(false);
    expect((body.messages as Array<Record<string, string>>)[2]).toEqual({ role: "assistant", content: "<think>\n\n</think>\n\n{\"" });
    const rows = db.select().from(llmUsage).all();
    expect(rows[0].cost_usd).toBe(0);
    expect(rows[0].ok).toBe(true);
  });

  it("retries once without response_format after a 400", async () => {
    const url = await startServer();
    process.env.RECALL_OWN_LLM_URL = url;
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    responder = ({ body }) => (body && (body as Record<string, unknown>).response_format
      ? { status: 400, json: { error: "unknown field" } }
      : { status: 200, json: { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } });
    const db = freshDb();
    const res = await callLlm(db, { provider: "own", system: "s", user: "u", json_output: true, task_kind: "t" });
    expect(res.text).toBe("ok");
    expect(requests).toHaveLength(2);
    expect((requests[1].body as Record<string, unknown>).response_format).toBeUndefined();
  });
});

describe("own model client, what the server's owner decides", () => {
  const ask = async (body?: string) => {
    if (body !== undefined) process.env.RECALL_OWN_LLM_BODY = body;
    const res = await callLlm(freshDb(), { provider: "own", system: "s", user: "u", json_output: true, max_output_tokens: 300, task_kind: "t" });
    return { res, sent: requests.at(-1)!.body as Record<string, unknown> };
  };

  beforeEach(async () => {
    process.env.RECALL_OWN_LLM_URL = await startServer();
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    responder = () => ({ status: 200, json: { choices: [{ message: { content: '{"rules":[]}' } }] } });
  });

  it("lets the own body win over Recall's defaults, and null leaves a field out", async () => {
    expect((await ask()).sent).toMatchObject({ temperature: 0, max_tokens: 300 });
    expect((await ask('{"temperature":0.7,"max_tokens":900}')).sent).toMatchObject({ temperature: 0.7, max_tokens: 900 });
    await callLlm(freshDb(), { provider: "own", system: "s", user: "a sentence is enough", task_kind: "t" });
    expect(requests.at(-1)!.body).not.toHaveProperty("response_format");
    const { sent } = await ask('{"temperature":null,"response_format":null}');
    expect(sent).not.toHaveProperty("temperature");
    expect(sent).not.toHaveProperty("response_format");
  });

  it("cuts off what the model thought before its answer", async () => {
    responder = () => ({ status: 200, json: { choices: [{ message: { content: '<think>maybe {"rules":[1]}\n</think>\n\n{"rules":[]}' } }] } });
    expect((await ask()).res.text).toBe('{"rules":[]}');
    responder = () => ({ status: 200, json: { choices: [{ message: { content: 'They write <think>a</think> in a rule' } }] } });
    // When text is wanted, a mention in prose is left alone; when JSON is wanted it is cut.
    const textRes = await callLlm(freshDb(), { provider: "own", system: "s", user: "u", task_kind: "t" });
    expect(textRes.text).toBe("They write <think>a</think> in a rule");
    expect((await ask()).res.text).toBe("in a rule");
  });

  it("tells a refused key from a server that is not there", async () => {
    responder = () => ({ status: 200, json: { data: [] } });
    expect(await checkOwnLlmServer()).toBe("ok");
    responder = () => ({ status: 401, json: {} });
    expect(await checkOwnLlmServer()).toBe("refused");
    responder = () => ({ status: 404, json: {} });
    expect(await checkOwnLlmServer()).toBe("answered");
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:1/v1";
    expect(await checkOwnLlmServer()).toBe("unreachable");
  });

  it("asks no address outside, follows no redirect, and a failed call costs nothing", async () => {
    const elsewhere = createServer((_req, res) => { res.end("{}"); });
    await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
    const visitors: string[] = [];
    elsewhere.on("request", (req) => visitors.push(req.url ?? ""));
    const { port } = elsewhere.address() as { port: number };
    redirectTo = `http://127.0.0.1:${port}/v1/chat/completions`;
    const db = freshDb();
    const call = () => callLlm(db, { provider: "own", system: "s", user: "u", task_kind: "t" });
    await expect(call()).rejects.toThrow();
    expect(visitors).toEqual([]);
    elsewhere.close();
    process.env.RECALL_OWN_LLM_URL = "http://192.0.2.1/v1";
    await expect(call()).rejects.toThrow(/private network/);
    expect(db.select().from(llmUsage).all().map(({ ok, cost_usd }) => ({ ok, cost_usd }))).toEqual([{ ok: false, cost_usd: 0 }, { ok: false, cost_usd: 0 }]);
  });

  it("reads the key from a file for each call, and says when the file is gone", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "recall-own-key-")), "key");
    process.env.RECALL_OWN_LLM_KEY = "from-variable";
    process.env.RECALL_OWN_LLM_KEY_FILE = file;
    process.env.OPENAI_API_KEY = "sk-test";
    expect(ownConfigIssue()).toMatch(/file with the key .* cannot be read/);
    expect(resolveLlmProvider()).toBeNull();
    for (const key of ["first", "second"]) {
      writeFileSync(file, `${key}\n`);
      await ask();
      expect(requests.at(-1)!.headers.authorization).toBe(`Bearer ${key}`);
    }
  });

  it("hands its settings and the chosen task kinds to the background service", () => {
    expect(resolveDaemonProviderEnvironment({ RECALL_DISPATCHER_KINDS: "extract_rules_from_prompt" })).toEqual({ RECALL_DISPATCHER_KINDS: "extract_rules_from_prompt" });
    expect(resolveDaemonProviderEnvironment({}, { RECALL_DISPATCHER_KINDS: "verify_capture" })).toEqual({ RECALL_DISPATCHER_KINDS: "verify_capture" });
    const own = Object.fromEntries(OWN_ENV.map((name) => [name, "x"]));
    expect(resolveDaemonProviderEnvironment(own)).toEqual(own);
  });
});

// A stand-in for the macOS `security` program, so the real Keychain is never asked.
describe.runIf(process.platform === "darwin")("own model settings in the Keychain", () => {
  const stored = (entry: string) => {
    const dir = mkdtempSync(join(tmpdir(), "recall-own-security-"));
    writeFileSync(join(dir, "entry"), entry);
    writeFileSync(join(dir, "security"), `#!/bin/sh\necho "$5" >> ${dir}/asked\n[ "$5" = own ] || exit 44\n/bin/cat ${dir}/entry\n`);
    chmodSync(join(dir, "security"), 0o755);
    process.env.PATH = dir;
    return () => readFileSync(join(dir, "asked"), "utf8").trim().split("\n");
  };

  it("wins over the variables and is read once for a choice", () => {
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:1/v1";
    process.env.RECALL_OWN_LLM_MODEL = "from-env";
    const asked = stored('{"url":"http://127.0.0.1:11434/v1","model":"from-keychain"}');
    expect(resolveLlmProvider()).toBe("own");
    expect(asked()).toEqual(["own"]);
    expect(getProviderConfig("own")).toMatchObject({ model: "from-keychain" });
  });

  it.each([["null", /URL is missing/], ["[]", /URL is missing/], ['{"url":5,"model":"m"}', /URL is missing/], ['{"url":"http://127.0.0.1:1/v1","model":7}', /model name is missing/], ["{", /not valid JSON/]])(
    "calls %s unusable instead of failing or choosing a paid service", (entry, why) => {
      process.env.OPENAI_API_KEY = "sk-test";
      stored(entry);
      expect(ownConfigIssue()).toMatch(why);
      expect(resolveLlmProvider()).toBeNull();
    });
});

describe("own model capture", () => {
  it("queues plain user messages without signal words, but keeps the exclusions", async () => {
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    const db = freshDb();
    expect(isEligibleForOwnCapture("we use X for this")).toBe(true);
    expect(isEligibleForOwnCapture("short")).toBe(false);
    expect(isEligibleForOwnCapture("```ts\nconst x = 1;\n```")).toBe(false);
    const queued = await processCorrection(db, "we use X for this project", { sessionId: "s1", repo: "test/repo" });
    expect(queued.pendingTaskId).toBeTruthy();
    expect(peekTasks(db, { kinds: ["extract_rules_from_prompt"] })).toHaveLength(1);
    const short = await processCorrection(db, "ok", { sessionId: "s2", repo: "test/repo" });
    expect(short.pendingTaskId).toBeUndefined();
  });

  it("sends the beginning and the end of a very long message", async () => {
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    const db = freshDb();
    await processCorrection(db, `we use X. ${"word ".repeat(2_000)} and Y in the end`, { sessionId: "s1", repo: "test/repo" });
    const { raw_prompt } = listTasks(db, { kinds: ["extract_rules_from_prompt"] })[0].payload as { raw_prompt: string };
    expect(raw_prompt).toHaveLength(7_005);
    expect(raw_prompt).toMatch(/^we use X\..* and Y in the end$/s);
  });

  it("does not queue plain messages for a paid provider", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const db = freshDb();
    const result = await processCorrection(db, "we use X for this project", { sessionId: "s1", repo: "test/repo" });
    expect(result.pendingTaskId).toBeUndefined();
  });
});

describe("own model dispatcher retry", () => {
  it("keeps the task pending when the server is away, then applies it", async () => {
    const url = await startServer();
    process.env.RECALL_OWN_LLM_URL = url;
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    const db = freshDb();
    enqueueExtractRulesFromPrompt(db, { prompt_id: "prompt:own:1", raw_prompt: "we use X", repo: null, path: null, agent: null, session_id: "s1" });
    responder = () => ({ status: 500, json: { error: "away" } });
    const first = await dispatchPendingTasks(db, { provider: "own" });
    expect(first.released).toBe(1);
    expect(peekTasks(db, { kinds: ["extract_rules_from_prompt"] })).toHaveLength(1);
    // The server is away for 15 minutes; a later round is the one that tries again.
    expect((await dispatchPendingTasks(db, { provider: "own" })).attempted).toBe(0);
    db.update(memoryMaintenanceTasks).set({ not_before: null }).run();
    responder = () => ({ status: 200, json: { choices: [{ message: { content: '{"rules":[]}' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } });
    const second = await dispatchPendingTasks(db, { provider: "own" });
    expect(second.applied + second.rejected).toBeGreaterThanOrEqual(1);
  });
});

describe("own model dispatcher kinds", () => {
  it("works off only the chosen kinds, and nothing when none of them exists", async () => {
    process.env.RECALL_OWN_LLM_URL = await startServer();
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    responder = () => ({ status: 200, json: { choices: [{ message: { content: '{"rules":[]}' } }] } });
    const db = freshDb();
    enqueueExtractRulesFromPrompt(db, { prompt_id: "prompt:own:2", raw_prompt: "we use X", repo: null, path: null, agent: null, session_id: "s1" });
    expect((await dispatchPendingTasks(db, { kinds: [] })).attempted).toBe(0);
    expect((await dispatchPendingTasks(db, { kinds: ["verify_capture"] })).attempted).toBe(0);
    expect((await dispatchPendingTasks(db, { kinds: undefined })).attempted).toBe(1);
  });
});

describe("own model purge", () => {
  it("includes the own credential in the purge plan", () => {
    const home = mkdtempSync(join(tmpdir(), "recall-own-home-"));
    const result = purgeLocalData({ dataDir: join(home, ".recall"), dryRun: true, homeDir: home, keepIntegrations: true, repoRoots: [] });
    expect(result.actions).toContainEqual(expect.objectContaining({ category: "credential", target: "macOS Keychain own" }));
  });
});

describe("own model corrections", () => {
  it("blocks automatic selection when own settings are broken, but explicit provider still works", () => {
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.OPENAI_API_KEY = "sk-test";
    expect(ownConfigIssue()).toMatch(/model name/);
    expect(resolveLlmProvider()).toBeNull();
    expect(resolveLlmProvider("openai")).toBe("openai");
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    process.env.RECALL_OWN_LLM_BODY = "not json";
    expect(resolveLlmProvider()).toBeNull();
    expect(ownConfigIssue()).toMatch(/RECALL_OWN_LLM_BODY/);
  });

  it("falls back to the local filter in capture when own settings are broken", async () => {
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.OPENAI_API_KEY = "sk-test";
    const db = freshDb();
    const result = await processCorrection(db, "always use pnpm in this repo", { sessionId: "s1", repo: "test/repo" });
    expect(result.pendingTaskId).toBeUndefined();
    expect(peekTasks(db, { kinds: ["extract_rules_from_prompt"] })).toHaveLength(0);
  });

  it("accepts a path before /v1", () => {
    expect(normalizeOwnLlmBaseUrl("https://my-proxy.example/llm/v1/")).toBe("https://my-proxy.example/llm/v1");
  });

  it("judges IPv6 by first group and mapped IPv4 by the IPv4 rule", async () => {
    await expect(assertOwnLlmUrlAllowed("http://[fc:1::1]/v1")).rejects.toThrow(/private network/);
    await expect(assertOwnLlmUrlAllowed("http://[fc00::1]/v1")).resolves.toBeUndefined();
    await expect(assertOwnLlmUrlAllowed("http://[::ffff:a00:5]/v1")).resolves.toBeUndefined();
    await expect(assertOwnLlmUrlAllowed("http://[::ffff:808:808]/v1")).rejects.toThrow(/private network/);
  });

  it("decodes two-character line breaks in answer start", () => {
    expect(decodeOwnAnswerStart("<think>\\n\\n</think>\\n\\n")).toBe("<think>\n\n</think>\n\n");
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    process.env.RECALL_OWN_LLM_ANSWER_START = "<think>\\n\\n</think>\\n\\n";
    expect(getProviderConfig("own")).toMatchObject({ answer_start: "<think>\n\n</think>\n\n" });
  });

  it("truncates very long own captures to first 5000 and last 2000", () => {
    const text = `${"a".repeat(5000)}${"b".repeat(3000)}${"c".repeat(2000)}`;
    const truncated = truncateOwnCaptureText(text);
    expect(truncated.length).toBe(5000 + 5 + 2000);
    expect(truncated).toContain(" […] ");
    expect(truncated.startsWith("a")).toBe(true);
    expect(truncated.endsWith("c")).toBe(true);
    expect(truncateOwnCaptureText("short")).toBe("short");
  });

  it("parses dispatcher kinds, ignoring unknown ones", () => {
    expect(parseDispatcherKinds(undefined)).toBeUndefined();
    expect(parseDispatcherKinds(" extract_rules_from_prompt, bogus ,verify_capture")).toEqual(["extract_rules_from_prompt", "verify_capture"]);
    expect(parseDispatcherKinds("bogus")).toEqual([]);
  });
});

describe("own model doctor formatting", () => {
  it("shows the selected provider and own server state", () => {
    const [text, refused] = (["unreachable", "refused"] as const).map((own_server) => formatDoctorReport({
      db_path: "/tmp/recall.db", db_user_version: 2, db_target_version: 2, embeddings: null,
      launchd: null, systemd: null, agents: [], upgrade: { available: false, reasons: [] },
      cleanup: null,
      dispatcher: { providers_configured: ["own", "openai"], selected_provider: "own", own_server, pending_tasks: {}, last_dispatch_at: null, last_dispatch_outcome: null },
      app_registrations: { supported: false, installed_registered: false, stray_paths: [] },
    }));
    expect(text).toContain("Selected provider: own");
    expect(text).toContain("Own model server: unreachable");
    expect(refused).toContain("Own model server: it refused the key");
  });

  it.each([
    [{ RECALL_OWN_LLM_URL: "http://127.0.0.1:1/v1", RECALL_OWN_LLM_MODEL: "my-model" }, { selected_provider: "own", own_issue: null }],
    [{ RECALL_OWN_LLM_URL: "http://127.0.0.1:1/v1" }, { selected_provider: null, own_issue: "The own model name is missing." }],
    [{}, { selected_provider: "openai", own_issue: null }],
  ])("reads what would be used: %j", (env, found) => {
    Object.assign(process.env, env, { OPENAI_API_KEY: "sk-test" });
    const file = join(mkdtempSync(join(tmpdir(), "recall-own-doctor-")), "own.db");
    initStandaloneDb(file);
    expect(readDispatcherHealth(file)).toMatchObject(found);
  });

  it("says own settings cannot be used when broken", () => {
    const text = formatDoctorReport({
      db_path: "/tmp/recall.db", db_user_version: 2, db_target_version: 2, embeddings: null,
      launchd: null, systemd: null, agents: [], upgrade: { available: false, reasons: [] },
      cleanup: null,
      dispatcher: { providers_configured: ["openai"], selected_provider: null, own_issue: "The own model name is missing.", pending_tasks: {}, last_dispatch_at: null, last_dispatch_outcome: null },
      app_registrations: { supported: false, installed_registered: false, stray_paths: [] },
    });
    expect(text).toContain("Own model: the settings cannot be used — The own model name is missing.");
  });
});
