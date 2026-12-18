import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { llmUsage } from "../src/db/schema.js";
import { LlmCredentialError, callLlm } from "../src/llm/client.js";

let fetchSpy: ReturnType<typeof vi.spyOn> | null = null;

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "recall-llm-client-"));
  return initStandaloneDb(join(dir, "client.db"));
}

beforeEach(() => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  process.env.PATH = "/nonexistent";
});

afterEach(() => {
  closeDb();
  if (fetchSpy) {
    fetchSpy.mockRestore();
    fetchSpy = null;
  }
});

function stubFetch(payload: unknown, ok = true, status = 200) {
  fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(payload), {
      status: ok ? status : status || 500,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

describe("callLlm — OpenAI", () => {
  it("round-trips chat completion and records usage", async () => {
    const db = freshDb();
    process.env.OPENAI_API_KEY = "sk-test";
    stubFetch({
      choices: [{ message: { content: "  compacted summary  " } }],
      usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
    });

    const res = await callLlm(db, {
      provider: "openai",
      system: "you are helpful",
      user: "summarize",
      task_kind: "compact",
      repo: "edihasaj/recall",
      json_output: true,
    });

    expect(res.text).toBe("compacted summary");
    expect(res.provider).toBe("openai");
    expect(res.model).toBe("gpt-6-luna");
    expect(res.usage.total_tokens).toBe(160);
    // gpt-6-luna: $0.10 / $0.50 per 1M input / output tokens.
    expect(res.usage.cost_usd).toBeCloseTo((120 * 0.10 + 40 * 0.50) / 1_000_000, 12);
    const init = fetchSpy!.mock.calls[0][1] as RequestInit;
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(init.body as string);
    expect(body.response_format).toEqual({ type: "json_object" });
    // gpt-6 family are reasoning models: no temperature, low reasoning effort.
    expect(body.temperature).toBeUndefined();
    expect(body.reasoning_effort).toBe("low");
    expect(body.max_completion_tokens).toBe(2048);

    const rows = db.select().from(llmUsage).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].provider).toBe("openai");
    expect(rows[0].repo).toBe("edihasaj/recall");
    expect(rows[0].ok).toBe(true);
  });

  it("prices known base models from the cost table", async () => {
    const db = freshDb();
    process.env.OPENAI_API_KEY = "sk-test";
    stubFetch({
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
    });

    const res = await callLlm(db, {
      provider: "openai",
      model: "gpt-4o-mini",
      system: "s",
      user: "u",
      task_kind: "compact",
    });

    expect(res.usage.cost_usd).toBeCloseTo(
      (120 / 1_000_000) * 0.15 + (40 / 1_000_000) * 0.6,
      8,
    );
    const init = fetchSpy!.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string);
    // Non-reasoning models keep explicit temperature.
    expect(body.temperature).toBe(0);
  });
});

describe("callLlm — Anthropic", () => {
  it("parses content blocks and records usage", async () => {
    const db = freshDb();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    stubFetch({
      content: [
        { type: "text", text: "merge memories 1 and 2 → " },
        { type: "text", text: "keep 1" },
      ],
      usage: { input_tokens: 50, output_tokens: 25 },
    });

    const res = await callLlm(db, {
      provider: "anthropic",
      system: "maintenance",
      user: "dedupe",
      task_kind: "dedupe",
    });

    expect(res.text).toBe("merge memories 1 and 2 → keep 1");
    expect(res.usage.prompt_tokens).toBe(50);
    expect(res.usage.completion_tokens).toBe(25);
    expect(res.usage.total_tokens).toBe(75);
    const init = fetchSpy!.mock.calls[0][1] as RequestInit;
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);

    const rows = db.select().from(llmUsage).all();
    expect(rows[0].model).toBe("claude-haiku-5-5");
  });

  it("omits sampling parameters for Claude 5-5 frontier models", async () => {
    const db = freshDb();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    stubFetch({
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 5, output_tokens: 5 },
    });

    await callLlm(db, {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      system: "s",
      user: "u",
      task_kind: "dedupe",
      temperature: 0.3,
    });

    const init = fetchSpy!.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string);
    // opus-5-5 / sonnet-5-5 answer HTTP 400 when temperature is sent.
    expect(body.temperature).toBeUndefined();
    expect(body.max_tokens).toBe(2048);
  });
});

describe("callLlm — failure modes", () => {
  it("throws LlmCredentialError when no key is available", async () => {
    const db = freshDb();
    await expect(
      callLlm(db, { provider: "openai", system: "s", user: "u", task_kind: "dedupe" }),
    ).rejects.toBeInstanceOf(LlmCredentialError);
  });

  it("records a failed row when the HTTP call errors out", async () => {
    const db = freshDb();
    process.env.OPENAI_API_KEY = "sk-test";
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("rate limited", { status: 429 }),
    );
    await expect(
      callLlm(db, { provider: "openai", system: "s", user: "u", task_kind: "dedupe" }),
    ).rejects.toThrow(/OpenAI 429/);

    const rows = db.select().from(llmUsage).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].ok).toBe(false);
    expect(rows[0].error).toMatch(/429/);
  });
});
