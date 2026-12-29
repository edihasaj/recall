import { describe, it, expect } from "vitest";
import { checkContradiction } from "../src/contradictions/detector.js";
import { identifierFlip, textFeatures } from "../src/contradictions/features.js";
import { termPolarities } from "../src/contradictions/polarity.js";
import type { MemoryItem } from "../src/types.js";

function memory(id: number, text: string): MemoryItem {
  return {
    id: `m-${id}`, type: "rule", text, scope: "global", path_scope: null, repo: null,
    status: "candidate", confidence: 0.5, source: "user_correction", evidence: [],
    capture_context: null, supersedes: null, created_at: "2026-12-07T00:00:00.000Z",
    updated_at: "2026-12-07T00:00:00.000Z", last_validated_at: null, last_injected_at: null,
    injection_count: 0, override_count: 0, repetition_count: 0, team_id: null,
    sync_version: 0, auto_inject: false, dedupe_key: null, note: null,
  } as unknown as MemoryItem;
}

describe("contradiction detection cost", () => {
  // Recall 2.0.26 re-analysed both texts for every pair, and the clause scan
  // was quadratic in text length. On a 1,400-memory store the background scan
  // blocked the daemon's event loop for about a minute, so MCP clients timed out.
  it("analyses a long text in linear time", () => {
    const text = Array.from({ length: 1500 }, (_, i) => `use tool-${i} for step ${i}, then never use alt-${i}`).join(". ");
    const started = performance.now();
    const polarities = termPolarities(text);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(polarities.get("tool-7")).toBe("endorsed");
    expect(polarities.get("alt-7")).toBe("excluded");
  });

  // Each name once read its clause from the beginning again. One sentence without a full stop took ten seconds.
  it("reads a clause without an end only once", () => {
    const started = performance.now();
    expect(termPolarities(`never use yarn. ${"pnpm npm ".repeat(25_000)}`).get("npm")).toBe("endorsed");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("compares many memories without re-analysing each text per pair", () => {
    const mems = Array.from({ length: 800 }, (_, i) =>
      memory(i, `Always run lint-${i % 40} before pushing; never skip check-${i} in repo ${i}, but keep host-${i}.local reachable.`));
    const started = performance.now();
    let pairs = 0;
    for (let i = 0; i < mems.length; i++) {
      for (let j = i + 1; j < mems.length; j++) {
        checkContradiction(mems[i], mems[j]);
        pairs += 1;
      }
    }
    expect(pairs).toBe(319_600);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("contradiction features", () => {
  it("reports the first identifier the texts disagree about, in the first text's order", () => {
    const a = textFeatures("keep edi-aios and gh-cli as defaults");
    const b = textFeatures("never use gh-cli; avoid edi-aios");
    expect(identifierFlip(a, b)).toBe("edi-aios");
  });

  it("ignores identifiers whose polarity is mixed inside one text", () => {
    const a = textFeatures("use pnpm-9 here, but never pnpm-9 in CI");
    const b = textFeatures("never use pnpm-9");
    expect(identifierFlip(a, b)).toBeNull();
  });

  it("still flags direct negation about the same subject", () => {
    const result = checkContradiction(
      memory(1, "always squash merge pull requests"),
      memory(2, "never squash merge pull requests"),
    );
    expect(result?.type).toBe("direct_negation");
  });
});
