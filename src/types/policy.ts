import { z } from "zod";

// --- Policy (Phase 3) ---

export const PolicyRule = z.object({
  id: z.string().uuid(),
  org_id: z.string(),
  rule_type: z.enum([
    "min_confidence",
    "require_approval",
    "allowed_sources",
    "blocked_scopes",
    "auto_approve_pattern",
    "max_active_per_repo",
    "require_evidence_count",
  ]),
  config: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type PolicyRule = z.infer<typeof PolicyRule>;

export const ApprovalStatus = z.enum(["pending", "approved", "denied"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;

export const ApprovalRequest = z.object({
  id: z.string().uuid(),
  memory_id: z.string().uuid(),
  org_id: z.string(),
  requested_by: z.string(),
  status: ApprovalStatus,
  reviewed_by: z.string().nullable(),
  reason: z.string().nullable(),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
