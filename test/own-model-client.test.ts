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
    // Also with something around it: a code fence, a sentence, more braces, the mark once more.
    for (const around of [
      `\`\`\`json\n${rule}\n\`\`\``, `Here it is:\n${rule}`, `${rule}\n\nNote: use {braces} in code.`,
      `${rule} </think> he wants it`, `\`\`\`\n${rule}\n\`\`\`\nSo the </think> block goes, and </think> is left.`,
    ])
      for (const said of [around, `one {thought}</think>${around}`, `{ one</think>${around}`, `maybe {"rules":[]}</think>${around}`])
        expect(ownAnswerText(said, true)).toBe(rule);
    // A thought opens a brace, and only the remark behind the answer closes it.
    expect(ownAnswerText(`if { then</think>${rule} Mind the } here`, true)).toBe(rule);
    const plain = '{"rules":[{"text":"Use pnpm"}]}';
    expect(ownAnswerText(`if { "then</think>${plain} Mind the " and } here`, true)).toBe(plain);
  });

  it("takes no answer when it is not clear which one is meant", async () => {
    const [one, two] = ['{"rules":[{"text":"Strip the </think> mark."}]}', '{"rules":[{"text":"Use pnpm"}]}'];
    // Two answers, or a part of one that was never closed. Whoever asked says what is wrong with it.
    for (const said of [`${one} No, better: ${two}`, `${two} No, better: ${one}`, `[${one}, ${two}]`, `{"rules":[${two}`, `if { then ${two}`]) {
      expect(ownAnswerText(said, true)).toBe(said);
      expect(ownAnswerText(`one</think> ${said}`, true)).toBe(said);
    }
    // A draft among the thoughts is no answer.
    for (const draft of [one, two]) expect(ownAnswerText(`maybe ${draft}</think>`, true)).toBe("");
  });

  it("hands the JSON of an answer over through a call", async () => {
    const rule = '{"rules":[{"text":"Strip the <think>x</think> block before parsing JSON."}]}';
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: rule } }] } }));
    const res = await callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output: true, task_kind: "t" });
    expect(res.text).toBe(rule);
  });

  it("begins the answer itself where it wants JSON, so that no model thinks aloud instead", async () => {
    const [whole, without] = ['{"rules":[{"text":"Always use pnpm"}]}', "<think>\n\n</think>\n\n"];
    const ask = async (start: string, content: string, finish_reason = "stop", json_output = true) => {
      process.env.RECALL_OWN_LLM_ANSWER_START = start;
      stub.respond(() => ({ status: 200, json: { choices: [{ message: { content }, finish_reason }] } }));
      const { text } = await callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output, task_kind: "t" });
      return [(stub.requests.at(-1)!.body.messages as Array<{ content: string }>)[2]!.content, text];
    };
    // The server goes on with it, or it does not know how to and begins anew.
    for (const content of [whole.slice(2), `\n${whole.slice(2)}`, whole]) expect(await ask(without, content)).toEqual([`${without}{"`, whole]);
    // The setting opens its thoughts, or no JSON is wanted.
    expect(await ask("<think>", `He wants it.</think>${whole}`)).toEqual(["<think>", whole]);
    expect(await ask(without, "A text", "stop", false)).toEqual([without, "A text"]);
    // The first of two lines is not the answer.
    await expect(ask(without, 'rules":[{"text":"Always use pnpm"},{"te', "length")).rejects.toThrow(LlmRequestError);
  });

  it("lets the model think first where a question needs it, and says whether it did", async () => {
    const [whole, without] = ['{"rules":[{"text":"Cut it at </think>"}]}', "<think>\n\n</think>\n\n"];
    const ask = async (start: string, message: Record<string, string | undefined>, think = true) => {
      process.env.RECALL_OWN_LLM_ANSWER_START = start;
      stub.respond(() => ({ status: 200, json: { choices: [{ message }] } }));
      const { text, thought } = await callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output: true, think, task_kind: "t" });
      const { messages, max_tokens, continue_final_message = false } = stub.requests.at(-1)!.body as { messages: unknown[]; max_tokens: number; continue_final_message?: boolean };
      expect(text).toBe(whole);
      return [messages.length, continue_final_message, max_tokens, thought];
    };
    for (const message of [{ content: whole, reasoning: "He wants" }, { content: whole, reasoning_content: "He wants" }, { content: `<think>He wants</think>${whole}` }])
      expect(await ask(without, message)).toEqual([2, false, 6_000, true]);
    for (const message of [{ content: whole }, { content: `<think>\n\n</think>\n\n${whole}` }, { content: whole, reasoning_content: "\n\n" }])
      expect(await ask(without, message)).toEqual([2, false, 6_000, false]);
    // A setting that opens the thoughts does no harm.
    expect(await ask("<think>", { content: `He wants</think>${whole}` })).toEqual([3, true, 6_000, true]);
    expect(await ask(without, { content: whole.slice(2) }, false)).toEqual([3, true, 2_048, false]);
  });

  it("takes no draft for the answer when the server cut the model off among its thoughts", async () => {
    const draft = '{"rules":[{"text":"Always use pnpm"}]}';
    const answer = (content: string, json_output = true) => {
      stub.respond(() => ({ status: 200, json: { choices: [{ message: { content }, finish_reason: "length" }] } }));
      return callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output, task_kind: "t" });
    };
    for (const said of [`<think>Draft: ${draft} but he only meant`, `Draft: ${draft} but he only meant`, `${draft} No, better: ${draft}`, '{"rules":[{"te', "<think>one</think>He only", `${draft}</think>He only`, `${draft}</think>\n</think>He only`,
      // The thoughts quote the mark, because the user wrote about it.
      `<think>He wrote "Always strip </think> blocks". Draft: ${draft} but wait, he only`, `one</think>\n\nHere it is: ${draft}\n\nBecause`])
      await expect(answer(said)).rejects.toThrow(LlmRequestError);
    // Finished, and only a remark behind it was cut off. Or the server filled the answer up with blanks.
    for (const said of [`${draft}\n\n   `, `${draft}\n\nBecause he`, `one</think>\n\n${draft}\n\nBecause`, `one</think>\`\`\`json\n${draft}\n\`\`\`\nThe`, `\`\`\`\n${draft}\n\`\`\`\nThe`, `${draft}\n</think>\n`])
      await expect(answer(said)).resolves.toMatchObject({ text: draft });
    // Half a text is still a text.
    await expect(answer("Half a", false)).resolves.toMatchObject({ text: "Half a" });
  });

  it("knows that no draft is among the answer when the server hands the thoughts over apart", async () => {
    const draft = '{"rules":[{"text":"Always use pnpm"}]}';
    const answer = (field: string, content: string) => {
      stub.respond(() => ({ status: 200, json: { choices: [{ message: { content, [field]: "He wants" }, finish_reason: "length" }] } }));
      return callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", json_output: true, task_kind: "t" });
    };
    for (const field of ["reasoning_content", "reasoning"]) {
      await expect(answer(field, `Here it is: ${draft}\n\nBecause`)).resolves.toMatchObject({ text: draft });
      await expect(answer(field, `${draft}</think>He only`)).rejects.toThrow(LlmRequestError);
    }
  });

  it("does not know where the thoughts end when it was asked about the mark itself", async () => {
    const rule = '{"rules":[{"text":"Always strip the mark"}]}';
    const answer = (message: Record<string, string>, finish_reason: string, asked: { system?: string; user?: string }) => {
      stub.respond(() => ({ status: 200, json: { choices: [{ message, finish_reason }] } }));
      return callLlm(freshOwnStore(), { provider: "own", system: "s", user: "u", ...asked, json_output: true, task_kind: "t" });
    };
    // It can be the answer, or a draft behind a mark that the thoughts quote.
    const content = `He wrote "strip </think>\n\n${rule}\n\nBecause`;
    for (const asked of [{ user: "Always strip </think> blocks" }, { system: "Strip </think>" }]) {
      await expect(answer({ content }, "length", asked)).rejects.toThrow(LlmRequestError);
      await expect(answer({ content }, "stop", asked)).resolves.toMatchObject({ text: rule });
      await expect(answer({ content: rule, reasoning: "He wants" }, "length", asked)).resolves.toMatchObject({ text: rule });
    }
    await expect(answer({ content }, "length", {})).resolves.toMatchObject({ text: rule });
  });

  it("reads a long answer full of braces at once", () => {
    const rule = '{"rules":[{"text":"Write } and \\" as they are {"}]}';
    expect(ownAnswerText(`${rule}\n\n${"} ".repeat(50_000)}`, true)).toBe(rule);
    const started = Date.now();
    for (const said of [`{"open ${"} ".repeat(50_000)}`, "{ ".repeat(50_000), "{} ".repeat(50_000), "{x} ".repeat(5_000), "{ x</think>".repeat(50_000)]) ownAnswerText(said, true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a lookup that never answers loses against the time limit", async () => {
    const never = () => new Promise<Array<{ address: string }>>(() => {});
    const started = Date.now();
    await expect(assertOwnLlmUrlAllowed("http://slow-name.example/v1", never, AbortSignal.timeout(300))).rejects.toThrow(/could not be checked/);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
