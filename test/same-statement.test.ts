import { describe, expect, it } from "vitest";
import { changedDetail } from "../src/capture/same-statement.js";
import type { MemoryType } from "../src/types.js";

// Forward and reverse results: the first detail missing from the other
// text. For decisions the first differing content word, from the new text.
const cases: Array<{ a: string; b: string; type: MemoryType; forward: string | null; reverse: string | null }> = [
  // Names
  {
    a: "The billing database at Acme is led by Arben this quarter and next",
    b: "The billing database at Acme is led by Drita this quarter and next",
    type: "rule", forward: "Arben", reverse: "Drita",
  },
  {
    a: "The billing database at Acme is led by Arben this quarter and next",
    b: "The billing database at Acme is led by Drita this quarter and next",
    type: "decision", forward: "Arben", reverse: "Drita",
  },
  { a: "The Müller team owns the queue", b: "The Möller team owns the queue", type: "rule", forward: "Müller", reverse: "Möller" },
  { a: "Çelik owns the queue", b: "çelik owns the queue", type: "rule", forward: null, reverse: null },
  { a: "Use TypeScript for new code", b: "Use typescript for new code", type: "rule", forward: null, reverse: null },
  { a: "Always use pnpm", b: "Use pnpm", type: "rule", forward: null, reverse: null },
  { a: "Done. Use pnpm", b: "Done. Always use pnpm", type: "rule", forward: null, reverse: null },
  { a: "Note: the Arben team leads", b: "Note: the Drita team leads", type: "rule", forward: "Arben", reverse: "Drita" },
  { a: "The Acme team ships it", b: "The Beta team ships it", type: "rule", forward: "Acme", reverse: "Beta" },
  // Numbers
  { a: "The service accepts 100 requests", b: "The service accepts 200 requests", type: "rule", forward: "100", reverse: "200" },
  { a: "The service accepts 100 requests", b: "The service accepts 200 requests", type: "decision", forward: "100", reverse: "200" },
  { a: "1,000 rows are kept", b: "1000 rows are kept", type: "rule", forward: null, reverse: null },
  { a: "Version 2.1.0 is current", b: "Version 2.1.1 is current", type: "rule", forward: "2.1.0", reverse: "2.1.1" },
  { a: "The job runs at 10:30", b: "The job runs at 10:31", type: "rule", forward: "10:30", reverse: "10:31" },
  { a: "The rate is 12.5 percent", b: "The rate is 12.6 percent", type: "rule", forward: "12.5", reverse: "12.6" },
  { a: "The limit is 100MB", b: "The limit is 100 MB", type: "rule", forward: null, reverse: null },
  { a: "The limit is 100MB", b: "The limit is 200 MB", type: "rule", forward: "100", reverse: "200" },
  {
    a: "The nightly release is scheduled for 12 January in the production environment only",
    b: "The nightly release is scheduled for 19 January in the production environment only",
    type: "decision", forward: "12", reverse: "19",
  },
  // Decisions keep content order.
  { a: "Arben reports to Drita", b: "Drita reports to Arben", type: "decision", forward: "Drita", reverse: "Arben" },
  { a: "Arben reports to Drita", b: "Drita reports to Arben", type: "rule", forward: null, reverse: null },
  { a: "The nightly job runs on staging", b: "The nightly job runs on production", type: "decision", forward: "production", reverse: "staging" },
  { a: "Drita owns the queue now.", b: "Drita now owns the queue", type: "decision", forward: null, reverse: null },
  { a: "Use pnpm, not npm", b: "Use pnpm, no npm", type: "decision", forward: "no", reverse: "not" },
  { a: "100 and 200 are the limits", b: "200 and 100 are the limits", type: "rule", forward: null, reverse: null },
  { a: "100 and 200 are the limits", b: "200 and 100 are the limits", type: "decision", forward: "200", reverse: "100" },
  { a: "Always use pnpm in this repo", b: "Always use pnpm in this repo", type: "decision", forward: null, reverse: null },
];

describe("changedDetail", () => {
  for (const { a, b, type, forward, reverse } of cases) {
    it(`detects the change for ${JSON.stringify(a)} vs ${JSON.stringify(b)} (${type})`, () => {
      expect(changedDetail(a, b, type)).toBe(forward);
      expect(changedDetail(b, a, type)).toBe(reverse);
    });
  }

  it("stays fast on a 100,000 character text", () => {
    const text = "The billing database at Acme is led by Arben this quarter and next. ".repeat(1700);
    expect(text.length).toBeGreaterThan(100_000);
    const start = performance.now();
    expect(changedDetail(text, text, "decision")).toBeNull();
    expect(performance.now() - start).toBeLessThan(200);
  });
});
