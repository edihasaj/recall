import { type RouteContext, send, parseBody, safeIngestMemory, rejectMissingFields } from "./context.js";
import {
  confirmMemory,
  rejectMemory,
  queryMemories,
  getMemory,
} from "../../models/memory.js";
import { recordAudit } from "../../audit/trail.js";
import { signalOutcomeFallback } from "../../mcp/fallback.js";
import { scanAndStore } from "../../scanner/repo.js";
import { writeRepoContextArtifact } from "../../artifacts/context.js";
import { createActivityEvent } from "../../models/activity.js";
import { emit as emitEvent } from "../events.js";
import { recordSignal, getSignalStats } from "../../feedback/implicit.js";
import { resolveSessionListMode, toldLines } from "../../compiler/session-list.js";
import { canonicalizeRepoSlug } from "../../repo/aliases.js";

export async function handleMemoriesRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, path, method, db } = ctx;

  // Confirm memory
  if (path === "/confirm" && method === "POST") {
    const body = await parseBody(req);
    const ok = confirmMemory(db, body.memory_id);
    if (ok) {
      const mem = getMemory(db, body.memory_id);
      emitEvent("memory.confirmed", {
        memory_id: body.memory_id,
        repo: mem?.repo ?? null,
      });
    }
    return send(res, ok ? 200 : 404, { success: ok });
  }

  // Reject memory
  if (path === "/reject" && method === "POST") {
    const body = await parseBody(req);
    const before = getMemory(db, body.memory_id);
    const ok = rejectMemory(db, body.memory_id, "daemon");
    if (ok) {
      const after = getMemory(db, body.memory_id);
      recordAudit(
        db,
        body.memory_id,
        "rejected",
        "daemon:http",
        "manual reject",
        before ? JSON.stringify(before) : null,
        after ? JSON.stringify(after) : null,
      );
      emitEvent("memory.rejected", {
        memory_id: body.memory_id,
        repo: before?.repo ?? null,
        actor: "daemon:http",
      });
    }
    return send(res, ok ? 200 : 404, { success: ok });
  }

  // Record feedback
  if (path === "/feedback" && method === "POST") {
    const body = await parseBody(req);
    if (rejectMissingFields(res, body, ["memory_id", "session_id", "outcome"])) return true;
    const { feedback_id: id } = signalOutcomeFallback(db, {
      memory_id: body.memory_id,
      session_id: body.session_id,
      injected: Boolean(body.injected),
      outcome: body.outcome,
    }, "daemon");
    emitEvent("feedback.recorded", {
      memory_id: body.memory_id,
      session_id: body.session_id,
      outcome: String(body.outcome ?? ""),
      injected: Boolean(body.injected),
    });
    return send(res, 200, { feedback_id: id });
  }

  // List memories
  if (path === "/memories" && method === "GET") {
    const repo = url.searchParams.get("repo") ?? undefined;
    const status = url.searchParams.get("status") as any;
    const limit = parseInt(url.searchParams.get("limit") ?? "50", 10);
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
    const items = queryMemories(db, { repo, status, limit, offset });
    return send(res, 200, {
      memories: items,
      offset,
      limit,
      has_more: items.length === limit,
    });
  }

  // What the user told agents about a project, for a program that shows it itself
  if (path === "/told" && method === "GET") {
    const repo = canonicalizeRepoSlug(db, url.searchParams.get("repo"));
    if (!repo) return send(res, 400, { error: "repo required" });
    const mode = resolveSessionListMode();
    return send(res, 200, { repo, mode, lines: toldLines(db, { repo, mode }) });
  }

  // Get single memory
  if (path.startsWith("/memory/") && method === "GET") {
    const id = path.slice("/memory/".length);
    const mem = getMemory(db, id);
    if (!mem) return send(res, 404, { error: "not found" });
    return send(res, 200, mem);
  }

  // Scan repo
  if (path === "/scan" && method === "POST") {
    const body = await parseBody(req);
    const ids = scanAndStore(db, body.repo_path);
    const mem = ids[0] ? getMemory(db, ids[0]) : undefined;
    const artifact = writeRepoContextArtifact(db, {
      repo: mem?.repo ?? null,
      repo_path: body.repo_path,
    });
    createActivityEvent(db, {
      session_id: body.session_id ?? null,
      repo: mem?.repo ?? null,
      source: "daemon",
      event_type: "scan",
      memory_ids: ids,
      request: { repo_path: body.repo_path },
      result: {
        created: ids.length,
        artifact_path: artifact.output_path,
        artifact_written: artifact.written,
      },
    });
    emitEvent("scan.completed", {
      repo: mem?.repo ?? null,
      created: ids.length,
      repo_path: body.repo_path,
    });
    for (const id of ids) {
      safeIngestMemory(db, id);
      const m = getMemory(db, id);
      emitEvent("memory.created", {
        memory_id: id,
        repo: m?.repo ?? null,
        source: "scan",
        type: m?.type,
      });
    }
    return send(res, 200, {
      created: ids,
      count: ids.length,
      artifact_path: artifact.output_path,
      artifact_written: artifact.written,
    });
  }

  // Record implicit signal
  if (path === "/signal" && method === "POST") {
    const body = await parseBody(req);
    if (rejectMissingFields(res, body, ["memory_id", "signal_type"])) return true;
    const id = recordSignal(
      db,
      body.memory_id,
      body.session_id ?? "daemon",
      body.signal_type,
      body.context,
    );
    const mem = getMemory(db, body.memory_id);
    createActivityEvent(db, {
      session_id: body.session_id ?? "daemon",
      repo: mem?.repo ?? null,
      path: mem?.path_scope ?? null,
      source: "daemon",
      event_type: "signal",
      memory_ids: [body.memory_id],
      request: { signal_type: body.signal_type, context: body.context ?? null },
      result: { signal_id: id },
    });
    return send(res, 200, { signal_id: id });
  }

  // Signal stats
  if (path.startsWith("/signal/stats/") && method === "GET") {
    const memId = path.slice("/signal/stats/".length);
    const stats = getSignalStats(db, memId);
    return send(res, 200, stats);
  }

  return false;
}
