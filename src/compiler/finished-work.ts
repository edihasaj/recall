import { mentionsRepoName } from "../capture/scope.js";
import type { RecallDb } from "../db/client.js";
import { FINISHED_WORK_DAYS, finishedWorkNotes } from "../models/finished-work.js";
import { isSameProject, memoryRepoAliases } from "../repo/aliases.js";
import { renderSaidAt } from "./context-render.js";

export const FINISHED_WORK_HEADING =
  "Finished lately, as agents reported it at the end of their work. These are not the user's words. Before you say that something is missing, still open or broken, or start to build it, look here first. Check a detail in the project itself before you rely on it:";

const MAX_LINES = 12;
const MAX_CHARS = 3_000;

/**
 * The newest finished work of a project, the last one at the end. An agent often finishes something for a project while
 * it works in another folder, so what names this project belongs here too. Outside of any project, that of all.
 */
export function finishedWorkBlock(db: RecallDb, repo: string | null, now = new Date()): string | null {
  const since = new Date(now.getTime() - FINISHED_WORK_DAYS * 86_400_000).toISOString();
  const names = repo ? memoryRepoAliases(db, repo) : [];
  const found = finishedWorkNotes(db, { since })
    .filter((note) => !repo || (note.repo && isSameProject(note.repo, repo)) || mentionsRepoName(note.text, names))
    .slice(0, MAX_LINES);
  if (found.length === 0) return null;
  // The folder of the session and not always the project of the line: one session often works for several.
  const lines = found.reverse().map((note) =>
    `${renderSaidAt(Date.parse(note.at))} ${note.text}${!repo && note.repo ? ` (from a session in ${note.repo})` : ""}`);
  let kept = lines;
  while (kept.length > 0 && `${FINISHED_WORK_HEADING}\n${kept.join("\n")}`.length > MAX_CHARS) kept = kept.slice(1);
  return kept.length > 0 ? `${FINISHED_WORK_HEADING}\n${kept.join("\n")}` : null;
}
