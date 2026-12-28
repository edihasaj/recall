import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearKeychainReadCache, ownConfigIssue, resolveLlmProvider } from "../src/credentials/keychain.js";
import { keepEnv } from "./helpers/own-server.js";

keepEnv();

/** A stand-in for `security`: how it ends with the value (`-w`), and how without. */
function standIn(exitCode: number, withoutValue = exitCode): { askedFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "recall-own-unreadable-"));
  const askedFile = join(dir, "asked");
  writeFileSync(join(dir, "security"), `#!/bin/sh\n[ "$6" = "-w" ] || exit ${withoutValue}\necho "$5" >> ${askedFile}\nexit ${exitCode}\n`);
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
  it("chooses no provider while the entry is there, says why, and asks again next time", () => {
    const { askedFile } = standIn(36, 0);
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

  // Whoever never set an own model keeps his provider, whatever is wrong with the Keychain.
  it.each([1, 36, 51])("takes nobody's provider away when the program ends with %i and shows no entry", (exitCode) => {
    for (const withoutValue of [44, exitCode]) {
      standIn(exitCode, withoutValue);
      expect(resolveLlmProvider()).toBe("openai");
      expect(ownConfigIssue()).toBeNull();
    }
  });

  it.each([
    ["is stopped", "kill -9 $$", 0o755],
    ["cannot be started", "exit 0", 0o644],
    ["is not there", null, 0],
  ])("takes nobody's provider away either when the program %s", (_what, line, mode) => {
    const dir = mkdtempSync(join(tmpdir(), "recall-own-unreadable-"));
    if (line) writeFileSync(join(dir, "security"), `#!/bin/sh\n${line}\n`, { mode });
    process.env.PATH = dir;
    expect(resolveLlmProvider()).toBe("openai");
    expect(ownConfigIssue()).toBeNull();
  });

  it("does not fall back to RECALL_OWN_LLM_* variables when the entry cannot be read", () => {
    standIn(36, 0);
    process.env.RECALL_OWN_LLM_URL = "http://127.0.0.1:11434/v1";
    process.env.RECALL_OWN_LLM_MODEL = "my-model";
    expect(resolveLlmProvider()).toBeNull();
  });
});
