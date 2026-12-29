import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import {
  feedbackEvents,
  maintenanceCleanupLog,
  memories,
} from "../db/schema.js";
import { getMemory, queryMemories } from "../models/memory.js";
import { memoryDedupeKey } from "../models/dedupe.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { checkContradiction } from "../contradictions/detector.js";
import { isUmpSourceCaptureContext } from "../capture/provenance.js";
import { planPromotions, type PromoteRepeatPlan } from "./promote.js";
import {
  DEFAULT_ACTOR,
  type GlobalizeCrossRepoPlan,
  type SuppressCommandPlan,
} from "./cleanup-types.js";
import { clearFragmentReasons } from "./cleanup-quality.js";
import { normalizeText, wouldDiscardUsersCopy } from "./cleanup-dedupe.js";

const SUPPRESS_INJECTION_FLOOR = 50;
const GLOBALIZE_REPO_FLOOR = 3;

// --- promoteRepeatCorrections --------------------------------------------

// Logic lives in promote.ts (repetition path unchanged + evidence_score path).
// The fragment filter is injected so rows rejectFragmentCandidates would
// reject never promote first (no flip-flop), and promote.ts never imports
// this file. Manual `recall confirm` remains the other promotion path.
export function planPromoteRepeats(db: RecallDb, opts: { now?: Date } = {}): PromoteRepeatPlan[] {
  return planPromotions(db, { fragmentReasons: clearFragmentReasons, now: opts.now });
}

// --- suppressUnproductiveCommands ----------------------------------------

/**
 * Active command-type memories that have been auto-injected at least
 * SUPPRESS_INJECTION_FLOOR times with zero `followed` outcomes are demoted from
 * the SessionStart auto-inject pool. They remain queryable via MCP. The agent
 * will rediscover the same shell hint from package.json / Makefile, so we
 * stop spending tokens to repeat it every session.
 */
export function planSuppressCommands(db: RecallDb): SuppressCommandPlan[] {
  const candidates = db.select({
    id: memories.id,
    text: memories.text,
    injection_count: memories.injection_count,
  })
    .from(memories)
    .where(and(
      eq(memories.status, "active"),
      eq(memories.type, "command"),
      eq(memories.auto_inject, true),
      gte(memories.injection_count, SUPPRESS_INJECTION_FLOOR),
    ))
    .all();

  const out: SuppressCommandPlan[] = [];
  for (const row of candidates) {
    const followedRow = db.select({ n: sql<number>`count(*)` })
      .from(feedbackEvents)
      .where(and(
        eq(feedbackEvents.memory_id, row.id),
        eq(feedbackEvents.outcome, "followed"),
      ))
      .get();
    const followed = followedRow?.n ?? 0;
    if (followed > 0) continue;
    out.push({
      kind: "suppress_unproductive_command",
      memory_id: row.id,
      text: row.text,
      injection_count: row.injection_count,
      followed_count: followed,
    });
  }
  return out;
}

export function applySuppressCommand(db: RecallDb, runId: string, plan: SuppressCommandPlan) {
  const before = getMemory(db, plan.memory_id);
  if (!before || !before.auto_inject) return;

  const now = new Date().toISOString();
  db.update(memories)
    .set({ auto_inject: false, updated_at: now })
    .where(eq(memories.id, plan.memory_id))
    .run();

  const after = getMemory(db, plan.memory_id);
  recordAuditWithSnapshot(
    db,
    plan.memory_id,
    "demoted",
    DEFAULT_ACTOR,
    `cleanup_suppress_command:inj=${plan.injection_count},followed=0:run:${runId}`,
    before,
    after ?? null,
  );

  db.insert(maintenanceCleanupLog).values({
    id: randomUUID(),
    run_id: runId,
    action: "suppress_unproductive_command",
    memory_id: plan.memory_id,
    related_memory_id: null,
    before_snapshot: before as unknown as any,
    after_snapshot: after as unknown as any,
    details: {
      injection_count: plan.injection_count,
      followed_count: plan.followed_count,
    } as any,
    reverted: false,
    reverted_at: null,
    created_at: now,
  }).run();
}

// --- globalizeCrossRepo --------------------------------------------------

/**
 * When the same normalized text exists as an active rule/command across
 * GLOBALIZE_REPO_FLOOR or more distinct repos, promote one row to
 * scope='global' (repo=null) and reject the rest. Reduces duplicate
 * injections of pan-repo guidance like "Use uv for Python".
 */
