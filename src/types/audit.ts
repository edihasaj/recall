import { z } from "zod";

// --- Audit trail (Phase 3) ---

export const AuditAction = z.enum([
  "created",
  "promoted",
  "demoted",
  "rejected",
  "confirmed",
  "reactivated",
  "edited",
  "pruned",
  "policy_applied",
  "approval_requested",
  "approval_resolved",
  "contradiction_detected",
  "contradiction_resolved",
  "rolled_back",
]);
export type AuditAction = z.infer<typeof AuditAction>;

export const AuditEntry = z.object({
  id: z.string().uuid(),
  memory_id: z.string().uuid(),
  action: AuditAction,
  actor: z.string(),
  before_snapshot: z.string().nullable(),
  after_snapshot: z.string().nullable(),
  reason: z.string().nullable(),
  timestamp: z.string(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;
