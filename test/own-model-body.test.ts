import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getProviderConfig, ownConfigIssue } from "../src/credentials/keychain.js";
import { clearOwnEnv } from "./helpers/own-server.js";

const savedEnv = { ...process.env };

beforeEach(() => {
  clearOwnEnv();
  process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
  process.env.RECALL_OWN_LLM_MODEL = "my-model";
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  for (const [k, v] of Object.entries(savedEnv)) process.env[k] = v;
});

describe("own model request body", () => {
  it.each(["messages", "model", "stream"])("refuses a body that sets %s", (field) => {
    process.env.RECALL_OWN_LLM_BODY = JSON.stringify({ [field]: "x" });
    expect(getProviderConfig("own")).toBeNull();
    expect(ownConfigIssue()).toContain('"messages", "model" or "stream"');
  });

  it("still takes other fields", () => {
    process.env.RECALL_OWN_LLM_BODY = '{"reasoning_effort":"none"}';
    expect(getProviderConfig("own")).toMatchObject({ body: { reasoning_effort: "none" } });
  });
});
