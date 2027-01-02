import { mentionsRepoName } from "../capture/scope.js";
import type { RecallDb } from "../db/client.js";
import { finishedWorkMemories } from "../models/finished-work.js";
import type { MemoryItem } from "../types.js";
import { memoryRepoAliases } from "../repo/aliases.js";
import { renderSaidAt } from "./context-render.js";

export const FINISHED_WORK_HEADING =
  "Finished lately, as agents reported it at the end of their work. These are not the user's words. Before you say that something is missing, still open or broken, or start to build it, look here first. Check a detail in the project itself before you rely on it:";

const MAX_AGE_DAYS = 30;
const MAX_LINES = 12;
const MAX_CHARS = 3_000;

export function finishedWorkOf(memory: Pick<MemoryItem, "capture_context">): { at: string; session: string } | null {
  const marker = memory.capture_context?.finished_work;
  return marker && typeof marker.at === "string" && typeof marker.session === "string" ? marker : null;
}

/**
 * The newest finished work of a project, the last one at the end. An agent often finishes something for a project while
 * it works in another folder, so what names this project belongs here too. Outside of any project, that of all.
 */
export function finishedWorkBlock(db: RecallDb, repo: string | null, now = new Date()): string | null {
  const since = new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000).toISOString();
  const here = repo ? memoryRepoAliases(db, repo) : null;
  const found = finishedWorkMemories(db, { since })
    .filter((memory) => !here || here.includes(memory.repo ?? "") || mentionsRepoName(memory.text, here))
    .slice(0, MAX_LINES);
  if (found.length === 0) return null;
  // The folder of the session and not always the project of the line: one session often works for several.
  const lines = found.reverse().map((memory) => {
    const where = !here && memory.repo ? ` (from a session in ${memory.repo})` : "";
    return `${renderSaidAt(Date.parse(finishedWorkOf(memory)!.at))} ${memory.text}${where}`;
  });
  let kept = lines;
  while (kept.length > 0 && `${FINISHED_WORK_HEADING}\n${kept.join("\n")}`.length > MAX_CHARS) kept = kept.slice(1);
  return kept.length > 0 ? `${FINISHED_WORK_HEADING}\n${kept.join("\n")}` : null;
}
