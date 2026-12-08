import { type RouteContext, send, parseBody, rejectMissingFields } from "./context.js";
import { computeMetrics, startEvalSession, endEvalSession, incrementEvalCounter } from "../../eval/harness.js";
import { getRepoQualityProfile } from "../../repo/quality.js";
import { listActivityEvents, listActivitySessions } from "../../models/activity.js";

export async function handleInsightsRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, path, method, db } = ctx;

  // --- Phase 2 endpoints ---

  // Eval metrics
  if (path === "/eval/metrics" && method === "GET") {
    const repo = url.searchParams.get("repo") ?? undefined;
    const since = url.searchParams.get("since") ?? undefined;
    const metrics = computeMetrics(db, { repo, since });
    return send(res, 200, metrics);
  }

  // Eval session start
  if (path === "/eval/start" && method === "POST") {
    const body = await parseBody(req);
    if (rejectMissingFields(res, body, ["repo"])) return true;
    const id = startEvalSession(db, body.repo);
    return send(res, 200, { session_id: id });
  }

  // Eval session end
  if (path === "/eval/end" && method === "POST") {
    const body = await parseBody(req);
    endEvalSession(db, body.session_id);
    return send(res, 200, { success: true });
  }

  // Eval counter increment
  if (path === "/eval/increment" && method === "POST") {
    const body = await parseBody(req);
    if (rejectMissingFields(res, body, ["session_id", "field"])) return true;
    incrementEvalCounter(db, body.session_id, body.field, body.amount ?? 1);
    return send(res, 200, { success: true });
  }

  // Quality profile
  if (path === "/quality" && method === "GET") {
    const repo = url.searchParams.get("repo") ?? undefined;
    return send(res, 200, getRepoQualityProfile(db, repo));
  }

  if (path === "/activity" && method === "GET") {
    const repo = url.searchParams.get("repo") ?? undefined;
    const session_id = url.searchParams.get("session_id") ?? undefined;
    const source = url.searchParams.get("source") as any;
    const event_type = url.searchParams.get("event_type") as any;
    const since = url.searchParams.get("since") ?? undefined;
    const limit = parseInt(url.searchParams.get("limit") ?? "20", 10);
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
    const events = listActivityEvents(db, {
      repo, session_id, source, event_type, since, limit, offset,
    });
    return send(res, 200, { events, offset, limit, has_more: events.length === limit });
  }

  if (path === "/sessions" && method === "GET") {
    const repo = url.searchParams.get("repo") ?? undefined;
    const source = url.searchParams.get("source") as any;
    const event_type = url.searchParams.get("event_type") as any;
    const since = url.searchParams.get("since") ?? undefined;
    const limit = parseInt(url.searchParams.get("limit") ?? "20", 10);
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
    // Sessions aggregate over events; pull a window large enough that
    // requesting page N returns ~limit distinct sessions, then slice.
    const grouped = listActivitySessions(db, {
      repo, source, event_type, since,
      limit: Math.max(limit + offset, 200),
    });
    const page = grouped.slice(offset, offset + limit);
    return send(res, 200, {
      sessions: page,
      offset,
      limit,
      has_more: grouped.length > offset + limit,
    });
  }

  return false;
}
