import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { RecallDb } from "../db/client.js";
import { memoryMaintenanceTasks } from "../db/schema.js";
import { ApplyError, applyTaskResult } from "./appliers.js";
import { over } from "./task-backlog.js";
import type { MaintenanceTask, MaintenanceTaskKind } from "../types.js";
import {
  DEFAULT_LEASE_SECONDS,
  getTask,
  listTasks,
} from "./task-queue.js";

// --- Peek / Claim / Submit / Release ---

const MemoryScope = z.enum(["session", "path", "repo", "team", "global"]);

const RefineCandidateResult = z.object({
  refined_text: z.string().min(1).max(4000),
  scope: MemoryScope,
  path_scope: z.string().max(512).nullable().optional(),
  rationale: z.string().max(2000).optional(),
  // Optional verdict — when present, the LLM may also reject a re-captured
  // fragment instead of refining it. Backwards-compatible: omitted means
  // "rewrite" (legacy refine behavior).
  verdict: z.enum(["rewrite", "reject"]).optional(),
});

const VerifyCaptureResult = z.object({
  verdict: z.enum(["save", "rewrite", "reject"]),
  cleaned_text: z.string().min(1).max(4000).optional(),
  scope: MemoryScope.optional(),
  path_scope: z.string().max(512).nullable().optional(),
  is_destructive_risky: z.boolean().optional(),
  reason: z.string().max(2000).optional(),
});

const SummarizeHistoryResult = z.object({
  summary_text: z.string().min(1).max(4000),
  tags: z.array(z.string().max(64)).max(20).optional(),
});

const MergeDuplicatesResult = z.object({
  winner_id: z.string().uuid(),
  /** Those that say the same as the winner. The others are kept. */
  same_ids: z.array(z.string().uuid()),
  winner_text: z.string().min(1).max(4000).nullable().optional(),
  winner_scope: MemoryScope.nullable().optional(),
  winner_path_scope: z.string().max(512).nullable().optional(),
  rationale: z.string().max(2000).nullable().optional(),
});

const SummarizeSessionResult = z.object({
  summary_text: z.string().min(1).max(4000),
});

const SynthesizeRepoResult = z.object({
  summary_text: z.string().min(1).max(8000),
});

// LLM-primary capture: extract zero or more durable rules from a raw user
// prompt. Empty list = "no rule worth saving here." This is the schema the
// LLM commits to when it judges the prompt instead of the regex extractor.
//
// A small model misspells a word beside the text now and then: "dustainable" for
// "durable". Asked again it says the same, and after three times all that it had
// found was lost. So each field is read as well as it can be. In doubt a line is
// less certain, more risky or not saved at all, and the others stay.
const upTo = (most: number) => z.string().transform((text) => text.slice(0, most)).nullable().optional().catch(null);
const durabilityOf = (value: unknown): unknown =>
  (value === undefined || value === "ephemeral" ? value : /^\W*du[a-z]*ab/i.test(String(value)) ? "durable" : "ambiguous");
/** "this_session", "seession", "current_task": all that is over soon is not saved. What else it makes up, such as "unknown", holds here. */
const SOON_OVER =
  /(?<![a-z])(?:se+s+(?:i\w*)?|tasks?|turns?|chats?|conver\w*|messages?|prompts?|threads?|requests?|temp(?:orary)?|ephemeral|transient|short|one.?off|now|once|today)(?![a-z])/i;
