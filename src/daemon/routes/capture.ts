import { type RouteContext, send, parseBody, resolveRepo, safeIngestMemory, rejectMissingFields } from "./context.js";
import { compileContext, compileContextHybrid } from "../../compiler/context.js";
import { processCorrection, processReviewFeedback } from "../../capture/correction.js";
import { ensureRepoBootstrapped } from "../../repo/discovery.js";
import {
  endSessionLifecycle,
  recordSessionLifecycleEvent,
  startSessionLifecycle,
} from "../../session/lifecycle.js";
import { createActivityEvent } from "../../models/activity.js";
import { emit as emitEvent } from "../events.js";

export async function handleCaptureRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, db } = ctx;

  // Compile context (hook injection endpoint)
  if (path === "/compile" && method === "POST") {
    const body = await parseBody(req);
    const repo = resolveRepo(body);
    if (!repo) return send(res, 400, { error: "repo or repo_path required" });

    const bootstrap = ensureRepoBootstrapped(db, {
      repo,
      repoPathHint: body.repo_path,
    });
    if (bootstrap.status === "bootstrapped" || bootstrap.status === "scanned_empty") {
      createActivityEvent(db, {
        session_id: body.session_id ?? null,
        repo,
        source: "daemon",
        event_type: "scan",
        memory_ids: bootstrap.created_ids,
        request: {
          repo_path: bootstrap.repo_path,
          trigger: "compile_auto_bootstrap",
        },
        result: {
          created: bootstrap.created_ids.length,
          status: bootstrap.status,
        },
      });
    }

    const result = body.query_text || body.config?.include_candidates
      ? await compileContextHybrid(db, {
          repo,
          path: body.path,
          session_id: body.session_id,
          query_text: body.query_text,
          config: body.config,
        })
      : compileContext(db, {
          repo,
          path: body.path,
          session_id: body.session_id,
          config: body.config,
        });
    createActivityEvent(db, {
      session_id: body.session_id ?? null,
      repo,
      path: body.path ?? null,
      source: "daemon",
      event_type: "compile",
      memory_ids: result.memories_included,
      request: {
        config: body.config ?? {},
        query_text: body.query_text ?? null,
        bootstrap_status: bootstrap.status,
      },
      result: {
        included: result.memories_included,
        dropped: result.memories_dropped,
        history_included: result.history_included,
        token_estimate: result.token_estimate,
        ...(result.cloud_enrichment ? { cloud_enrichment: result.cloud_enrichment } : {}),
        repo_path: bootstrap.repo_path,
      },
    });
    return send(res, 200, {
      ...result,
      repo,
      repo_path: bootstrap.repo_path ?? body.repo_path ?? null,
      bootstrap_status: bootstrap.status,
    });
  }

  // Session start
  if (path === "/session/start" && method === "POST") {
    const body = await parseBody(req);
    if (!body.session_id) {
      return send(res, 400, { error: "session_id required" });
    }
    const result = startSessionLifecycle(db, {
      session_id: body.session_id,
      client: body.client ?? null,
      repo: body.repo ?? null,
      repo_path: body.repo_path ?? null,
      path: body.path ?? null,
      meta: body.meta ?? {},
    });
    emitEvent("session.started", {
      session_id: body.session_id,
      client: body.client ?? null,
      repo: body.repo ?? null,
    });
    return send(res, 200, result);
  }

  // Session event
  if (path === "/session/event" && method === "POST") {
    const body = await parseBody(req);
    if (!body.session_id || !body.name) {
      return send(res, 400, { error: "session_id and name required" });
    }
    const result = recordSessionLifecycleEvent(db, {
      session_id: body.session_id,
      client: body.client ?? null,
      repo: body.repo ?? null,
      repo_path: body.repo_path ?? null,
      path: body.path ?? null,
      meta: body.meta ?? {},
      name: body.name,
      payload: body.payload ?? {},
    });
    return send(res, 200, result);
  }

  // Session end
  if (path === "/session/end" && method === "POST") {
    const body = await parseBody(req);
    if (!body.session_id) {
      return send(res, 400, { error: "session_id required" });
    }
    const result = endSessionLifecycle(db, {
      session_id: body.session_id,
      client: body.client ?? null,
      repo: body.repo ?? null,
      repo_path: body.repo_path ?? null,
      path: body.path ?? null,
      meta: body.meta ?? {},
      payload: body.payload ?? {},
    });
    emitEvent("session.ended", {
      session_id: body.session_id,
      repo: body.repo ?? null,
    });
    return send(res, 200, result);
  }

  // Report correction
  if (path === "/correct" && method === "POST") {
    const body = await parseBody(req);
    if (rejectMissingFields(res, body, ["text"])) return true;
    const repo = resolveRepo(body);
    const { ids, pendingTaskId, reason_code, unsaved_reason_codes } = await processCorrection(db, body.text, {
      sessionId: body.session_id ?? "hook",
      repo,
      path: body.path,
      force_semantic_capture: true,
      // Any program of this computer may call this, and it does not say who wrote the text.
      reported_by_agent: true,
    });
    createActivityEvent(db, {
      session_id: body.session_id ?? "hook",
      repo: repo ?? null,
      path: body.path ?? null,
      source: "daemon",
      event_type: "correction",
      memory_ids: ids,
      request: { text: body.text },
      result: { created: ids, pending_task_id: pendingTaskId ?? null, reason_code, unsaved_reason_codes },
    });
    for (const id of ids) {
      safeIngestMemory(db, id);
      emitEvent("memory.created", {
        memory_id: id,
        repo: repo ?? null,
        source: "correction",
      });
    }
    return send(res, 200, { created: ids, pending_task_id: pendingTaskId ?? null });
  }

  // Report review feedback
  if (path === "/review" && method === "POST") {
    const body = await parseBody(req);
    if (rejectMissingFields(res, body, ["feedback"])) return true;
    const repo = resolveRepo(body);
    const ids = await processReviewFeedback(db, body.feedback, {
      sessionId: body.session_id ?? "hook-review",
      repo,
      path: body.path,
      reviewer: body.reviewer,
    });
    createActivityEvent(db, {
      session_id: body.session_id ?? "hook-review",
      repo: repo ?? null,
      path: body.path ?? null,
      source: "daemon",
      event_type: "review",
      memory_ids: ids,
      request: { feedback: body.feedback, reviewer: body.reviewer ?? null },
      result: { created: ids },
    });
    for (const id of ids) {
      safeIngestMemory(db, id);
      emitEvent("memory.created", {
        memory_id: id,
        repo: repo ?? null,
        source: "review",
      });
    }
    return send(res, 200, { created: ids });
  }

  return false;
}
