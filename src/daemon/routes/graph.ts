import { type RouteContext, send, parseBody } from "./context.js";
import { graphQuery } from "../../graph/retrieval.js";
import {
  getEntity,
  listAllRelations,
  listEntities,
  listEntitiesForMemory,
  listMemoryIdsForEntity,
  neighborsOf,
  countEntities,
  countRelations,
  type RelationType,
} from "../../graph/store.js";
import { loadEmbeddingConfigFromEnv } from "../../embeddings/embeddings.js";
import type { EntityKind } from "../../graph/normalize.js";

export async function handleGraphRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, path, method, db } = ctx;

  // --- Knowledge graph endpoints (mirror MCP tools) ---

  if (path === "/graph/stats" && method === "GET") {
    return send(res, 200, {
      entities: countEntities(db),
      relations: countRelations(db),
    });
  }

  if (path === "/graph/relations" && method === "GET") {
    const repo = url.searchParams.get("repo") ?? undefined;
    const limit = parseInt(url.searchParams.get("limit") ?? "2000", 10);
    const rows = listAllRelations(db, { repo, limit });
    return send(res, 200, { count: rows.length, relations: rows });
  }

  if (path === "/graph/entities" && method === "GET") {
    const repo = url.searchParams.get("repo") ?? undefined;
    const kind = url.searchParams.get("kind") as EntityKind | null;
    const search = url.searchParams.get("search") ?? undefined;
    const limit = parseInt(url.searchParams.get("limit") ?? "100", 10);
    const rows = listEntities(db, {
      repo,
      kind: kind ?? undefined,
      search,
      limit,
    });
    return send(res, 200, {
      count: rows.length,
      entities: rows,
    });
  }

  if (path === "/graph/query" && method === "POST") {
    const body = await parseBody(req);
    if (!body.query || typeof body.query !== "string") {
      return send(res, 400, { error: "query (string) required" });
    }
    const embeddingConfig = loadEmbeddingConfigFromEnv();
    const result = await graphQuery(db, body.query, embeddingConfig, {
      repo: body.repo,
      hops: typeof body.hops === "number" ? body.hops : undefined,
      limit: typeof body.limit === "number" ? body.limit : undefined,
      relationTypes: Array.isArray(body.relation_types)
        ? (body.relation_types as RelationType[])
        : undefined,
    });
    return send(res, 200, {
      seed_count: result.seed_count,
      expanded_entities: result.expanded_entities,
      hits: result.hits.map((h) => ({
        memory_id: h.memory.id,
        text: h.memory.text,
        repo: h.memory.repo,
        scope: h.memory.scope,
        status: h.memory.status,
        via: h.via,
        score: h.score,
        hops: h.hops,
        shared_entities: h.shared_entities,
      })),
      entities: result.entities,
    });
  }

  if (path.startsWith("/graph/entity/") && method === "GET") {
    const id = path.slice("/graph/entity/".length);
    const ent = getEntity(db, id);
    if (!ent) return send(res, 404, { error: "entity not found" });
    return send(res, 200, {
      entity: ent,
      memories: listMemoryIdsForEntity(db, id),
    });
  }

  if (path === "/graph/neighbors" && method === "POST") {
    const body = await parseBody(req);
    if (!body.entity_id || typeof body.entity_id !== "string") {
      return send(res, 400, { error: "entity_id (string) required" });
    }
    const root = getEntity(db, body.entity_id);
    if (!root) return send(res, 404, { error: "entity not found" });
    const walk = neighborsOf(db, body.entity_id, {
      hops: typeof body.hops === "number" ? body.hops : undefined,
      relationTypes: Array.isArray(body.relation_types)
        ? (body.relation_types as RelationType[])
        : undefined,
    });
    const includeMemories = body.include_memories !== false;
    const memoriesByEntity = includeMemories
      ? Object.fromEntries(walk.entities.map((e) => [e.id, listMemoryIdsForEntity(db, e.id)]))
      : {};
    return send(res, 200, {
      root,
      entities: walk.entities,
      relations: walk.relations,
      memories_by_entity: memoriesByEntity,
    });
  }

  if (path.startsWith("/graph/memory/") && method === "GET") {
    const memId = path.slice("/graph/memory/".length);
    const ents = listEntitiesForMemory(db, memId);
    return send(res, 200, { memory_id: memId, entities: ents });
  }

  return false;
}