export function planGlobalizeCrossRepo(db: RecallDb): GlobalizeCrossRepoPlan[] {
  const rows = db.select({
    id: memories.id,
    type: memories.type,
    text: memories.text,
    scope: memories.scope,
    repo: memories.repo,
    injection_count: memories.injection_count,
    confidence: memories.confidence,
    created_at: memories.created_at,
    capture_context: memories.capture_context,
  })
    .from(memories)
    .where(and(eq(memories.status, "active"), inArray(memories.type, ["command", "rule"])))
    .all()
    // A UMP source record stays out of the cluster. Globalizing would rewrite
    // the winner's scope and repo and reject the losers, which UMP reports as
    // tombstoned. Ordinary rows still globalize among themselves.
    .filter((row) => !isUmpSourceCaptureContext(row.capture_context));

  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (row.scope === "global") continue;
    if (!row.repo) continue;
    const norm = normalizeText(row.text);
    if (!norm) continue;
    const key = `${row.type}::${norm}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  // Pre-load all active rule/command memories once for the cross-repo
  // contradiction check below.
  const allActive = queryMemories(db, { status: "active" })
    .filter((m) => m.type === "rule" || m.type === "command");

  const plans: GlobalizeCrossRepoPlan[] = [];
  for (const list of groups.values()) {
    const repos = new Set(list.map((r) => r.repo!));
    if (repos.size < GLOBALIZE_REPO_FLOOR) continue;

    const sorted = [...list].sort((a, b) => {
      if (a.injection_count !== b.injection_count) return b.injection_count - a.injection_count;
      if (a.confidence !== b.confidence) return b.confidence - a.confidence;
      return a.created_at.localeCompare(b.created_at);
    });
    const winner = sorted[0];

    // Don't globalize when another repo holds an active memory that would
    // contradict this winner. A cluster of "Use pnpm" rows shouldn't promote
    // to global if a sibling repo has "Use bun" — it just creates conflict
    // every session in that repo.
    const winnerMemory = getMemory(db, winner.id);
    if (!winnerMemory) continue;
    const clusterIds = new Set(list.map((r) => r.id));
    const conflict = allActive.find((other) => {
      if (clusterIds.has(other.id)) return false;
      if (!other.repo || repos.has(other.repo)) return false;
      // Pretend the candidate is already global so scopesOverlap will say yes.
      const winnerAsGlobal: typeof winnerMemory = { ...winnerMemory, scope: "global" };
      return checkContradiction(winnerAsGlobal, other) != null;
    });
    if (conflict) continue;

    const losers = sorted.slice(1);
    if (wouldDiscardUsersCopy(db, winner.id, losers.map((l) => l.id))) continue;
    const total = list.reduce((acc, r) => acc + r.injection_count, 0);

    plans.push({
      kind: "globalize_cross_repo",
      winner_id: winner.id,
      winner_text: winner.text,
      loser_ids: losers.map((l) => l.id),
      repos: [...repos],
      total_injection_count: total,
    });
  }
  return plans;
}

export function applyGlobalizeCrossRepo(db: RecallDb, runId: string, plan: GlobalizeCrossRepoPlan) {
  const winner = getMemory(db, plan.winner_id);
  if (!winner) return;

  const now = new Date().toISOString();

  // Promote winner to scope='global', repo=null. Re-point feedback rows from
  // losers since they all represent the same advice.
  const globalDedupeKey = memoryDedupeKey({ ...winner, scope: "global", repo: null });
  const globalDedupeCollision = db.select({ id: memories.id })
    .from(memories)
    .where(eq(memories.dedupe_key, globalDedupeKey))
    .get();
  db.update(memories)
    .set({
      scope: "global" as any,
      repo: null,
      dedupe_key: globalDedupeCollision && globalDedupeCollision.id !== winner.id
        ? null
        : globalDedupeKey,
      updated_at: now,
    })
    .where(eq(memories.id, winner.id))
    .run();

  const after = getMemory(db, winner.id);
  recordAuditWithSnapshot(
    db,
    winner.id,
    "edited",
    DEFAULT_ACTOR,
    `cleanup_globalize:winner:run:${runId}`,
    winner,
    after ?? null,
  );

  db.insert(maintenanceCleanupLog).values({
    id: randomUUID(),
    run_id: runId,
    action: "globalize_cross_repo",
    memory_id: winner.id,
    related_memory_id: null,
    before_snapshot: winner as unknown as any,
    after_snapshot: after as unknown as any,
    details: { role: "winner", repos: plan.repos } as any,
    reverted: false,
    reverted_at: null,
    created_at: now,
  }).run();

  for (const loserId of plan.loser_ids) {
    const loser = getMemory(db, loserId);
    if (!loser || loser.status === "rejected") continue;

    db.update(memories)
      .set({ status: "rejected", supersedes: winner.id, dedupe_key: null, updated_at: now })
      .where(eq(memories.id, loserId))
      .run();

    const afterLoser = getMemory(db, loserId);
    recordAuditWithSnapshot(
      db,
      loserId,
      "rejected",
      DEFAULT_ACTOR,
      `cleanup_globalize:loser:winner=${winner.id}:run:${runId}`,
      loser,
      afterLoser ?? null,
    );

    db.insert(maintenanceCleanupLog).values({
      id: randomUUID(),
      run_id: runId,
      action: "globalize_cross_repo",
      memory_id: loserId,
      related_memory_id: winner.id,
      before_snapshot: loser as unknown as any,
      after_snapshot: afterLoser as unknown as any,
      details: { role: "loser", repo: loser.repo } as any,
      reverted: false,
      reverted_at: null,
      created_at: now,
    }).run();
  }
}
