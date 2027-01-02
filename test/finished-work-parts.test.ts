import { beforeEach, describe, expect, it, vi } from "vitest";
import { freshOwnStore } from "./helpers/own-server.js";
import type { RecallDb } from "../src/db/client.js";

const block = vi.hoisted(() => ({ text: "Finished block." as string | null }));
const parts = vi.hoisted(() => ({ texts: ["one", "two", "three", "four"] as string[] }));

vi.mock("../src/compiler/session-list.js", () => ({
  SESSION_LIST_MAX_PART_CHARS: 9_000,
  SESSION_LIST_MAX_PARTS: 4,
  resolveSessionListMode: () => "all",
  buildSessionList: () => ({ repo: "acme/cafe", parts: parts.texts.map((text) => ({ text, memory_ids: [] })), omitted_count: 0 }),
}));
vi.mock("../src/compiler/finished-work.js", () => ({ finishedWorkBlock: () => block.text }));

import { handleSessionListHook } from "../src/cli/hook.js";

let db: RecallDb;
beforeEach(() => { db = freshOwnStore(); parts.texts = ["one", "two", "three", "four"]; block.text = "Finished block."; });

describe("finished-work block in a list of four parts", () => {
  it("is appended to the last part when it fits", async () => {
    parts.texts[3] = "four";
    const result = await handleSessionListHook({ session_id: "s2", agent: "claude-code", repo: "acme/cafe", part: 4 }, { db });
    expect(result.text).toBe("four\n\nFinished block.");
  });

  it("is left out when it does not fit, and the list is unchanged", async () => {
    parts.texts[3] = "x".repeat(8_990);
    block.text = "Finished block.";
    const result = await handleSessionListHook({ session_id: "s2", agent: "claude-code", repo: "acme/cafe", part: 4 }, { db });
    expect(result.text).toBe("x".repeat(8_990));
  });
});
