import { type RouteContext, send, parseBody } from "./context.js";
import {
  createPolicy,
  listPolicies,
  evaluatePolicy,
  requestApproval,
  resolveApproval,
  listPendingApprovals,
} from "../../policy/engine.js";
import { computeHealthScore } from "../../health/scoring.js";
import {
  detectContradictions,
  resolveContradiction,
  autoResolveContradictions,
  listContradictions,
} from "../../contradictions/detector.js";
import { pruneMemories } from "../../pruning/pruner.js";
import { getAuditTrail, getRecentAudit, rollbackMemory } from "../../audit/trail.js";
import { emit as emitEvent } from "../events.js";
import { getMemory } from "../../models/memory.js";

export async function handleGovernanceRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, url, path, method, db } = ctx;

  // --- Phase 3 endpoints ---

  // Policy: list
  if (path === "/policy/list" && method === "GET") {
    const orgId = url.searchParams.get("org_id") ?? "";
    return send(res, 200, { policies: listPolicies(db, orgId) });
  }

  // Policy: create
  if (path === "/policy" && method === "POST") {
    const body = await parseBody(req);
    const id = createPolicy(db, body.org_id, body.rule_type, body.config);
    return send(res, 200, { policy_id: id });
  }

  // Policy: evaluate
  if (path === "/policy/check" && method === "POST") {
    const body = await parseBody(req);
    const mem = getMemory(db, body.memory_id);
    if (!mem) return send(res, 404, { error: "memory not found" });
    const violations = evaluatePolicy(db, body.org_id, mem);
    return send(res, 200, { violations });
  }

  // Approval: request
  if (path === "/approval/request" && method === "POST") {
    const body = await parseBody(req);
    const id = requestApproval(db, body.memory_id, body.org_id, body.requested_by ?? "daemon");
    return send(res, 200, { approval_id: id });
  }

  // Approval: list pending
  if (path === "/approval/pending" && method === "GET") {
    const orgId = url.searchParams.get("org_id") ?? "";
    return send(res, 200, { approvals: listPendingApprovals(db, orgId) });
  }

  // Approval: resolve
  if (path === "/approval/resolve" && method === "POST") {
    const body = await parseBody(req);
    const ok = resolveApproval(db, body.approval_id, body.status, body.reviewed_by ?? "daemon", body.reason);
    return send(res, ok ? 200 : 404, { success: ok });
  }

  // Health: single memory
  if (path.startsWith("/health/") && method === "GET") {
    const memId = path.slice("/health/".length);
    const score = computeHealthScore(db, memId);
    if (!score) return send(res, 404, { error: "not found" });
    return send(res, 200, score);
  }

  // Contradictions: detect
  if (path === "/contradictions/detect" && method === "POST") {
    const body = await parseBody(req);
    const found = detectContradictions(db, body.repo);
    for (const c of found) {
      emitEvent("contradiction.detected", {
        contradiction_id: c.id,
        memory_a: c.memory_a_id,
        memory_b: c.memory_b_id,
        severity: c.severity,
      });
    }
    return send(res, 200, { contradictions: found });
  }

  // Contradictions: list
  if (path === "/contradictions" && method === "GET") {
    const resolved = url.searchParams.get("resolved");
    const limit = parseInt(url.searchParams.get("limit") ?? "50", 10);
    const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
    const items = listContradictions(db, {
      resolved: resolved === "true" ? true : resolved === "false" ? false : undefined,
      limit,
      offset,
    });
    return send(res, 200, {
      contradictions: items,
      offset,
      limit,
      has_more: items.length === limit,
    });
  }

  // Contradictions: resolve
  if (path === "/contradictions/resolve" && method === "POST") {
    const body = await parseBody(req);
    const ok = resolveContradiction(db, body.contradiction_id, body.keep_memory_id, body.actor ?? "daemon", body.resolution);
    if (ok) {
      emitEvent("contradiction.resolved", {
        contradiction_id: body.contradiction_id,
        keep_memory_id: body.keep_memory_id,
      });
    }
    return send(res, ok ? 200 : 404, { success: ok });
  }

  // Contradictions: auto-resolve
  if (path === "/contradictions/auto-resolve" && method === "POST") {
    const body = await parseBody(req);
    const count = autoResolveContradictions(db, body.repo);
    return send(res, 200, { resolved: count });
  }

  // Prune
  if (path === "/prune" && method === "POST") {
    const body = await parseBody(req);
    const result = pruneMemories(db, body.config);
    return send(res, 200, result);
  }

  // Audit: trail for memory
  if (path.startsWith("/audit/memory/") && method === "GET") {
    const memId = path.slice("/audit/memory/".length);
    const entries = getAuditTrail(db, memId);
    return send(res, 200, { entries });
  }

  // Audit: recent
  if (path === "/audit/recent" && method === "GET") {
    const limit = parseInt(url.searchParams.get("limit") ?? "50");
    const entries = getRecentAudit(db, limit);
    return send(res, 200, { entries });
  }

  // Audit: rollback
  if (path === "/audit/rollback" && method === "POST") {
    const body = await parseBody(req);
    // Any program of this computer may call this, as with /correct.
    const ok = rollbackMemory(db, body.memory_id, body.audit_entry_id, body.actor ?? "daemon", true);
    return send(res, ok ? 200 : 404, { success: ok });
  }

  return false;
}
