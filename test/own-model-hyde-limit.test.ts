import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOwnEnv, freshOwnStore } from "./helpers/own-server.js";
import { callLlm } from "../src/llm/client.js";
import { generateHydeText, resetHydeMemoryCache } from "../src/embeddings/hyde.js";
import { judgeRelevance } from "../src/embeddings/llm-judge.js";
import type { MemoryItem } from "../src/types.js";

// The limit of whoever waits must reach the own model. Paid providers keep their own limits.
vi.mock("../src/llm/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/llm/client.js")>();
  return { ...actual, callLlm: vi.fn(async () => { throw new Error("stub: no call made"); }) };
});

const savedEnv = { ...process.env };

beforeEach(() => {
  clearOwnEnv();
  vi.mocked(callLlm).mockClear();
  process.env.PATH = "/nonexistent";
  process.env.RECALL_HYDE = "true";
  process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
  process.env.RECALL_OWN_LLM_MODEL = "my-model";
  resetHydeMemoryCache();
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  for (const [k, v] of Object.entries(savedEnv)) process.env[k] = v;
});

describe("own model limits for queries that wait", () => {
  it("gives the hypothetical answer for a query 8 seconds to come back", async () => {
    await generateHydeText(freshOwnStore(), "how do we deploy the staging environment in this repo?");
    expect(callLlm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(callLlm).mock.calls[0][1]).toMatchObject({ provider: "own", timeout_ms: 8_000 });
  });

  it("gives the judge of a request the time that is set for it", async () => {
    process.env.RECALL_RELEVANCE_LLM = "true";
    process.env.RECALL_RELEVANCE_LLM_TIMEOUT_MS = "1500";
    const memory = { id: "m-1", text: "Use pnpm in this repo." } as MemoryItem;
    await expect(judgeRelevance(freshOwnStore(), "add lodash", [memory])).resolves.toBeNull();
    expect(vi.mocked(callLlm).mock.calls[0][1]).toMatchObject({ provider: "own", timeout_ms: 1_500 });
  });
});
