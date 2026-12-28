import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { clearKeychainReadCache, deleteApiKey, hasProviderConfigured } from "../src/credentials/keychain.js";
import { processCorrection } from "../src/capture/correction-capture.js";

// A stand-in for the macOS `security` program. It records the item name ($5)
// it was asked for and answers only for the item "own"; the real Keychain is never asked.
const savedEnv = { ...process.env };

function standIn(): { askedFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "recall-own-cache-"));
  const askedFile = join(dir, "asked");
  writeFileSync(join(dir, "entry"), '{"url":"http://127.0.0.1:11434/v1","model":"from-keychain"}');
  writeFileSync(join(dir, "security"), `#!/bin/sh\necho "$5" >> ${askedFile}\n[ "$5" = own ] || exit 44\n/bin/cat ${dir}/entry\n`);
  chmodSync(join(dir, "security"), 0o755);
  process.env.PATH = dir;
  return { askedFile };
}

const asked = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []);

beforeEach(() => {
  clearKeychainReadCache();
  delete process.env.OPENAI_API_KEY;
  delete process.env.RECALL_LLM_CAPTURE_DISABLED;
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  for (const [k, v] of Object.entries(savedEnv)) process.env[k] = v;
});

describe.runIf(process.platform === "darwin")("Keychain reads are kept for 30 seconds", () => {
  it("asks once for an item, a miss included", () => {
    const { askedFile } = standIn();
    expect(hasProviderConfigured("openai")).toBe(false);
    expect(hasProviderConfigured("openai")).toBe(false);
    expect(asked(askedFile)).toEqual(["openai"]);
  });

  it("asks again once 30 seconds have passed", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { askedFile } = standIn();
    hasProviderConfigured("openai");
    vi.setSystemTime(Date.now() + 31_000);
    hasProviderConfigured("openai");
    expect(asked(askedFile)).toEqual(["openai", "openai"]);
  });

  it("forgets an item when it is deleted", () => {
    const { askedFile } = standIn();
    hasProviderConfigured("openai");
    deleteApiKey("openai");
    hasProviderConfigured("openai");
    expect(asked(askedFile).filter((name) => name === "openai")).toHaveLength(3);
  });

  it("can be cleared for every item at once", () => {
    const { askedFile } = standIn();
    hasProviderConfigured("openai");
    clearKeychainReadCache();
    hasProviderConfigured("openai");
    expect(asked(askedFile)).toEqual(["openai", "openai"]);
  });

  it("does not start the Keychain program for capture when capture is switched off", async () => {
    const { askedFile } = standIn();
    process.env.RECALL_LLM_CAPTURE_DISABLED = "true";
    const db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-own-capture-off-")), "off.db"));
    await processCorrection(db, "we use X for this project", { sessionId: "s1", repo: "test/repo" });
    expect(asked(askedFile)).toEqual([]);
  });
});
