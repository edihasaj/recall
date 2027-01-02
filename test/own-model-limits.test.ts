import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { closeDb } from "../src/db/client.js";
import { callLlm, LlmRequestError, LlmUnavailableError, OWN_CALL_TIMEOUT_MS, OWN_THOUGHT_TIMEOUT_MS, ownAnswerText } from "../src/llm/client.js";
import { OWN_LEASE_SECONDS } from "../src/maintenance/own-retry.js";
import { clearOwnEnv, freshOwnStore, keepEnv, useOwnEnv } from "./helpers/own-server.js";

keepEnv();
let hanging: Server | null = null;

beforeEach(() => {
  clearOwnEnv();
  process.env.PATH = "/nonexistent";
});

afterEach(async () => {
  closeDb();
  if (hanging) {
    hanging.closeAllConnections();
    await new Promise<void>((resolve) => hanging!.close(() => resolve()));
    hanging = null;
  }
});

describe("own model call limit and lease", () => {
  it("derives the dispatcher lease from the call limits: eleven calls, or eight and a thought, plus a margin", () => {
    expect(OWN_CALL_TIMEOUT_MS).toBe(120_000);
    expect(OWN_LEASE_SECONDS).toBeGreaterThanOrEqual((11 * OWN_CALL_TIMEOUT_MS) / 1000 + 60);
    expect(OWN_LEASE_SECONDS).toBeGreaterThanOrEqual((9 * OWN_CALL_TIMEOUT_MS + 2 * OWN_THOUGHT_TIMEOUT_MS) / 1000 + 60);
  });

  it("gives up a thought before Node gives up the request", () => {
    expect(OWN_THOUGHT_TIMEOUT_MS).toBeLessThan(300_000);
  });

  it.each([
    ["never answers", (): void => { /* nothing */ }],
    ["says that it is there and then nothing more", (_: unknown, res: ServerResponse): void => res.writeHead(200, { "Content-Type": "application/json" }).flushHeaders()],
  ])("ends a call at timeout_ms when the server %s", async (_, answer) => {
    hanging = createServer(answer);
    await new Promise<void>((resolve) => hanging!.listen(0, "127.0.0.1", resolve));
    useOwnEnv(`http://127.0.0.1:${(hanging.address() as AddressInfo).port}/v1`);
    const started = Date.now();
    await expect(callLlm(freshOwnStore(), {
      provider: "own", system: "s", user: "u", task_kind: "t", timeout_ms: 300,
    })).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(Date.now() - started).toBeLessThan(5_000);
    // It has answered the questions before that one, so it is there. Only the thought is too long.
    await expect(callLlm(freshOwnStore(), {
      provider: "own", system: "s", user: "u", task_kind: "t", timeout_ms: 300, think: true,
    })).rejects.toBeInstanceOf(LlmRequestError);
    useOwnEnv("http://127.0.0.1:9/v1");
    await expect(callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", task_kind: "t", think: true })).rejects.toBeInstanceOf(LlmUnavailableError);
  });
});

describe("own model answers with thoughts", () => {
  it("cuts up to the closing mark when the opening mark was only in the prompt", () => {
    expect(ownAnswerText('maybe {"rules":[1]}\n</think>\n\n{"rules":[]}')).toBe('{"rules":[]}');
    expect(ownAnswerText('a </think> b </think> {"rules":[]}')).toBe('{"rules":[]}');
  });

  it("keeps the thoughts cut when the opening mark leads, and leaves a mention in prose alone", () => {
    expect(ownAnswerText('<think>x</think>\n{"rules":[]}')).toBe('{"rules":[]}');
    expect(ownAnswerText("They write <think>a</think> in a rule")).toBe("They write <think>a</think> in a rule");
    expect(ownAnswerText('  {"rules":[]}  ')).toBe('{"rules":[]}');
  });
});
