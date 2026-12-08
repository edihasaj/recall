import { Command } from "commander";
import { initDb } from "../db/client.js";
import { queryMemories } from "../models/memory.js";

export function registerGraphCommands(program: Command): void {
  // --- graph (knowledge graph) ---

  const graphCmd = program
    .command("graph")
    .description("Inspect and rebuild the knowledge graph (entities + relations)");

  graphCmd
    .command("stats")
    .description("Show entity/relation counts")
    .action(async () => {
      const db = initDb();
      const { countEntities, countRelations } = await import("../graph/store.js");
      console.log(`entities:  ${countEntities(db)}`);
      console.log(`relations: ${countRelations(db)}`);
    });

  graphCmd
    .command("backfill")
    .description("Run the heuristic extractor over every active memory (idempotent)")
    .option("--repo <repo>", "Limit to a single repo")
    .option("--limit <n>", "Cap rows processed", "10000")
    .option("--rebuild", "Clear all existing entities/relations first, then re-extract")
    .action(async (opts) => {
      const db = initDb();
      const { ingestMemoryHeuristic } = await import("../graph/ingest.js");
      if (opts.rebuild) {
        const { clearGraph } = await import("../graph/store.js");
        clearGraph(db);
        console.log("Cleared existing graph entities and relations.");
      }
      const rows = queryMemories(db, {
        repo: opts.repo,
        status: "active",
        limit: parseInt(opts.limit, 10),
      });
      let totalEntities = 0;
      let totalRelations = 0;
      for (const row of rows) {
        const s = ingestMemoryHeuristic(db, { id: row.id, text: row.text, repo: row.repo });
        totalEntities += s.entities_created_or_updated;
        totalRelations += s.relations_created_or_updated;
      }
      console.log(
        `Processed ${rows.length} memories — entity touches: ${totalEntities}, relation touches: ${totalRelations}`,
      );
    });

  graphCmd
    .command("entities")
    .description("List entities")
    .option("--repo <repo>", "Filter by repo")
    .option("--kind <kind>", "Filter by entity kind")
    .option("--search <q>", "Substring filter on name")
    .option("--limit <n>", "Max rows", "50")
    .action(async (opts) => {
      const db = initDb();
      const { listEntities } = await import("../graph/store.js");
      const rows = listEntities(db, {
        repo: opts.repo,
        kind: opts.kind,
        search: opts.search,
        limit: parseInt(opts.limit, 10),
      });
      if (rows.length === 0) {
        console.log("(no entities)");
        return;
      }
      for (const r of rows) {
        console.log(
          `${r.mention_count.toString().padStart(4)}  ${r.kind.padEnd(10)} ${r.name}  ${r.repo ?? ""}`,
        );
      }
    });

  graphCmd
    .command("query <query...>")
    .description("Run graph-aware retrieval for a query")
    .option("--repo <repo>", "Restrict to repo")
    .option("--hops <n>", "Graph hops", "2")
    .option("--limit <n>", "Max hits", "10")
    .action(async (queryTokens: string[], opts) => {
      const db = initDb();
      const { graphQuery } = await import("../graph/retrieval.js");
      const { loadEmbeddingConfigFromEnv } = await import("../embeddings/embeddings.js");
      const embeddingConfig = loadEmbeddingConfigFromEnv();
      const result = await graphQuery(db, queryTokens.join(" "), embeddingConfig, {
        repo: opts.repo,
        hops: parseInt(opts.hops, 10),
        limit: parseInt(opts.limit, 10),
      });
      console.log(`seeds=${result.seed_count}  expanded_entities=${result.expanded_entities}`);
      for (const h of result.hits) {
        console.log(
          `[${h.via}${h.hops}] score=${h.score.toFixed(3)}  ${h.memory.id.slice(0, 8)}  ${h.memory.text.slice(0, 100)}`,
        );
      }
    });

}
