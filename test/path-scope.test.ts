import { describe, expect, it, vi } from "vitest";
import { compileContext } from "../src/compiler/context.js";
import { compileContextHybridLocal } from "../src/compiler/context-hybrid.js";
import { initStandaloneDb } from "../src/db/client.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import { toolCallTouchesMemory } from "../src/models/memory-injections.js";

describe("file-scoped memory retrieval", () => {
  it.each([
    ["src/app", ["src/app", "src/app/index.ts", "src/app/api/index.ts"], ["src/application/index.ts"]],
    ["src/app/", ["src/app", "src/app/index.ts"], ["src/application/index.ts"]],
    ["src/app**", ["src/app", "src/app/index.ts"], ["src/application/index.ts"]],
    ["src/app/**", ["src/app", "src/app/index.ts", "src/app/api/index.ts"], ["src/application/index.ts"]],
    ["src/**/index.ts", ["src/index.ts", "src/app/api/index.ts"], ["src/app/indexXts", "src/app/entry.ts"]],
    ["src/app/*.ts", ["src/app/index.ts"], ["src/app/api/index.ts", "src/app/indexXts"]],
    ["src/*/**", ["src/app", "src/app/api/index.ts"], ["src"]],
    ["src/[app]/*.ts", ["src/[app]/index.ts"], ["src/a/index.ts"]],
  ])("matches %s by path segment", async (path_scope, matches, misses) => {
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    const db = initStandaloneDb(":memory:");
    try {
      const repo = "test/path-scope";
      const rule = "Use strict null checks";
      const id = createMemory(db, {
        type: "rule",
        text: rule,
        repo,
        scope: "path",
        path_scope,
        source: "user_correction",
        confidence: 0.9,
      });
      const memory = getMemory(db, id)!;

      for (const path of [...matches, ...misses]) {
        const expected = matches.includes(path) ? [id] : [];
        expect.soft(compileContext(db, { repo, path }).memories_included, path).toEqual(expected);
        const queried = await compileContextHybridLocal(db, { repo, path, query_text: rule });
        expect.soft(queried.memories_included, path).toEqual(expected);
        expect.soft(toolCallTouchesMemory(memory, { name: rule, path }), path).toBe(expected.length > 0);
      }
    } finally {
      db.$client.close();
      vi.unstubAllEnvs();
    }
  });
});
