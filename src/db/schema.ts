import { sqliteTable, text, integer, real, blob, index, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";

export const memories = sqliteTable("memories", {
  id: text("id").primaryKey(),
  type: text("type", {
    enum: ["rule", "command", "gotcha", "decision", "review_pattern"],
  }).notNull(),
  text: text("text").notNull(),
  scope: text("scope", {
    enum: ["session", "path", "repo", "team", "global"],
  }).notNull(),
  path_scope: text("path_scope"),
  repo: text("repo"),
  status: text("status", {
    enum: ["transient", "candidate", "active", "rejected"],
  }).notNull(),
  confidence: real("confidence").notNull().default(0),
  source: text("source", {
    enum: [
      "user_correction",
      "user_reported_review",
      "repo_scan",
      "config_parse",
      "tool_outcome",
    ],
  }).notNull(),
  evidence: text("evidence", { mode: "json" }).notNull().default("[]"),
  capture_context: text("capture_context", { mode: "json" }),
  // What this memory affects, in the words a later request would use: the
  // situations, tools and choices it should change. Written once when the
  // memory is saved (usually by the capturing agent) and embedded and
  // re-ranked with the text, so a memory can match a request that shares no
  // words with it. Null when no note was written.
  note: text("note"),
  supersedes: text("supersedes"),
  dedupe_key: text("dedupe_key"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
  last_validated_at: text("last_validated_at"),
  last_injected_at: text("last_injected_at"),
  injection_count: integer("injection_count").notNull().default(0),
  override_count: integer("override_count").notNull().default(0),
  repetition_count: integer("repetition_count").notNull().default(0),
  // Phase 2: sync + embeddings
  team_id: text("team_id"),
  sync_version: integer("sync_version").notNull().default(0),
  // When false, the memory stays queryable via MCP but is excluded from the
  // auto-injected SessionStart context block. Used to suppress noisy
  // command-type memories that the agent re-derives from the repo anyway.
  auto_inject: integer("auto_inject", { mode: "boolean" }).notNull().default(true),
}, (table) => ([
  index("idx_memories_repo").on(table.repo),
  index("idx_memories_status").on(table.status),
  index("idx_memories_repo_status").on(table.repo, table.status),
  index("idx_memories_team").on(table.team_id),
  uniqueIndex("uq_memories_dedupe_key").on(table.dedupe_key),
]));

// What agents said they have finished. It is no memory of the user, so nothing that searches, cleans, merges, promotes or
// sends memories may find it: it has a table of its own.
export const finishedWork = sqliteTable("finished_work", {
  id: text("id").primaryKey(),
  text: text("text").notNull(),
  /** The words of the agent that it comes from. */
  quote: text("quote").notNull(),
  /** The project of the session, null outside of any. */
  repo: text("repo"),
  agent: text("agent"),
  session: text("session").notNull(),
  /** When the agent wrote it. */
  at: text("at").notNull(),
  updated_at: text("updated_at").notNull(),
  /** Set when a later note took its place, or somebody threw it out. The row stays, so that other devices learn of it. */
  removed_at: text("removed_at"),
  /** Its id in Recall Cloud when it came from another device. */
  external_id: text("external_id"),
}, (table) => ([
  index("idx_finished_work_at").on(table.at),
  index("idx_finished_work_session").on(table.session),
  index("idx_finished_work_updated").on(table.updated_at),
]));

export const memoryEmbeddings = sqliteTable("memory_embeddings", {
  memory_id: text("memory_id")
    .primaryKey()
    .references(() => memories.id, { onDelete: "cascade" }),
  model: text("model").notNull(),
  embedding_dimensions: integer("embedding_dimensions").notNull(),
  index_dimensions: integer("index_dimensions").notNull(),
  version: text("version").notNull(),
  content_hash: text("content_hash").notNull(),
  updated_at: text("updated_at").notNull(),
  embedding: blob("embedding", { mode: "buffer" }).notNull(),
}, (table) => ([
  index("idx_memory_embeddings_model").on(table.model),
  index("idx_memory_embeddings_updated").on(table.updated_at),
]));

export const historySnippets = sqliteTable("history_snippets", {
  id: text("id").primaryKey(),
  repo: text("repo"),
  session_id: text("session_id"),
  kind: text("kind", {
    enum: ["session_summary", "correction_summary", "decision_summary", "review_summary", "compile_summary", "repo_synthesis"],
  }).notNull(),
  text: text("text").notNull(),
  dedupe_key: text("dedupe_key"),
  source_activity_ids: text("source_activity_ids", { mode: "json" }).notNull().default("[]"),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
}, (table) => ([
  index("idx_history_repo").on(table.repo),
  index("idx_history_session").on(table.session_id),
  index("idx_history_kind").on(table.kind),
  index("idx_history_created").on(table.created_at),
  uniqueIndex("uq_history_snippets_dedupe_key").on(table.dedupe_key),
]));

export const historySnippetEmbeddings = sqliteTable("history_snippet_embeddings", {
  snippet_id: text("snippet_id")
    .primaryKey()
    .references(() => historySnippets.id, { onDelete: "cascade" }),
  model: text("model").notNull(),
  embedding_dimensions: integer("embedding_dimensions").notNull(),
  index_dimensions: integer("index_dimensions").notNull(),
  version: text("version").notNull(),
  content_hash: text("content_hash").notNull(),
  updated_at: text("updated_at").notNull(),
  embedding: blob("embedding", { mode: "buffer" }).notNull(),
}, (table) => ([
  index("idx_history_embeddings_model").on(table.model),
  index("idx_history_embeddings_updated").on(table.updated_at),
]));

export const historyInjections = sqliteTable("history_injections", {
  id: text("id").primaryKey(),
  snippet_id: text("snippet_id")
    .notNull()
    .references(() => historySnippets.id, { onDelete: "cascade" }),
  session_id: text("session_id").notNull(),
  repo: text("repo"),
  injected_at: text("injected_at").notNull(),
}, (table) => ([
  index("idx_history_injections_snippet").on(table.snippet_id),
  index("idx_history_injections_session").on(table.session_id),
  index("idx_history_injections_repo").on(table.repo),
  uniqueIndex("uq_history_injections_snippet_session").on(table.snippet_id, table.session_id),
]));

export const feedbackEvents = sqliteTable("feedback_events", {
  id: text("id").primaryKey(),
  memory_id: text("memory_id")
    .notNull()
    .references(() => memories.id),
  session_id: text("session_id").notNull(),
  injected: integer("injected", { mode: "boolean" }).notNull(),
  outcome: text("outcome", {
    enum: ["followed", "overridden", "ignored", "contradicted"],
  }).notNull(),
  timestamp: text("timestamp").notNull(),
}, (table) => ([
  index("idx_feedback_memory").on(table.memory_id),
  index("idx_feedback_session").on(table.session_id),
]));

export const memoryInjections = sqliteTable("memory_injections", {
  id: text("id").primaryKey(),
  memory_id: text("memory_id")
    .notNull()
    .references(() => memories.id, { onDelete: "cascade" }),
  session_id: text("session_id").notNull(),
  repo: text("repo"),
  injected_at: text("injected_at").notNull(),
  outcome: text("outcome", {
    enum: ["followed", "overridden", "ignored", "contradicted"],
  }),
  outcome_at: text("outcome_at"),
}, (table) => ([
  index("idx_memory_injections_memory").on(table.memory_id),
  index("idx_memory_injections_session").on(table.session_id),
  uniqueIndex("uq_memory_injections_memory_session").on(table.memory_id, table.session_id),
]));

export const memoryValueEvents = sqliteTable("memory_value_events", {
  id: text("id").primaryKey(),
  memory_id: text("memory_id")
    .references(() => memories.id, { onDelete: "set null" }),
  injection_id: text("injection_id")
    .references(() => memoryInjections.id, { onDelete: "set null" }),
  feedback_id: text("feedback_id")
    .references(() => feedbackEvents.id, { onDelete: "set null" }),
  session_id: text("session_id").notNull(),
  repo: text("repo"),
  event_type: text("event_type", {
    enum: ["injected", "used", "followed", "overridden", "ignored", "contradicted", "retrieval_miss"],
  }).notNull(),
  source: text("source").notNull(),
  injected_tokens_estimate: integer("injected_tokens_estimate").notNull().default(0),
  saved_tokens_estimate: integer("saved_tokens_estimate").notNull().default(0),
  evidence: text("evidence", { mode: "json" }).notNull().default("{}"),
  created_at: text("created_at").notNull(),
}, (table) => ([
  index("idx_memory_value_memory").on(table.memory_id),
  index("idx_memory_value_session").on(table.session_id),
  index("idx_memory_value_repo").on(table.repo),
  index("idx_memory_value_event").on(table.event_type),
  index("idx_memory_value_created").on(table.created_at),
]));

// Session/query activity log
export const activityEvents = sqliteTable("activity_events", {
  id: text("id").primaryKey(),
  session_id: text("session_id"),
  repo: text("repo"),
  path: text("path"),
  // source is a free-form string tagged as "<transport>[:<client>]"
  // (e.g. "mcp", "mcp:claude-code", "hook:codex", "cli", "daemon").
  // The runtime regex in src/types.ts validates the shape.
  source: text("source").notNull(),
  event_type: text("event_type", {
    enum: [
      "compile",
      "query",
      "scan",
      "correction",
      "review",
      "feedback",
      "signal",
      "session_start",
      "session_event",
      "session_end",
      "tool_call",
    ],
  }).notNull(),
  memory_ids: text("memory_ids", { mode: "json" }).notNull().default("[]"),
  dedupe_key: text("dedupe_key"),
  request: text("request", { mode: "json" }).notNull().default("{}"),
  result: text("result", { mode: "json" }).notNull().default("{}"),
  created_at: text("created_at").notNull(),
}, (table) => ([
  index("idx_activity_session").on(table.session_id),
  index("idx_activity_repo").on(table.repo),
  index("idx_activity_event_type").on(table.event_type),
  index("idx_activity_created").on(table.created_at),
  uniqueIndex("uq_activity_events_dedupe_key").on(table.dedupe_key),
]));

export const hookCalls = sqliteTable("hook_calls", {
  id: text("id").primaryKey(),
  event: text("event", {
    enum: ["session_started", "prompt_submitted", "tool_invoked", "assistant_completed", "session_ended"],
  }).notNull(),
  agent: text("agent").notNull(),
  dedupe_key: text("dedupe_key"),
  duration_ms: integer("duration_ms").notNull(),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  created_at: text("created_at").notNull(),
}, (table) => ([
  index("idx_hook_calls_event").on(table.event),
  index("idx_hook_calls_agent").on(table.agent),
  index("idx_hook_calls_created").on(table.created_at),
  uniqueIndex("uq_hook_calls_dedupe_key").on(table.dedupe_key),
]));

// Phase 2: sync state tracking
export const syncState = sqliteTable("sync_state", {
  id: text("id").primaryKey(), // "local" singleton
  remote_url: text("remote_url"),
  team_id: text("team_id"),
  last_push_at: text("last_push_at"),
  last_pull_at: text("last_pull_at"),
  last_push_version: integer("last_push_version").notNull().default(0),
  last_pull_version: integer("last_pull_version").notNull().default(0),
});

// Phase 2: evaluation sessions
export const evalSessions = sqliteTable("eval_sessions", {
  id: text("id").primaryKey(),
  repo: text("repo").notNull(),
  started_at: text("started_at").notNull(),
  ended_at: text("ended_at"),
  memories_injected: integer("memories_injected").notNull().default(0),
  memories_followed: integer("memories_followed").notNull().default(0),
  memories_overridden: integer("memories_overridden").notNull().default(0),
  user_corrections: integer("user_corrections").notNull().default(0),
  test_passes: integer("test_passes").notNull().default(0),
  test_failures: integer("test_failures").notNull().default(0),
}, (table) => ([
  index("idx_eval_repo").on(table.repo),
]));

// Phase 3: policy rules
export const policyRules = sqliteTable("policy_rules", {
  id: text("id").primaryKey(),
  org_id: text("org_id").notNull(),
  rule_type: text("rule_type", {
    enum: [
      "min_confidence",
      "require_approval",
      "allowed_sources",
      "blocked_scopes",
      "auto_approve_pattern",
      "max_active_per_repo",
      "require_evidence_count",
    ],
  }).notNull(),
  config: text("config", { mode: "json" }).notNull().default("{}"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
}, (table) => ([
  index("idx_policy_org").on(table.org_id),
]));

// Phase 3: approval queue
export const approvalRequests = sqliteTable("approval_requests", {
  id: text("id").primaryKey(),
  memory_id: text("memory_id")
    .notNull()
    .references(() => memories.id),
  org_id: text("org_id").notNull(),
  requested_by: text("requested_by").notNull(),
  status: text("status", {
    enum: ["pending", "approved", "denied"],
  }).notNull().default("pending"),
  reviewed_by: text("reviewed_by"),
  reason: text("reason"),
  created_at: text("created_at").notNull(),
  resolved_at: text("resolved_at"),
}, (table) => ([
  index("idx_approval_org").on(table.org_id),
  index("idx_approval_status").on(table.status),
]));

// Phase 3: contradictions
export const contradictions = sqliteTable("contradictions", {
  id: text("id").primaryKey(),
  memory_a_id: text("memory_a_id")
    .notNull()
    .references(() => memories.id),
  memory_b_id: text("memory_b_id")
    .notNull()
    .references(() => memories.id),
  contradiction_type: text("contradiction_type", {
    enum: ["direct_negation", "conflicting_rules", "scope_overlap", "superseded"],
  }).notNull(),
  severity: text("severity", { enum: ["low", "medium", "high"] }).notNull(),
  description: text("description").notNull(),
  resolved: integer("resolved", { mode: "boolean" }).notNull().default(false),
  resolution: text("resolution"),
  detected_at: text("detected_at").notNull(),
  resolved_at: text("resolved_at"),
}, (table) => ([
  index("idx_contradictions_resolved").on(table.resolved),
]));

// Phase 3: audit trail
export const auditTrail = sqliteTable("audit_trail", {
  id: text("id").primaryKey(),
  memory_id: text("memory_id").notNull(),
  action: text("action", {
    enum: [
      "created", "promoted", "demoted", "rejected", "confirmed",
      "reactivated", "edited", "pruned", "policy_applied",
      "approval_requested", "approval_resolved",
      "contradiction_detected", "contradiction_resolved", "rolled_back",
    ],
  }).notNull(),
  actor: text("actor").notNull(),
  before_snapshot: text("before_snapshot"),
  after_snapshot: text("after_snapshot"),
  reason: text("reason"),
  timestamp: text("timestamp").notNull(),
}, (table) => ([
  index("idx_audit_memory").on(table.memory_id),
  index("idx_audit_timestamp").on(table.timestamp),
]));

// Tier-2 delegated maintenance tasks
export const memoryMaintenanceTasks = sqliteTable("memory_maintenance_tasks", {
  id: text("id").primaryKey(),
  kind: text("kind", {
    enum: [
      "summarize_history",
      "merge_duplicates",
      "refine_candidate",
      "summarize_session",
      "synthesize_repo",
      "verify_capture",
      "extract_rules_from_prompt",
      "note_memory",
      "note_finished_work",
    ],
  }).notNull(),
  status: text("status", {
    enum: ["pending", "claimed", "submitted", "completed", "abandoned"],
  }).notNull(),
  priority: integer("priority").notNull().default(0),
  repo: text("repo"),
  target_key: text("target_key").notNull(),
  payload: text("payload", { mode: "json" }).notNull(),
  result: text("result", { mode: "json" }),
  failure_reason: text("failure_reason"),
  claimed_by: text("claimed_by"),
  claimed_at: text("claimed_at"),
  claim_expires_at: text("claim_expires_at"),
  submitted_at: text("submitted_at"),
  completed_at: text("completed_at"),
  created_at: text("created_at").notNull(),
  attempts: integer("attempts").notNull().default(0),
  max_attempts: integer("max_attempts").notNull().default(3),
  // The dispatcher does not take the task before this time (own model retries).
  not_before: text("not_before"),
}, (table) => ([
  index("idx_mmt_status_priority").on(table.status, table.priority, table.created_at),
  index("idx_mmt_repo_status").on(table.repo, table.status),
  index("idx_mmt_claim_expires").on(table.claim_expires_at),
  index("idx_mmt_kind_target").on(table.kind, table.target_key),
]));

// Phase 2: implicit feedback signals
export const implicitSignals = sqliteTable("implicit_signals", {
  id: text("id").primaryKey(),
  memory_id: text("memory_id")
    .notNull()
    .references(() => memories.id),
  session_id: text("session_id").notNull(),
  signal_type: text("signal_type", {
    enum: [
      "test_pass",
      "test_fail",
      "file_unchanged",
      "file_rewritten",
      "task_accepted",
      "task_rejected",
    ],
  }).notNull(),
  timestamp: text("timestamp").notNull(),
  context: text("context"),
}, (table) => ([
  index("idx_implicit_memory").on(table.memory_id),
  index("idx_implicit_session").on(table.session_id),
]));

// LLM usage tracking for daemon-owned maintenance dispatcher
export const llmUsage = sqliteTable("llm_usage", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  task_kind: text("task_kind").notNull(),
  task_id: text("task_id"),
  repo: text("repo"),
  prompt_tokens: integer("prompt_tokens").notNull().default(0),
  completion_tokens: integer("completion_tokens").notNull().default(0),
  total_tokens: integer("total_tokens").notNull().default(0),
  cost_usd: real("cost_usd"),
  duration_ms: integer("duration_ms").notNull().default(0),
  ok: integer("ok", { mode: "boolean" }).notNull().default(true),
  error: text("error"),
  created_at: text("created_at").notNull(),
}, (table) => ([
  index("idx_llm_usage_created").on(table.created_at),
  index("idx_llm_usage_provider_model").on(table.provider, table.model),
  index("idx_llm_usage_task_kind").on(table.task_kind),
  index("idx_llm_usage_repo").on(table.repo),
]));

// Phase-4 quality snapshots — periodic sample of injection-outcome ratios
// so we can compare followed-rate before/after cleanup tuning over weeks.
export const qualitySnapshots = sqliteTable("quality_snapshots", {
  id: text("id").primaryKey(),
  taken_at: text("taken_at").notNull(),
  window_start: text("window_start").notNull(),
  window_end: text("window_end").notNull(),
  injections_total: integer("injections_total").notNull(),
  injections_resolved: integer("injections_resolved").notNull(),
  injections_followed: integer("injections_followed").notNull(),
  injections_overridden: integer("injections_overridden").notNull(),
  injections_contradicted: integer("injections_contradicted").notNull(),
  injections_ignored: integer("injections_ignored").notNull(),
  followed_rate_resolved: real("followed_rate_resolved"),
  active_rule_count: integer("active_rule_count").notNull(),
  active_command_count: integer("active_command_count").notNull(),
  candidate_correction_count: integer("candidate_correction_count").notNull(),
  history_injections_total: integer("history_injections_total").notNull().default(0),
  history_snippets_injected: integer("history_snippets_injected").notNull().default(0),
  value_eval_cases: integer("value_eval_cases").notNull().default(0),
  value_eval_hybrid_passed: integer("value_eval_hybrid_passed").notNull().default(0),
  value_eval_recall_at_k: real("value_eval_recall_at_k").notNull().default(0),
  value_eval_mrr: real("value_eval_mrr").notNull().default(0),
  value_eval_override_rate: real("value_eval_override_rate").notNull().default(0),
  value_eval_skipped_events: integer("value_eval_skipped_events").notNull().default(0),
  notes: text("notes"),
}, (table) => ([
  index("idx_quality_snapshots_taken").on(table.taken_at),
]));

// Knowledge graph: canonical entity nodes mentioned across memories.
// An entity is a "thing" memories talk about — a file, a function, a library,
// a domain concept, a tool, or a repo. The normalized_name field is the
// dedupe key (lowercased, stripped of decorations), so multiple textual
// surface forms can collapse to one node.
export const entities = sqliteTable("entities", {
  id: text("id").primaryKey(),
  kind: text("kind", {
    enum: ["file", "function", "library", "tool", "concept", "repo_path", "command", "url"],
  }).notNull(),
  name: text("name").notNull(),
  normalized_name: text("normalized_name").notNull(),
  repo: text("repo"),
  description: text("description"),
  first_seen_memory_id: text("first_seen_memory_id"),
  mention_count: integer("mention_count").notNull().default(0),
  created_at: text("created_at").notNull(),
  updated_at: text("updated_at").notNull(),
}, (table) => ([
  index("idx_entities_normalized").on(table.normalized_name),
  index("idx_entities_kind").on(table.kind),
  index("idx_entities_repo").on(table.repo),
]));

// Typed relations between entities. confidence is 0..1; provenance is
// the memory that justified inserting the edge. Multi-edges are allowed:
// the same pair can have several relation_types or multiple support
// memories — we de-dupe on (source, target, relation_type, source_memory).
export const entityRelations = sqliteTable("entity_relations", {
  id: text("id").primaryKey(),
  source_entity_id: text("source_entity_id")
    .notNull()
    .references(() => entities.id),
  target_entity_id: text("target_entity_id")
    .notNull()
    .references(() => entities.id),
  relation_type: text("relation_type", {
    enum: ["uses", "replaces", "conflicts_with", "tested_by", "depends_on", "references", "part_of"],
  }).notNull(),
  source_memory_id: text("source_memory_id"),
  confidence: real("confidence").notNull().default(0.6),
  created_at: text("created_at").notNull(),
}, (table) => ([
  index("idx_entity_relations_source").on(table.source_entity_id),
  index("idx_entity_relations_target").on(table.target_entity_id),
  index("idx_entity_relations_type").on(table.relation_type),
]));

// Mention edges: which memories reference which entities. This is the
// join used by graph retrieval to walk from a memory to its neighbours.
export const memoryEntities = sqliteTable("memory_entities", {
  id: text("id").primaryKey(),
  memory_id: text("memory_id")
    .notNull()
    .references(() => memories.id),
  entity_id: text("entity_id")
    .notNull()
    .references(() => entities.id),
  /** Where in the text the mention occurred; 'extracted' for LLM/heuristic output. */
  source: text("source", { enum: ["heuristic", "llm", "manual"] }).notNull().default("heuristic"),
  weight: real("weight").notNull().default(1.0),
  created_at: text("created_at").notNull(),
}, (table) => ([
  index("idx_memory_entities_memory").on(table.memory_id),
  index("idx_memory_entities_entity").on(table.entity_id),
]));

// Phase-1 deterministic cleanup log (revertable, no LLM required)
export const maintenanceCleanupLog = sqliteTable("maintenance_cleanup_log", {
  id: text("id").primaryKey(),
  run_id: text("run_id").notNull(),
  action: text("action", {
    enum: [
      "dedupe_exact_merge",
      "reject_fragment_candidate",
      "promote_repeat_correction",
      "suppress_unproductive_command",
      "globalize_cross_repo",
      "reject_test_fixture_repo",
      "reject_invalid_scope",
      "reject_generic_scanned_tooling",
      "reject_agent_authored",
      "quarantine_non_durable",
    ],
  }).notNull(),
  memory_id: text("memory_id").notNull(),
  related_memory_id: text("related_memory_id"),
  before_snapshot: text("before_snapshot", { mode: "json" }),
  after_snapshot: text("after_snapshot", { mode: "json" }),
  details: text("details", { mode: "json" }).notNull().default("{}"),
  reverted: integer("reverted", { mode: "boolean" }).notNull().default(false),
  reverted_at: text("reverted_at"),
  created_at: text("created_at").notNull(),
}, (table) => ([
  index("idx_cleanup_log_run").on(table.run_id),
  index("idx_cleanup_log_memory").on(table.memory_id),
  index("idx_cleanup_log_action").on(table.action),
  index("idx_cleanup_log_created").on(table.created_at),
]));

// Experimental, local-only source assertions whose validity can change over
// time. These are deliberately separate from ordinary instruction memories.
export const temporalFacts = sqliteTable("temporal_facts", {
  id: text("id").primaryKey(),
  repo: text("repo").notNull(),
  event_id: text("event_id").notNull(),
  subject: text("subject").notNull(),
  predicate: text("predicate").notNull(),
  value: text("value").notNull(),
  valid_from: text("valid_from").notNull(),
  valid_to: text("valid_to"),
  observed_at: text("observed_at").notNull(),
  evidence: text("evidence").notNull(),
  source: text("source"),
  confidence: real("confidence").notNull().default(0.5),
  supersedes_id: text("supersedes_id").references((): AnySQLiteColumn => temporalFacts.id),
  recorded_at: text("recorded_at").notNull(),
}, (table) => ([
  uniqueIndex("uq_temporal_facts_repo_event").on(table.repo, table.event_id),
  index("idx_temporal_facts_lookup").on(table.repo, table.subject, table.predicate),
  index("idx_temporal_facts_observed").on(table.observed_at),
  index("idx_temporal_facts_supersedes").on(table.supersedes_id),
]));
