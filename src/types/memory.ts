import { z } from "zod";
import type { MemoryRecord } from "@universalmemoryprotocol/core";

// --- Enums ---

export const MemoryStatus = z.enum([
  "transient",
  "candidate",
  "active",
  "rejected",
]);
export type MemoryStatus = z.infer<typeof MemoryStatus>;

export const MemoryType = z.enum([
  "rule",
  "command",
  "gotcha",
  "decision",
  "review_pattern",
]);
export type MemoryType = z.infer<typeof MemoryType>;

export const MemoryScope = z.enum(["session", "path", "repo", "team", "global"]);
export type MemoryScope = z.infer<typeof MemoryScope>;

export const MemorySource = z.enum([
  "user_correction",
  "user_reported_review",
  "repo_scan",
  "config_parse",
  "tool_outcome",
]);
export type MemorySource = z.infer<typeof MemorySource>;

export const FeedbackOutcome = z.enum([
  "followed",
  "overridden",
  "ignored",
  "contradicted",
]);
export type FeedbackOutcome = z.infer<typeof FeedbackOutcome>;

// --- Evidence ---

export const EvidenceEntry = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session_correction"),
    session: z.string(),
    timestamp: z.string(),
    context: z.string().optional(),
    /** An agent or another program said this, not the user himself. */
    reported_by_agent: z.boolean().optional(),
    /** It came from a terminal or an app in which a person types. Otherwise nobody knows who wrote it. */
    typed: z.boolean().optional(),
    /** The last time it was said again in the same session, which still counts as one. */
    said_again_at: z.string().optional(),
    /** What he wrote, when the line is a translation of it. */
    own_words: z.string().optional(),
  }),
  z.object({
    type: z.literal("review_feedback"),
    reported_by_user: z.boolean(),
    reviewer: z.string().optional(),
    timestamp: z.string(),
    context: z.string().optional(),
  }),
  z.object({
    type: z.literal("repo_scan"),
    file: z.string(),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal("tool_outcome"),
    session: z.string(),
    command: z.string(),
    exit_code: z.number(),
    error: z.string().optional(),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal("repeated_correction"),
    count: z.number(),
    sessions: z.array(z.string()),
    timestamp: z.string(),
  }),
]);
export type EvidenceEntry = z.infer<typeof EvidenceEntry>;

export const CaptureContextToolCall = z.object({
  name: z.string(),
  path: z.string().optional(),
  exit_code: z.number().optional(),
});
export type CaptureContextToolCall = z.infer<typeof CaptureContextToolCall>;

export const CaptureContext = z.object({
  prev_assistant_text: z.string().optional(),
  recent_tool_calls: z.array(CaptureContextToolCall).max(5).optional(),
  repo: z.string().nullable().optional(),
  path: z.string().nullable().optional(),
  agent: z.string().optional(),
  ump_kind: z.string().optional(),
  /**
   * The original UMP record for a direct UMP write. This is deliberately kept
   * in capture context rather than the ordinary-memory columns: UMP carries
   * structured bodies, validity, provenance, relations, and scope fields that
   * Recall's legacy row shape cannot represent without a migration.
   */
  // UMP performs its own strict record validation at its API boundary. This
  // typed escape hatch preserves the complete validated record in JSON.
  ump_record: z.custom<MemoryRecord>().optional(),
  /**
   * Set when a correction was captured with no repo context but carried a
   * concrete repo-specific scope signal (framework/tooling name, file path,
   * config file, recent tool path) that could not be resolved to a known
   * repository. The memory is stored global so it stays retrievable, and the
   * flag marks the scope as unverified: automatic promotion skips these rows
   * until an explicit confirm resolves them.
   */
  scope_unresolved: z.boolean().optional(),
  /** The scope-inference reason that triggered the unresolved flag. */
  scope_reason: z.string().optional(),
  /** Set on memories that note what an agent finished. The marker travels with sync. */
  finished_work: z.object({ at: z.string(), session: z.string() }).optional(),
});
export type CaptureContext = z.infer<typeof CaptureContext>;

// --- Memory Item ---

export const MemoryItem = z.object({
  id: z.string().uuid(),
  type: MemoryType,
  text: z.string(),
  scope: MemoryScope,
  path_scope: z.string().nullable(),
  repo: z.string().nullable(),
  status: MemoryStatus,
  confidence: z.number().min(0).max(1),
  source: MemorySource,
  evidence: z.array(EvidenceEntry),
  capture_context: CaptureContext.nullable(),
  note: z.string().nullable().optional(),
  supersedes: z.string().uuid().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  last_validated_at: z.string().nullable(),
  last_injected_at: z.string().nullable(),
  injection_count: z.number().int().nonnegative(),
  override_count: z.number().int().nonnegative(),
  repetition_count: z.number().int().nonnegative(),
  auto_inject: z.boolean(),
});
export type MemoryItem = z.infer<typeof MemoryItem>;

// --- Feedback Event ---

export const FeedbackEvent = z.object({
  id: z.string().uuid(),
  memory_id: z.string().uuid(),
  session_id: z.string(),
  injected: z.boolean(),
  outcome: FeedbackOutcome,
  timestamp: z.string(),
});
export type FeedbackEvent = z.infer<typeof FeedbackEvent>;

export const MemoryInjection = z.object({
  id: z.string().uuid(),
  memory_id: z.string().uuid(),
  session_id: z.string(),
  repo: z.string().nullable(),
  injected_at: z.string(),
  outcome: FeedbackOutcome.nullable(),
  outcome_at: z.string().nullable(),
});
export type MemoryInjection = z.infer<typeof MemoryInjection>;
