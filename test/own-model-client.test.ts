import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb } from "../src/db/client.js";
import { callLlm, LlmRequestError, ownAnswerText } from "../src/llm/client.js";
import { assertOwnLlmUrlAllowed } from "../src/security/outbound-url.js";
import { clearOwnEnv, freshOwnStore, keepEnv, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

keepEnv();
let stub: OwnStub;

beforeEach(async () => {
  stub = await startOwnStub();
  clearOwnEnv();
  useOwnEnv(stub.url);
  delete process.env.OPENAI_API_KEY;
  process.env.PATH = "/nonexistent";
});

afterEach(async () => {
  closeDb();
  await stub.close();
});

describe("own client", () => {
  it("asks once after a 400 when RECALL_OWN_LLM_BODY sets response_format itself", async () => {
    process.env.RECALL_OWN_LLM_BODY = '{"response_format":{"type":"json_object"}}';
    stub.respond(() => ({ status: 400, json: { error: "bad" } }));
    await expect(callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output: true, task_kind: "t" })).rejects.toThrow();
    expect(stub.requests).toHaveLength(1);
  });

  it("still retries once without response_format when the body does not set it", async () => {
    stub.respond((req) => (req.body.response_format ? { status: 400, json: {} } : { status: 200, json: { choices: [{ message: { content: '{"rules":[]}' } }] } }));
    const res = await callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output: true, task_kind: "t" });
    expect(res.text).toBe('{"rules":[]}');
    expect(stub.requests).toHaveLength(2);
  });

  it("cuts up to the last </think> for JSON, whatever stands before it", async () => {
    expect(ownAnswerText("preamble <think>x</think> middle </think> {\"rules\":[]}", true)).toBe('{"rules":[]}');
    expect(ownAnswerText("preamble </think> {\"rules\":[]}", true)).toBe('{"rules":[]}');
    // Text output keeps the previous rule.
    expect(ownAnswerText("preamble <think>x</think> middle </think> answer", false)).toBe("preamble <think>x</think> middle </think> answer");
  });

  it("leaves JSON whole that quotes the mark, with thoughts before it or without", async () => {
    const rule = '{"rules":[{"text":"Strip the <think>x</think> block before parsing JSON."}]}';
    for (const said of [rule, `</think>${rule}`, `<think>a </think> b</think>\n\n${rule}`, `maybe {"rules":[]}</think> ${rule}`])
      expect(ownAnswerText(said, true)).toBe(rule);
    // Also with something around it: a code fence, a sentence, more braces.
    for (const around of [`\`\`\`json\n${rule}\n\`\`\``, `Here it is:\n${rule}`, `${rule}\n\nNote: use {braces} in code.`])
      for (const said of [around, `one {thought}</think>${around}`]) expect(ownAnswerText(said, true)).toBe(rule);
    // JSON that is no object stays as it is, and so do two answers. Whoever asked says what is wrong with it.
    for (const said of ['[{"rules":[]}]', '{"rules":[]}\n\nNo, better:\n{"rules":[{"text":"Use pnpm"}]}']) expect(ownAnswerText(said, true)).toBe(said);
    // A draft among the thoughts is no answer.
    expect(ownAnswerText('maybe {"rules":[]}</think>', true)).toBe("");
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: rule } }] } }));
    const res = await callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output: true, task_kind: "t" });
    expect(JSON.parse(res.text)).toEqual(JSON.parse(rule));
  });

  it("cuts up to the last </think> for JSON through a call", async () => {
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: 'junk <think>x</think> more </think> {"rules":[]}' } }] } }));
    const res = await callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output: true, task_kind: "t" });
    expect(res.text).toBe('{"rules":[]}');
  });

  it("takes no draft for the answer when the server cut the model off among its thoughts", async () => {
    const draft = '{"rules":[{"text":"Always use pnpm"}]}';
    const answer = (content: string, json_output = true) => {
      stub.respond(() => ({ status: 200, json: { choices: [{ message: { content }, finish_reason: "length" }] } }));
      return callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output, task_kind: "t" });
    };
    for (const said of [`<think>Draft: ${draft} but he only meant`, `Draft: ${draft} but he only meant`, '{"rules":[{"te'])
      await expect(answer(said)).rejects.toThrow(LlmRequestError);
    // Some servers fill the answer up with blanks. And half a text is still a text.
    await expect(answer(`${draft}\n\n   `)).resolves.toMatchObject({ text: draft });
    await expect(answer("Half a", false)).resolves.toMatchObject({ text: "Half a" });
  });

  it("a lookup that never answers loses against the time limit", async () => {
    const never = () => new Promise<Array<{ address: string }>>(() => {});
    const started = Date.now();
    await expect(assertOwnLlmUrlAllowed("http://slow-name.example/v1", never, AbortSignal.timeout(300))).rejects.toThrow(/could not be checked/);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
