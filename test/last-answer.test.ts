import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCodexThreadSource } from "../src/cli/codex-thread-origin.js";
import { lastAnswerIn } from "../src/hooks/last-answer.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "recall-last-answer-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const session = (...records: unknown[]): string => {
  const file = join(dir, "session.jsonl");
  writeFileSync(file, records.map((record) => (typeof record === "string" ? record : JSON.stringify(record))).join("\n") + "\n");
  return file;
};
const claude = (content: unknown, more: object = {}) => ({ type: "assistant", isSidechain: false, message: { role: "assistant", content }, ...more });
const codex = (text: string, role = "assistant") => ({ type: "response_item", payload: { type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }] } });

describe("what the agent wrote last", () => {
  it("is the last text of Claude Code, not a tool and not a thought", () => {
    expect(lastAnswerIn(session(
      claude([{ type: "text", text: "First." }]),
      claude([{ type: "thinking", thinking: "elm or ash" }, { type: "text", text: "Shall it go on elm" }, { type: "text", text: "or on ash?" }]),
      claude([{ type: "tool_use", name: "Bash", input: { command: "ls" } }]),
      { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "assistant" }] } },
      { type: "system", subtype: "turn_duration" },
    ))).toBe("Shall it go on elm\nor on ash?");
  });

  it("is the last text of Codex, not the user's and not a tool's", () => {
    expect(lastAnswerIn(session(
      { type: "session_meta", payload: { source: "vscode" } },
      codex("First."),
      codex("Shall it go on elm or on ash?"),
      { type: "response_item", payload: { type: "message", role: "user", to: "assistant", content: [{ type: "input_text", text: "on ash" }] } },
      { type: "response_item", payload: { type: "function_call_output", output: '"assistant"' } },
      { type: "event_msg", payload: { type: "agent_message", role: "assistant", message: "a report" } },
    ))).toBe("Shall it go on elm or on ash?");
  });

  it("is a text that Claude Code keeps without parts", () => {
    expect(lastAnswerIn(session(claude("Shall it go on elm?")))).toBe("Shall it go on elm?");
  });

  it("is not what a helper of the agent wrote to it", () => {
    expect(lastAnswerIn(session(claude([{ type: "text", text: "Mine." }]), claude([{ type: "text", text: "The helper's." }], { isSidechain: true })))).toBe("Mine.");
  });

  it("is no end when the agent went on after it, or when the user stopped it", () => {
    const asked = "Every repo from now on? I look at the lockfile first.";
    const asks = claude([{ type: "text", text: asked }]);
    const call = claude([{ type: "tool_use", name: "Bash", input: { command: "ls" } }]);
    const user = (content: unknown) => ({ type: "user", message: { role: "user", content } });
    const result = user([{ type: "tool_result", content: "[Request interrupted by user]" }]);
    const stopped = user([{ type: "text", text: "[Request interrupted by user]" }]);
    const item = (type: string, kind = "response_item") => ({ type: kind, payload: { type } });
    const asEnd = (...records: unknown[]) => [lastAnswerIn(session(...records), true), lastAnswerIn(session(...records))];
    for (const after of [[call], [call, result], [stopped], [call, result, stopped]]) expect(asEnd(asks, ...after)).toEqual([null, asked]);
    expect(asEnd(claude([{ type: "text", text: asked }, { type: "tool_use", name: "Bash" }]))).toEqual([null, asked]);
    // What came before it, what a helper does, and what only looks like a stop.
    for (const after of [[], [{ ...call, isSidechain: true }], [result], [user("assistant")], [user([null, { type: "text", text: "assistant" }])], [{ type: "system", content: "assistant" }]]) {
      expect(asEnd(call, result, stopped, asks, ...after)).toEqual([asked, asked]);
    }
    for (const after of [item("function_call"), item("custom_tool_call"), item("turn_aborted", "event_msg")]) expect(asEnd(codex(asked), after)).toEqual([null, asked]);
    const output = { type: "response_item", payload: { type: "function_call_output", name: "make_call" } };
    for (const after of [item("reasoning"), output, item("task_complete", "event_msg")]) expect(asEnd(item("function_call"), codex(asked), after)).toEqual([asked, asked]);
  });

  it("is the end of a long text", () => {
    const answer = lastAnswerIn(session(claude([{ type: "text", text: `${"a".repeat(5_000)} Shall it go on elm?` }])))!;
    expect(answer).toHaveLength(1_500);
    expect(answer.startsWith("…a")).toBe(true);
    expect(answer.endsWith("Shall it go on elm?")).toBe(true);
  });

  it("is found in a long session without reading all of it", () => {
    const file = session(claude([{ type: "text", text: "Too far away." }]), { type: "user", message: { content: "x".repeat(600 * 1024) } });
    expect(lastAnswerIn(file)).toBeNull();
    appendFileSync(file, `${JSON.stringify(claude([{ type: "text", text: "Near." }]))}\n`);
    expect(lastAnswerIn(file)).toBe("Near.");
  });

  it("passes over a line that is cut off or still being written", () => {
    const file = session(claude([{ type: "text", text: "Whole." }]));
    appendFileSync(file, '{"type":"assistant","message":{"content":[{"type":"text","te');
    expect(lastAnswerIn(file)).toBe("Whole.");
  });

  it.skipIf(process.platform === "win32")("does not wait for a pipe that has the name of a session", () => {
    const pipe = join(dir, "pipe.jsonl");
    execFileSync("mkfifo", [pipe]);
    // Whoever waits is set free after three seconds, so that this test fails and does not hang.
    const writer = spawn("sh", ["-c", 'trap "" PIPE; sleep 3; while :; do echo "{}" > "$0"; done', pipe], { stdio: "ignore", detached: true });
    try {
      const began = Date.now();
      expect([lastAnswerIn(pipe), readCodexThreadSource(pipe)]).toEqual([null, null]);
      expect(Date.now() - began).toBeLessThan(2_000);
    } finally {
      process.kill(-writer.pid!, "SIGKILL");
    }
  });

  it("is nothing without a file, without an answer in it, or in another kind of file", () => {
    expect(lastAnswerIn(undefined)).toBeNull();
    expect(lastAnswerIn(join(dir, "none.jsonl"))).toBeNull();
    expect(lastAnswerIn(dir)).toBeNull();
    expect(lastAnswerIn(session({ type: "user", message: { content: "hello" } }, "null", '"assistant"'))).toBeNull();
    const other = join(dir, "notes.txt");
    writeFileSync(other, `${JSON.stringify(claude([{ type: "text", text: "Private." }]))}\n`);
    expect(lastAnswerIn(other)).toBeNull();
  });
});
