import { z } from "zod";

// --- Sync (Phase 2) ---

export const SyncConfig = z.object({
  remote_url: z.string().url(),
  api_key: z.string(),
  team_id: z.string().optional(),
  auto_sync: z.boolean().default(false),
  sync_interval_seconds: z.number().default(300),
});
export type SyncConfig = z.infer<typeof SyncConfig>;

export const SyncDirection = z.enum(["push", "pull", "both"]);
export type SyncDirection = z.infer<typeof SyncDirection>;

export const SyncResult = z.object({
  pushed: z.number(),
  pulled: z.number(),
  conflicts: z.number(),
  errors: z.array(z.string()),
});
export type SyncResult = z.infer<typeof SyncResult>;

// --- Team (Phase 2) ---

export const TeamMember = z.object({
  id: z.string().uuid(),
  team_id: z.string().uuid(),
  user_id: z.string(),
  role: z.enum(["owner", "admin", "member"]),
  joined_at: z.string(),
});
export type TeamMember = z.infer<typeof TeamMember>;
