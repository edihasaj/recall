import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MAX_ONNX_THREADS,
  onnxIntraOpThreads,
  onnxSessionOptions,
} from "../src/embeddings/onnx-session.js";

describe("ONNX session options", () => {
  it("caps the thread pool on many-core machines", () => {
    expect(onnxIntraOpThreads({}, 24)).toBe(DEFAULT_MAX_ONNX_THREADS);
    expect(onnxIntraOpThreads({}, 128)).toBe(DEFAULT_MAX_ONNX_THREADS);
  });

  it("uses half the cores on small machines and never zero", () => {
    expect(onnxIntraOpThreads({}, 4)).toBe(2);
    expect(onnxIntraOpThreads({}, 2)).toBe(1);
    expect(onnxIntraOpThreads({}, 1)).toBe(1);
    expect(onnxIntraOpThreads({}, 0)).toBe(1);
  });

  it("honours RECALL_ONNX_THREADS within the core count", () => {
    expect(onnxIntraOpThreads({ RECALL_ONNX_THREADS: "1" }, 24)).toBe(1);
    expect(onnxIntraOpThreads({ RECALL_ONNX_THREADS: "8" }, 24)).toBe(8);
    expect(onnxIntraOpThreads({ RECALL_ONNX_THREADS: "64" }, 24)).toBe(24);
  });

  it("ignores invalid overrides", () => {
    for (const value of ["0", "-2", "abc", "2.5", ""]) {
      expect(onnxIntraOpThreads({ RECALL_ONNX_THREADS: value }, 24)).toBe(DEFAULT_MAX_ONNX_THREADS);
    }
  });

  it("disables spinning so idle workers release the CPU", () => {
    const options = onnxSessionOptions({}, 24);
    expect(options.interOpNumThreads).toBe(1);
    expect(options.extra.session.intra_op.allow_spinning).toBe("0");
    expect(options.extra.session.inter_op.allow_spinning).toBe("0");
  });

  it("is passed to every local ONNX model", () => {
    const files = [
      "src/embeddings/providers/all-minilm-l6-v2.ts",
      "src/embeddings/providers/bge-small-en-v1.5.ts",
      "src/embeddings/providers/multilingual-e5.ts",
      "src/embeddings/providers/nomic.ts",
      "src/embeddings/reranker.ts",
    ];
    for (const file of files) {
      const source = readFileSync(join(import.meta.dirname, "..", file), "utf8");
      expect(source, file).toMatch(/session_options: onnxSessionOptions\(\)/);
    }
  });
});