const scopeOf = (value: unknown): unknown => (SOON_OVER.test(String(value)) ? "session" : /^\W*glo/i.test(String(value)) ? "global" : value);
const ExtractedRule = z.object({
  text: z.string().min(1).max(2000),
  type: z.enum(["rule", "decision", "review_pattern", "command", "gotcha"]).catch("rule"),
  scope: z.preprocess(scopeOf, MemoryScope.catch("repo")),
  // Two places at once are none, and the line holds in the project. Its text names them.
  path_scope: z.preprocess((value) => (Array.isArray(value) ? value.length === 1 && value[0] : value) || null, z.string().max(512).nullable()).optional(),
  confidence: z.number().min(0).max(1).catch(0.5),
  // Optional for compatibility with already-queued tasks and older model
  // responses. New extraction prompts require this semantic judgment.
  durability: z.preprocess(durabilityOf, z.enum(["durable", "ephemeral", "ambiguous"]).optional()),
  durability_evidence: upTo(500),
  is_destructive_risky: z.boolean().optional().catch(true),
  rationale: upTo(500),
  // What the rule should change later; stored as memories.note. Optional for
  // already-queued tasks and older model responses.
  affects: upTo(600),
  // The project of the older line that it changes, when there is one.
  repo: z.string().nullable().optional().catch(null),
  // Why nobody knows whether it holds in a project, when he said it outside of any. Null: it holds in each of them.
  scope_unresolved: z.string().nullable().optional().catch(undefined),
});

const NoteMemoryResult = z.object({
  // null when the memory affects nothing a later request would name.
  affects: z.string().max(600).nullable(),
});

/** Null and an empty text say that there is no rule. */
const isNone = (rule: unknown): boolean => !rule || (typeof rule === "object" && "text" in rule && String(rule.text ?? "").trim() === "");
/** Without a text, or with a place that nobody can read, one is no rule. When none of them is, the message is read again later. */
const readable = (rules: unknown): unknown => {
  if (!Array.isArray(rules)) return rules === null || rules === "none" ? [] : rules;
  const told = rules.filter((rule) => !isNone(rule));
  const read = told.filter((rule) => ExtractedRule.pick({ text: true, path_scope: true }).safeParse(rule).success);
  return read.length > 0 ? read.slice(0, 10) : told;
};
const ExtractRulesFromPromptResult = z.object({
  rules: z.preprocess(readable, z.array(ExtractedRule)),
  dropped_reason: upTo(500),
});

/** The rules of an answer as they will be saved. Null when it holds none that can be read. */
export function readRules(answer: unknown): ExtractRulesFromPromptResult | null {
  const read = ExtractRulesFromPromptResult.safeParse(answer);
  return read.success ? read.data : null;
}

const FinishedWorkResult = z.object({
  lines: z.array(z.object({
    text: z.string().min(1).max(400),
    quote: z.string().min(1),
    replaces: z.array(z.number().int()).optional().default([]),
  })).max(2),
});

const RESULT_SCHEMAS: Record<MaintenanceTaskKind, z.ZodTypeAny> = {
  verify_capture: VerifyCaptureResult,
  refine_candidate: RefineCandidateResult,
  summarize_history: SummarizeHistoryResult,
  merge_duplicates: MergeDuplicatesResult,
  summarize_session: SummarizeSessionResult,
  synthesize_repo: SynthesizeRepoResult,
  extract_rules_from_prompt: ExtractRulesFromPromptResult,
  note_memory: NoteMemoryResult,
  note_finished_work: FinishedWorkResult,
};

export type RefineCandidateResult = z.infer<typeof RefineCandidateResult>;
export type VerifyCaptureResult = z.infer<typeof VerifyCaptureResult>;
export type SummarizeHistoryResult = z.infer<typeof SummarizeHistoryResult>;
export type MergeDuplicatesResult = z.infer<typeof MergeDuplicatesResult>;
export type SummarizeSessionResult = z.infer<typeof SummarizeSessionResult>;
export type SynthesizeRepoResult = z.infer<typeof SynthesizeRepoResult>;
export type ExtractedRule = z.infer<typeof ExtractedRule>;
export type ExtractRulesFromPromptResult = z.infer<typeof ExtractRulesFromPromptResult>;
export type NoteMemoryResult = z.infer<typeof NoteMemoryResult>;

export interface PeekOptions {
  repo?: string;
  kinds?: MaintenanceTaskKind[];
  limit?: number;
  excludeOwnQueued?: boolean;
}

