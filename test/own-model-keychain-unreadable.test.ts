import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearKeychainReadCache, ownConfigIssue, resolveLlmProvider } from "../src/credentials/keychain.js";
import { keepEnv } from "./helpers/own-server.js";

keepEnv();

function standIn(exitCode: number): { askedFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "recall-own-unreadable-"));
  const askedFile = join(dir, "asked");
  writeFileSync(join(dir, "security"), `#!/bin/sh\necho "$5" >> ${askedFile}\nexit ${exitCode}\n`);
  chmodSync(join(dir, "security"), 0o755);
  process.env.PATH = dir;
  return { askedFile };
}

const asked = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);

beforeEach(() => {
  clearKeychainReadCache();
  for (const key of ["RECALL_OWN_LLM_URL", "RECALL_OWN_LLM_MODEL", "RECALL_OWN_LLM_KEY", "RECALL_OWN_LLM_KEY_FILE", "RECALL_OWN_LLM_BODY", "RECALL_OWN_LLM_ANSWER_START"]) delete process.env[key];
  process.env.OPENAI_API_KEY = "sk-test";
});

afterEach(() => {
  clearKeychainReadCache();
});

describe.runIf(process.platform === "darwin")("an unreadable own Keychain entry", () => {
  it("chooses no provider with exit code 36, says why, and asks again next time", () => {
    const { askedFile } = standIn(36);
    expect(resolveLlmProvider()).toBeNull();
    expect(ownConfigIssue()).toMatch(/cannot be read/i);
    expect(resolveLlmProvider()).toBeNull();
    expect(asked(askedFile).filter((name) => name === "own")).toHaveLength(3);
  });

  it("treats exit code 44 as no entry and falls back to a paid provider", () => {
    const { askedFile } = standIn(44);
    expect(resolveLlmProvider()).toBe("openai");
    expect(ownConfigIssue()).toBeNull();
    // The miss is cached, like any other.
    expect(resolveLlmProvider()).toBe("openai");
    expect(asked(askedFile).filter((name) => name === "own")).toHaveLength(1);
  });

  it.each([
    ["is stopped", "kill -9 $$"],
    ["cannot be started", null],
  ])("chooses no provider either when the program %s", (_what, line) => {
    const dir = mkdtempSync(join(tmpdir(), "recall-own-unreadable-"));
    writeFileSync(join(dir, "security"), `#!/bin/sh\n${line ?? "exit 0"}\n`);
    chmodSync(join(dir, "security"), line ? 0o755 : 0o644);
    process.env.PATH = dir;
    expect(resolveLlmProvider()).toBeNull();
    expect(ownConfigIssue()).toMatch(/cannot be read/i);
  });

  it("does not fall back to RECALL_OWN_LLM_* variables when the entry cannot be read", () => {
    standIn(36);
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    expect(resolveLlmProvider()).toBeNull();
  });
});
