import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_RETRIEVAL_MODE,
  RETRIEVAL_MODE_ENV,
  isLexicalFirst,
  resolveRetrievalMode,
} from "../src/embeddings/retrieval-mode";

const originalEnv = process.env[RETRIEVAL_MODE_ENV];

afterEach(() => {
  if (originalEnv === undefined) delete process.env[RETRIEVAL_MODE_ENV];
  else process.env[RETRIEVAL_MODE_ENV] = originalEnv;
});

describe("resolveRetrievalMode", () => {
  it("uses an explicit mode, ignoring the env var", () => {
    process.env[RETRIEVAL_MODE_ENV] = "lexical-first";
    expect(resolveRetrievalMode("hybrid")).toBe("hybrid");
    expect(resolveRetrievalMode("  LEXICAL-FIRST ")).toBe("lexical-first");
    expect(isLexicalFirst("lexical-first")).toBe(true);
  });

  it("enables lexical-first from RECALL_RETRIEVAL_MODE when no mode is passed", () => {
    process.env[RETRIEVAL_MODE_ENV] = "lexical-first";
    expect(resolveRetrievalMode()).toBe("lexical-first");
    expect(resolveRetrievalMode(undefined)).toBe("lexical-first");
    expect(resolveRetrievalMode(null)).toBe("lexical-first");
    expect(isLexicalFirst()).toBe(true);
  });

  it("falls back to hybrid for invalid or unset values", () => {
    expect(DEFAULT_RETRIEVAL_MODE).toBe("hybrid");
    delete process.env[RETRIEVAL_MODE_ENV];
    expect(resolveRetrievalMode()).toBe("hybrid");
    expect(isLexicalFirst()).toBe(false);
    for (const junk of ["", "   ", "semantic", "lexical", "lexical_first", "true", "42"]) {
      process.env[RETRIEVAL_MODE_ENV] = junk;
      expect(resolveRetrievalMode()).toBe("hybrid");
      expect(resolveRetrievalMode(junk)).toBe("hybrid");
    }
    process.env[RETRIEVAL_MODE_ENV] = "lexical-first";
    expect(resolveRetrievalMode("nonsense")).toBe("hybrid");
  });
});
