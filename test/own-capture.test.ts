import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forOwnModel } from "../src/capture/own-capture.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { OWN_ENV } from "./helpers/own-server.js";

const MESSAGE = "Drita owns the support queue now.";

describe("what the user's own model gets to read of a typed message", () => {
  beforeEach(() => {
    // Not the Keychain of the person who runs the tests.
    vi.stubEnv("PATH", "/nonexistent");
    for (const name of [...OWN_ENV, "RECALL_LLM_CAPTURE_DISABLED", "OPENAI_API_KEY"]) vi.stubEnv(name, undefined);
    vi.stubEnv("RECALL_OWN_LLM_URL", "http://127.0.0.1:9/v1");
    vi.stubEnv("RECALL_OWN_LLM_MODEL", "fixture");
    clearKeychainReadCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    clearKeychainReadCache();
  });

  it("is all of it", () => expect(forOwnModel(MESSAGE)).toBe(MESSAGE));

  it("is nothing without such a model, whatever else there is", () => {
    vi.stubEnv("RECALL_OWN_LLM_URL", undefined);
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
    clearKeychainReadCache();
    expect(forOwnModel(MESSAGE)).toBeNull();
  });

  it("is nothing when capture with a model is switched off", () => {
    vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", "true");
    expect(forOwnModel(MESSAGE)).toBeNull();
  });

  it("is nothing when there is next to nothing in it", () => {
    for (const short of ["ok", "yes do", "```ts\nconst x = 1;\n```\nok"]) expect(forOwnModel(short)).toBeNull();
  });
});
