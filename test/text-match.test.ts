import { describe, expect, it } from "vitest";
import {
  matchTokens,
  retrievalMatchScore,
  textMatchScore,
  textMatches,
} from "../src/text/match.js";

describe("text match normalization", () => {
  it("matches negation/replacement paraphrases", () => {
    expect(textMatches(
      "stop using npm; pnpm only",
      "Do not use npm. Use pnpm instead.",
      0.62,
    )).toBe(true);
  });

  it("matches completion paraphrases over package commands", () => {
    expect(textMatches(
      "I ran the package command with pnpm and kept the lockfile in sync.",
      "Use pnpm for package commands.",
      0.62,
    )).toBe(true);
  });

  it("keeps one-token overlap below the normal threshold", () => {
    const score = textMatchScore(
      "I used npm for this one command.",
      "Do not use npm. Use pnpm instead.",
    );
    expect(score.score).toBeLessThan(0.62);
  });

  it("recovers exact short tool-name queries", () => {
    expect(textMatchScore(
      "uv",
      "Use uv for Python dependency management.",
    ).score).toBeGreaterThanOrEqual(0.62);
    expect(textMatchScore(
      "shotport",
      "Use Shotport first for screenshots.",
    ).score).toBeGreaterThanOrEqual(0.62);
  });

  it("does not treat a bare negation as distinctive evidence", () => {
    expect(textMatchScore(
      "must not",
      "Do not infer broad coverage; blocked results must include the blocker.",
    ).score).toBeLessThan(0.62);
  });

  it("normalizes ES version phrasing for module rules", () => {
    expect(matchTokens("Use ES2022 modules")).toContain("es");
    expect(textMatches("Use modern ES modules", "Use ES2022 modules", 0.62)).toBe(true);
  });

  it("normalizes plural words ending in es", () => {
    expect(matchTokens("Avoid em dashes")).toContain("dash");
    expect(textMatchScore(
      "em dash writing",
      "Never use em dashes in written output.",
    ).score).toBeGreaterThanOrEqual(0.45);
  });

  it.each([
    ["pass", "passes"],
    ["class", "classes"],
    ["status", "statuses"],
    ["house", "houses"],
  ])("normalizes %s and %s to the same intact singular", (singular, plural) => {
    expect(matchTokens(singular)).toEqual([singular]);
    expect(matchTokens(plural)).toEqual([singular]);
    expect(retrievalMatchScore(singular, plural).score).toBe(1);
    expect(retrievalMatchScore(plural, singular).score).toBe(1);
  });

  it("splits camelCase identifiers for natural-language queries", () => {
    expect(textMatchScore(
      "kubernetes privileged security context",
      "Do not set securityContext.privileged=true.",
    ).score).toBeGreaterThanOrEqual(0.45);
  });

  it("matches package-manager language to dependency-management rules", () => {
    expect(textMatchScore(
      "python package manager",
      "Use uv for Python dependency management.",
    ).score).toBeGreaterThanOrEqual(0.45);
  });
});

const TUNNEL_RULE =
  "Always use the fixed tunnel domain example.test when asked for a tunnel; " +
  "never use a random domain unless a request names one.";

describe("retrieval match score", () => {
  it("scores filler-only and negation overlap at zero", () => {
    // The generic scorer clears the 0.45 query floor on these prompts by
    // matching "fix", the negation-normalized "not" (from "never") and
    // "one". That is the relevance leak retrievalMatchScore closes.
    expect(textMatchScore("fix these other ones not fixed as well", TUNNEL_RULE).score)
      .toBeGreaterThanOrEqual(0.45);
    expect(retrievalMatchScore("fix these other ones not fixed as well", TUNNEL_RULE).score)
      .toBe(0);
    expect(retrievalMatchScore("anything else I can use it for no?", TUNNEL_RULE).score)
      .toBe(0);
  });

  it("scores distinctive-token overlap above the query floor", () => {
    expect(retrievalMatchScore("which tunnel domain should I use", TUNNEL_RULE).score)
      .toBeGreaterThanOrEqual(0.45);
    expect(retrievalMatchScore("set up a tunnel with the fixed domain", TUNNEL_RULE).score)
      .toBeGreaterThanOrEqual(0.45);
  });

  it("keeps the single distinctive token boost", () => {
    expect(retrievalMatchScore("tunnel", TUNNEL_RULE).score).toBeGreaterThanOrEqual(0.45);
    expect(retrievalMatchScore("pnpm", "Use pnpm as the package manager for installs.").score)
      .toBeGreaterThanOrEqual(0.45);
  });

  it("does not boost a longer chat prompt that filler removal shrinks to one word", () => {
    const rule = "Always verify a reported problem before changing code.";
    expect(retrievalMatchScore("ok let's do that and verify", rule).score).toBeLessThan(0.45);
    expect(retrievalMatchScore("verify", rule).score).toBeGreaterThanOrEqual(0.45);
    expect(retrievalMatchScore("use pnpm", "Use pnpm as the package manager for installs.").score)
      .toBeGreaterThanOrEqual(0.45);
  });

  it("does not boost two-word chat replies that shrink to one word", () => {
    expect(retrievalMatchScore("ok thanks", "Thank the contributor in CHANGELOG.md when merging.").score)
      .toBeLessThan(0.45);
    expect(retrievalMatchScore("yes continue", "Continue CI reruns until checks are green.").score)
      .toBeLessThan(0.45);
    expect(retrievalMatchScore("fix tests", "Add a regression test for every bug fix.").score)
      .toBeLessThan(0.45);
  });

  it("keeps tool names that look like filler", () => {
    expect(retrievalMatchScore("run make", "Run make lint before pushing.").score)
      .toBeGreaterThanOrEqual(0.45);
    expect(retrievalMatchScore("go tests", "Run go tests with the race detector.").score)
      .toBeGreaterThanOrEqual(0.45);
  });

  it("does not boost a single filler or negation token", () => {
    expect(retrievalMatchScore("fix", TUNNEL_RULE).score).toBe(0);
    expect(retrievalMatchScore("not", TUNNEL_RULE).score).toBe(0);
    expect(retrievalMatchScore("one", TUNNEL_RULE).score).toBe(0);
  });

  it("matches textMatchScore when neither side carries filler words", () => {
    const query = "tunnel domain configuration";
    expect(retrievalMatchScore(query, TUNNEL_RULE).score)
      .toBe(textMatchScore(query, TUNNEL_RULE).score);
  });

  it("keeps negation matching for the correction scorer", () => {
    // "not" (normalized from "do not"/"never") still counts as a shared
    // token for textMatchScore, which correction matching relies on, while
    // the retrieval score discounts it to the remaining distinctive token.
    const left = "do not use random";
    const right = "never use a random domain";
    expect(textMatchScore(left, right).score).toBeGreaterThanOrEqual(0.62);
    expect(retrievalMatchScore(left, right).score).toBeLessThan(textMatchScore(left, right).score);
  });
});