export interface PeekedTask {
  id: string;
  kind: MaintenanceTaskKind;
  priority: number;
  repo: string | null;
  created_at: string;
  payload_summary: Record<string, unknown>;
}

function payloadSummary(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (typeof v === "string") {
      out[k] = v.length > 160 ? `${v.slice(0, 157)}...` : v;
    } else if (Array.isArray(v)) {
      out[k] = `array(${v.length})`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** peekTasks for agents: leaves out what waits for the own model. */
export function peekAgentTasks(db: RecallDb, options: PeekOptions = {}): PeekedTask[] {
  return peekTasks(db, { ...options, excludeOwnQueued: true });
}

export function peekTasks(db: RecallDb, options: PeekOptions = {}): PeekedTask[] {
  const tasks = listTasks(db, {
    status: "pending",
    repo: options.repo,
    kinds: options.kinds,
    excludeOwnQueued: options.excludeOwnQueued,
    limit: Math.min(options.limit ?? 3, 10),
  });
  return tasks.map((t) => ({
    id: t.id,
    kind: t.kind,
    priority: t.priority,
    repo: t.repo,
    created_at: t.created_at,
    payload_summary: payloadSummary(t.payload),
  }));
}

export interface ClaimResult {
  task: MaintenanceTask;
  lease_expires_at: string;
}

export class TaskClaimConflictError extends Error {
  constructor(public readonly taskId: string, public readonly reason: "not-pending" | "not-found") {
    super(`Task ${taskId} cannot be claimed: ${reason}`);
    this.name = "TaskClaimConflictError";
  }
}

export function claimTask(
  db: RecallDb,
  taskId: string,
  agent: string,
  leaseSeconds: number = DEFAULT_LEASE_SECONDS,
): ClaimResult {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
  const nowIso = now.toISOString();

  const result = db.update(memoryMaintenanceTasks)
    .set({
      status: "claimed",
      claimed_by: agent,
      claimed_at: nowIso,
      claim_expires_at: expiresAt,
    })
    .where(and(
      eq(memoryMaintenanceTasks.id, taskId),
      eq(memoryMaintenanceTasks.status, "pending"),
    ))
    .run();

  if (result.changes === 0) {
    const existing = getTask(db, taskId);
    throw new TaskClaimConflictError(taskId, existing ? "not-pending" : "not-found");
  }

  const task = getTask(db, taskId)!;
  return { task, lease_expires_at: expiresAt };
}

export interface SubmitOk {
  status: "applied";
  task_id: string;
  kind: MaintenanceTaskKind;
  target_id: string;
  changed_fields: string[];
  audit_entry_id: string | null;
}

export interface SubmitRejected {
  status: "rejected";
  task_id: string;
  reason: string;
  attempts: number;
  abandoned: boolean;
}

export type SubmitResult = SubmitOk | SubmitRejected;

export function submitTask(
  db: RecallDb,
  taskId: string,
  agent: string,
  result: unknown,
  /** An agent worked it out, not Recall itself: its words do not count as the user's. */
  opts: { by_agent?: boolean } = {},
): SubmitResult {
  const existing = getTask(db, taskId);
  if (!existing) return { status: "rejected", task_id: taskId, reason: "not-found", attempts: 0, abandoned: false };
  if (existing.status !== "claimed") {
    return { status: "rejected", task_id: taskId, reason: `not-claimed (status=${existing.status})`, attempts: existing.attempts, abandoned: false };
  }
  if (existing.claimed_by !== agent) {
    return { status: "rejected", task_id: taskId, reason: "not-claim-holder", attempts: existing.attempts, abandoned: false };
  }

  const schema = RESULT_SCHEMAS[existing.kind];
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    const attempts = existing.attempts + 1;
    const abandoned = attempts >= existing.max_attempts;
    db.update(memoryMaintenanceTasks)
      .set({
        ...(abandoned ? over("abandoned") : { status: "pending" as const, completed_at: null }),
        claimed_by: null,
        claimed_at: null,
        claim_expires_at: null,
        attempts,
        failure_reason: parsed.error.issues.map((i) => `${i.path.join(".")}:${i.message}`).join("; ").slice(0, 500),
      })
      .where(eq(memoryMaintenanceTasks.id, taskId))
      .run();
    return {
      status: "rejected",
      task_id: taskId,
      reason: `validation-failed: ${parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`)[0] ?? "shape mismatch"}`,
      attempts,
      abandoned,
    };
  }

  let applyOutcome;
  try {
    applyOutcome = applyTaskResult(db, existing, parsed.data, opts.by_agent);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const attempts = existing.attempts + 1;
    const code = err instanceof ApplyError ? err.code : "apply-error";
    // target-missing, invalid-state, and unsupported-kind are unfixable from
    // the same payload — abandon immediately rather than waste retries.
    const abandoned = code === "target-missing"
      || code === "invalid-state"
      || code === "unsupported-kind"
      || attempts >= existing.max_attempts;
    db.update(memoryMaintenanceTasks)
      .set({
        ...(abandoned ? over("abandoned") : { status: "pending" as const, completed_at: null }),
        claimed_by: null,
        claimed_at: null,
        claim_expires_at: null,
        attempts,
        failure_reason: `apply-failed: ${message}`.slice(0, 500),
      })
      .where(eq(memoryMaintenanceTasks.id, taskId))
      .run();
    return {
      status: "rejected",
      task_id: taskId,
      reason: `apply-failed: ${message}`,
      attempts,
      abandoned,
    };
  }

  const now = new Date().toISOString();
  // What the model set aside, and why, can repeat what the agent wrote before the message. That goes with the task.
  // The finished-work answer and its quotes go with it too.
  const answer = "agent_said" in existing.payload || existing.kind === "note_finished_work" ? {} : parsed.data as object;
  db.update(memoryMaintenanceTasks)
    .set({
      ...over("completed", now),
      result: { ...answer, ...(applyOutcome.memory_ids ? { memory_ids: applyOutcome.memory_ids } : {}) } as any,
      submitted_at: now,
      failure_reason: null,
    })
    .where(eq(memoryMaintenanceTasks.id, taskId))
    .run();

  return {
    status: "applied",
    task_id: taskId,
    kind: existing.kind,
    target_id: applyOutcome.target_id,
    changed_fields: applyOutcome.changed_fields,
    audit_entry_id: applyOutcome.audit_entry_id,
  };
}

export interface ReleaseResult {
  status: "released" | "not-claimed" | "not-found";
}

export function abandonClaimedTask(
  db: RecallDb,
  taskId: string,
  agent: string,
  reason: string,
): boolean {
  const existing = getTask(db, taskId);
  if (!existing || existing.status !== "claimed" || existing.claimed_by !== agent) {
    return false;
  }
  const result = db.update(memoryMaintenanceTasks)
    .set({
      ...over("abandoned"),
      claimed_by: null,
      claimed_at: null,
      claim_expires_at: null,
      failure_reason: reason.slice(0, 500),
    })
    .where(eq(memoryMaintenanceTasks.id, taskId))
    .run();
  return result.changes > 0;
}

export function releaseTask(
  db: RecallDb,
  taskId: string,
  agent: string,
  reason?: string,
): ReleaseResult {
  const existing = getTask(db, taskId);
  if (!existing) return { status: "not-found" };
  if (existing.status !== "claimed" || existing.claimed_by !== agent) {
    return { status: "not-claimed" };
  }
  db.update(memoryMaintenanceTasks)
    .set({
      status: "pending",
      claimed_by: null,
      claimed_at: null,
      claim_expires_at: null,
      failure_reason: reason ? reason.slice(0, 500) : null,
    })
    .where(eq(memoryMaintenanceTasks.id, taskId))
    .run();
  return { status: "released" };
}
