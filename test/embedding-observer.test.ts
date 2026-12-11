import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmbeddingConfig } from "../src/types.js";

const { pipelineMock, layerNormMock } = vi.hoisted(() => ({
  pipelineMock: vi.fn(),
  layerNormMock: vi.fn((tensor: MockTensor) => tensor),
}));

vi.mock("@huggingface/transformers", () => ({
  pipeline: pipelineMock,
  layer_norm: layerNormMock,
}));
vi.mock("../src/embeddings/cache.js", () => ({ ensureEmbeddingCachePath: () => "/tmp/recall-observer" }));

class MockTensor {
  constructor(public dims: number[], public data: Float32Array) {}
  normalize() { return this; }
  slice() { return this; }
}

const providers = [
  ["nomic", "../src/embeddings/providers/nomic.js", "createNomicProvider"],
  ["multilingual-e5", "../src/embeddings/providers/multilingual-e5.js", "createMultilingualE5Provider"],
  ["all-MiniLM-L6-v2", "../src/embeddings/providers/all-minilm-l6-v2.js", "createAllMiniLmL6V2Provider"],
  ["bge-small-en-v1.5", "../src/embeddings/providers/bge-small-en-v1.5.js", "createBgeSmallEnV15Provider"],
] as const;

function config(provider: EmbeddingConfig["provider"]): EmbeddingConfig {
  return { provider, model: "review-model", dimensions: 3, version: "review", similarity_threshold: 0.8 };
}

function installExtractor(throws = false) {
  const extractor = vi.fn(async (texts: string[]) => {
    if (throws) throw new Error("inference unavailable");
    return new MockTensor([texts.length, 3], new Float32Array(texts.length * 3).fill(1));
  });
  pipelineMock.mockResolvedValue(extractor);
  return extractor;
}

afterEach(() => {
  vi.restoreAllMocks();
  pipelineMock.mockReset();
  layerNormMock.mockClear();
});

describe("embedding observer", () => {
  it.each(providers)("reports actual load and inference for %s without payloads", async (providerName, path, factoryName) => {
    vi.resetModules();
    const extractor = installExtractor();
    const { setEmbeddingObserver } = await import("../src/embeddings/embedding-observer.js");
    const module = await import(path);
    const provider = (module[factoryName] as (value: EmbeddingConfig) => { prepare(): Promise<void>; embed(text: string, purpose: "query"): Promise<Float32Array>; embedBatch(texts: string[], purpose: "document"): Promise<Float32Array[]> })(config(providerName));
    const events: Array<Record<string, unknown>> = [];
    setEmbeddingObserver((event) => events.push(event));

    await provider.prepare();
    await provider.prepare();
    await provider.embed("private query sentinel", "query");
    await provider.embedBatch(["private document one", "private document two"], "document");
    await provider.embedBatch([], "document");

    expect(pipelineMock).toHaveBeenCalledTimes(1);
    expect(extractor).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      { type: "model_load_started" },
      { type: "model_load_completed" },
      { type: "inference_started", purpose: "query", count: 1 },
      { type: "inference_completed", purpose: "query", count: 1 },
      { type: "inference_started", purpose: "document", count: 2 },
      { type: "inference_completed", purpose: "document", count: 2 },
    ]);
    for (const event of events) expect(Object.keys(event).sort()).toEqual(
      event.type === "inference_started" || event.type === "inference_completed"
        ? ["count", "purpose", "type"]
        : ["type"],
    );
  });

  it("swallows observer failures while the provider continues normally", async () => {
    vi.resetModules();
    installExtractor();
    const { setEmbeddingObserver } = await import("../src/embeddings/embedding-observer.js");
    const { createNomicProvider } = await import("../src/embeddings/providers/nomic.js");
    const provider = createNomicProvider(config("nomic"));
    const events: string[] = [];
    setEmbeddingObserver((event) => { events.push(event.type); throw new Error("observer failure"); });

    await provider.prepare();
    await expect(provider.embed("private", "query")).resolves.toBeInstanceOf(Float32Array);
    expect(events).toEqual(["model_load_started", "model_load_completed", "inference_started", "inference_completed"]);
  });

  it("does not report completed inference when extraction fails", async () => {
    vi.resetModules();
    installExtractor(true);
    const { setEmbeddingObserver } = await import("../src/embeddings/embedding-observer.js");
    const { createNomicProvider } = await import("../src/embeddings/providers/nomic.js");
    const events: string[] = [];
    setEmbeddingObserver((event) => events.push(event.type));
    const provider = createNomicProvider(config("nomic"));

    await provider.prepare();
    await expect(provider.embed("private", "query")).rejects.toThrow("inference unavailable");
    expect(events).toEqual(["model_load_started", "model_load_completed", "inference_started"]);
  });

  it("does not report a completed load for a cached rejected pipeline", async () => {
    vi.resetModules();
    pipelineMock.mockRejectedValue(new Error("load unavailable"));
    const { setEmbeddingObserver } = await import("../src/embeddings/embedding-observer.js");
    const { createNomicProvider } = await import("../src/embeddings/providers/nomic.js");
    const events: string[] = [];
    setEmbeddingObserver((event) => events.push(event.type));
    const provider = createNomicProvider(config("nomic"));

    await expect(provider.prepare()).rejects.toThrow("load unavailable");
    await expect(provider.prepare()).rejects.toThrow("load unavailable");
    expect(pipelineMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["model_load_started"]);
  });
});
