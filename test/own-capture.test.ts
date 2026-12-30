import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forOwnModel } from "../src/capture/own-capture.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { OWN_ENV } from "./helpers/own-server.js";

const MESSAGE = "Drita owns the support queue now.";
const ASKED = "It is pushed. Shall I run the tests before every push from now on?";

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

  const none = () => null;

  it("is all of it, with the end of what the agent wrote before", () => {
    expect(forOwnModel(MESSAGE, none)).toEqual({ text: MESSAGE });
    expect(forOwnModel(MESSAGE, () => "The queue is empty.")).toEqual({ text: MESSAGE, agent_said: "The queue is empty." });
  });

  it("is nothing without such a model, whatever else there is", () => {
    vi.stubEnv("RECALL_OWN_LLM_URL", undefined);
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
    clearKeychainReadCache();
    expect(forOwnModel(MESSAGE, none)).toBeNull();
    expect(forOwnModel("yes", () => ASKED)).toBeNull();
  });

  it("is nothing when capture with a model is switched off", () => {
    vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", "true");
    expect(forOwnModel(MESSAGE, none)).toBeNull();
    expect(forOwnModel("yes", () => ASKED)).toBeNull();
  });

  it("is nothing when there is next to nothing in it", () => {
    for (const short of ["ok", "yes do", "```ts\nconst x = 1;\n```\nok"]) {
      expect(forOwnModel(short, none)).toBeNull();
      expect(forOwnModel(short, () => "It is pushed.")).toBeNull();
    }
  });

  it("is next to nothing too when the agent had asked something", () => {
    for (const short of ["yes", "2", "po", "да"]) expect(forOwnModel(short, () => ASKED)).toEqual({ text: short, agent_said: ASKED });
    expect(forOwnModel(" ", () => ASKED)).toBeNull();
    // Ways to go are often written down without a question.
    for (const short of ["2", "b", "(1)", "2."]) expect(forOwnModel(short, () => "The size of all photos: (1) small, (2) large.")).toMatchObject({ text: short });
    for (const short of ["yes", "2 3", "да"]) expect(forOwnModel(short, () => "The size of all photos: (1) small, (2) large.")).toBeNull();
    expect(forOwnModel("٢", () => "The size of all photos: (١) small, (٢) large.")).not.toBeNull();
    expect(forOwnModel("2", none)).toBeNull();
    expect(forOwnModel("yes", () => `${ASKED} ${"It is pushed. ".repeat(40)}`)).toBeNull();
  });

  it("tells a question from a link", () => {
    for (const asked of ["Every time?", "Every time?! I can do that.", "**Every time?** It is quick.", "_Every time?_", "__Every time?__ It is quick.", "以后都这样吗？好的话我就改", "以后都这样吗?好的话我就改", "كل مرة؟"]) expect(forOwnModel("yes", () => asked), asked).not.toBeNull();
    for (const said of ["It is on https://example.com/order?id=4 now.", "It is on example.com/list?=all&x=1.", "See /find?%20a.", "See /find?_page=2.", "It loads /app.js?_=1712 now."]) expect(forOwnModel("yes", () => said), said).toBeNull();
  });

  it("is nothing of a message that was only a PIN", () => {
    expect(forOwnModel("[REDACTED]", () => ASKED)).toBeNull();
    expect(forOwnModel("ok [REDACTED]", () => ASKED)).not.toBeNull();
  });

  it("is a mere yes only when the agent ended with its question, and a longer message in any case", () => {
    const asTheEnd: boolean[] = [];
    const lastAnswer = (value: boolean) => { asTheEnd.push(value); return value ? null : ASKED; };
    expect(forOwnModel("no", lastAnswer)).toBeNull();
    expect(forOwnModel(MESSAGE, lastAnswer)).toEqual({ text: MESSAGE, agent_said: ASKED });
    expect(asTheEnd).toEqual([true, false]);
  });
});
