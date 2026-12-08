import { Command } from "commander";
import { initDb } from "../db/client.js";
import {
  bootstrapEmbeddings,
  ensureEmbeddingProviderReady,
  getEmbeddingModelInfo,
  hybridSearch,
  loadEmbeddingConfigFromEnv,
  rebuildEmbeddingIndex,
  verifyEmbeddings,
} from "../embeddings/embeddings.js";

export function registerEmbeddingsCommands(program: Command): void {
  // --- Phase 1: embeddings ---

  const embeddingsCmd = program
    .command("embeddings")
    .description("Manage canonical embedding state");

  embeddingsCmd
    .command("setup")
    .description("Pre-fetch the active embedding model into the local cache")
    .action(async () => {
      const config = loadEmbeddingConfigFromEnv();
      if (!config) {
        console.error("Embeddings are disabled. Unset RECALL_EMBEDDINGS_DISABLED=true to enable local embeddings.");
        process.exit(1);
      }

      const before = getEmbeddingModelInfo(config)!;
      if (!before.cached) {
        const approx = before.estimated_size_mb ? `~${before.estimated_size_mb}MB` : "download";
        console.log(`Fetching embedding model (one-time, ${approx}) -> ${before.cache_path}`);
      }

      const info = await ensureEmbeddingProviderReady(config);
      if (!info) {
        console.error("Failed to initialize embedding provider.");
        process.exit(1);
      }

      console.log(`Provider: ${info.provider}`);
      console.log(`Model:    ${info.model}`);
      console.log(`Cache:    ${info.cache_path}`);
      console.log(`Size:     ${info.size_label}`);
    });

  embeddingsCmd
    .command("info")
    .description("Show active embedding provider and cache details")
    .action(() => {
      const info = getEmbeddingModelInfo();
      if (!info) {
        console.error("Embeddings are disabled. Unset RECALL_EMBEDDINGS_DISABLED=true to enable local embeddings.");
        process.exit(1);
      }

      console.log(`Provider: ${info.provider}`);
      console.log(`Model:    ${info.model}`);
      console.log(`Dims:     index=${info.index_dimensions} canonical=${info.canonical_dimensions}`);
      console.log(`Version:  ${info.version}`);
      console.log(`Cached:   ${info.cached ? "yes" : "no"}`);
      console.log(`Size:     ${info.size_label}`);
      console.log(`Cache:    ${info.cache_path}`);
      if (info.task_prefix) {
        console.log(`Prefix:   ${info.task_prefix}`);
      }
    });

  embeddingsCmd
    .command("bootstrap")
    .description("Generate or refresh embeddings for eligible memories")
    .option("-r, --repo <repo>", "Limit bootstrap to one repo")
    .action(async (opts) => {
      const db = initDb();
      const config = loadEmbeddingConfigFromEnv();
      if (!config) {
        console.error("Embeddings are disabled. Unset RECALL_EMBEDDINGS_DISABLED=true to enable local embeddings.");
        process.exit(1);
      }

      const count = await bootstrapEmbeddings(db, config, {
        repo: opts.repo,
      });
      console.log(`Bootstrapped ${count} embeddings.`);
    });

  embeddingsCmd
    .command("verify")
    .description("Verify embedding coverage and stale content hashes")
    .option("-r, --repo <repo>", "Limit verification to one repo")
    .action((opts) => {
      const db = initDb();
      const config = loadEmbeddingConfigFromEnv();
      if (!config) {
        console.error("Embeddings are disabled. Unset RECALL_EMBEDDINGS_DISABLED=true to enable local embeddings.");
        process.exit(1);
      }

      const result = verifyEmbeddings(db, config, {
        repo: opts.repo,
      });
      console.log(`Eligible: ${result.eligible}`);
      console.log(`Stored:   ${result.stored}`);
      console.log(`Stale:    ${result.stale}`);
      console.log(`Indexed:  ${result.indexed}`);
      console.log(`Drift:    ${result.index_drift}`);
      console.log(`Lexical:  ${result.lexical_indexed}`);
      console.log(`LexDrift: ${result.lexical_drift}`);
    });

  embeddingsCmd
    .command("rebuild-index")
    .description("Rebuild derived retrieval indexes from canonical memories")
    .option("-r, --repo <repo>", "Limit rebuild to one repo")
    .action((opts) => {
      const db = initDb();
      const config = loadEmbeddingConfigFromEnv();
      const result = rebuildEmbeddingIndex(db, config, {
        repo: opts.repo,
      });
      console.log(`Rebuilt sqlite-vec index with ${result.vector_rows} rows.`);
      console.log(`Rebuilt FTS5 index with ${result.lexical_rows} rows.`);
    });

  program
    .command("search")
    .description("Hybrid lexical + vector search across memories")
    .argument("<query>", "Search query")
    .option("-r, --repo <repo>", "Filter by repo")
    .option("-n, --limit <n>", "Max results", "10")
    .action(async (query: string, opts) => {
      const db = initDb();
      const config = loadEmbeddingConfigFromEnv();
      const results = await hybridSearch(db, query, config, {
        repo: opts.repo,
        limit: parseInt(opts.limit),
      });

      if (results.length === 0) {
        console.log("No matching memories found.");
        return;
      }

      for (const r of results) {
        console.log(
          `${r.memory.id.slice(0, 8)}  (score=${r.score.toFixed(3)} vec=${r.similarity.toFixed(3)} lex=${r.lexical_score.toFixed(3)}) [${r.memory.status}] ${r.memory.text}`,
        );
      }
    });
}
