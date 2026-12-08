import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { getDirectorySizeCached } from "../src/embeddings/cache.js";

describe("cached model directory size", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("reuses the last walk for a minute so /health stays cheap, then walks again", () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-cache-size-"));
    dirs.push(dir);
    writeFileSync(join(dir, "model.bin"), Buffer.alloc(100));

    expect(getDirectorySizeCached(dir, 1_000)).toBe(100);

    writeFileSync(join(dir, "tokenizer.json"), Buffer.alloc(50));
    expect(getDirectorySizeCached(dir, 30_000)).toBe(100);
    expect(getDirectorySizeCached(dir, 61_001)).toBe(150);
  });
});
