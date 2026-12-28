import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb } from "../src/db/client.js";
import { callLlm, LlmUnavailableError } from "../src/llm/client.js";
import { checkOwnLlmServer } from "../src/llm/own-client.js";
import { clearOwnEnv, freshOwnStore, keepEnv, useOwnEnv } from "./helpers/own-server.js";

// No name is really looked up here, and nothing is really sent.
const lookup = vi.hoisted(() => vi.fn<() => Promise<Array<{ address: string }>>>());
vi.mock("node:dns/promises", () => ({ lookup }));
const send = vi.fn<typeof fetch>();

keepEnv();
beforeEach(() => {
  clearOwnEnv();
  useOwnEnv("http://model.example/v1");
  process.env.PATH = "/nonexistent";
  vi.stubGlobal("fetch", send);
});
afterEach(() => {
  closeDb();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const call = (timeout_ms: number) => callLlm(freshOwnStore(), {
  provider: "own", system: "s", user: "u", json_output: true, task_kind: "t", timeout_ms,
});

describe("a call to the own model", () => {
  it("ends at its limit when the name of the server is never found", async () => {
    lookup.mockImplementation(() => new Promise(() => {}));
    await expect(call(100)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not keep the doctor waiting either", async () => {
    lookup.mockImplementation(() => new Promise(() => {}));
    await expect(checkOwnLlmServer(50)).resolves.toBe("unreachable");
  });

  it("looks the name up before each request, and has one limit for all of them", async () => {
    lookup.mockResolvedValue([{ address: "10.0.0.5" }]);
    send
      .mockResolvedValueOnce(new Response("{}", { status: 400 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "{}" } }] }));
    await expect(call(60_000)).resolves.toMatchObject({ text: "{}" });
    expect(send).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(2);
    const limits = new Set(send.mock.calls.map(([, init]) => init?.signal));
    expect([...limits]).toEqual([expect.any(AbortSignal)]);
  });

  it("is not sent a second time when the name now leads somewhere else", async () => {
    lookup.mockResolvedValueOnce([{ address: "10.0.0.5" }]).mockResolvedValueOnce([{ address: "93.184.216.34" }]);
    send.mockResolvedValueOnce(new Response("{}", { status: 400 }));
    await expect(call(60_000)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
