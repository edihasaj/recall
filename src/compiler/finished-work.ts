import type { RecallDb } from "../db/client.js";
import { finishedWorkMemories } from "../models/finished-work.js";
import type { MemoryItem } from "../types.js";
import { memoryRepoAliases } from "../repo/aliases.js";
import { renderSaidAt } from "./context-render.js";

export const FINISHED_WORK_HEADING =
  "Finished lately, as agents reported it at the end of their work. These are not the user's words. Before you say that something is missing, still open or broken, or start to build it, look here first. Check a detail in the project itself before you rely on it:";

const MAX_AGE_DAYS = 30;
const MAX_IN_PROJECT = 8;
const MAX_EVERYWHERE = 12;
const MAX_CHARS = 2_500;

export function finishedWorkOf(memory: Pick<MemoryItem, "capture_context">): { at: string; session: string } | null {
  const marker = memory.capture_context?.finished_work;
  return marker && typeof marker.at === "string" && typeof marker.session === "string" ? marker : null;
}

/** Newest finished work for a project, or all projects when there is none. Newest last. */
export function finishedWorkBlock(db: RecallDb, repo: string | null, now = new Date()): string | null {
  const since = new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000).toISOString();
  const found = finishedWorkMemories(db, {
    repos: repo ? memoryRepoAliases(db, repo) : undefined,
    since,
    limit: repo === null ? MAX_EVERYWHERE : MAX_IN_PROJECT,
  });
  if (found.length === 0) return null;
  const lines = found.reverse().map((memory) => {
    const name = repo === null && memory.repo ? `${memory.repo}: ` : "";
    return `${renderSaidAt(Date.parse(finishedWorkOf(memory)!.at))} ${name}${memory.text}`;
  });
  let kept = lines;
  while (kept.length > 0 && `${FINISHED_WORK_HEADING}\n${kept.join("\n")}`.length > MAX_CHARS) kept = kept.slice(1);
  return kept.length > 0 ? `${FINISHED_WORK_HEADING}\n${kept.join("\n")}` : null;
}
