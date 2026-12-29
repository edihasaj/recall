/**
 * Merge guard — may two memories become one?
 *
 * Deduplication treats a similar memory as "the same rule said again": it
 * appends evidence, counts a repetition, and can promote the old text to
 * active. That is only correct for a restatement. A capture that contradicts
 * the match, or names another person, number or tool, must become its own
 * memory; otherwise the old text wins and what the user said last silently
 * disappears.
 */

import { checkContradiction } from "../contradictions/detector.js";
import type { ContradictionMatch } from "../contradictions/detector.js";
import { polarityFlips } from "../contradictions/polarity.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { changedDetail, changedWord, lostInRewording } from "./same-statement.js";
import type { MemoryItem } from "../types.js";

export interface MergeConflict {
  reason: string;
  /** Set when the pair is a real contradiction worth flagging for review. */
  contradiction?: ContradictionMatch;
}

/**
 * For two memories that a model wants to make into one. It has read both and may say that they differ, so this holds
 * apart only what is plainly different.
 */
export function mergeConflict(existing: MemoryItem, candidateText: string): MergeConflict | null {
  return opposite(existing, candidateText) ?? conflictAbout(changedDetail(existing.text, candidateText));
}

/** For better words that a model proposes. They may say more, but not something else than was said there. */
export function rewordingConflict(existing: MemoryItem, reworded: string, around: string): MergeConflict | null {
  return opposite(existing, reworded) ?? conflictAbout(lostInRewording(existing.text, reworded, around));
}

function opposite(existing: MemoryItem, candidateText: string): MergeConflict | null {
  const candidate: MemoryItem = { ...existing, text: candidateText, supersedes: null };
  const contradiction = checkContradiction(existing, candidate);
  if (contradiction) {
    return { reason: contradiction.description, contradiction };
  }

  const flip = polarityFlips(existing.text, candidateText)[0];
  return flip ? { reason: `the statements disagree about ${flip.term}` } : null;
}

/**
 * For something the user has just said, which would count as a repetition. Nobody looks at it again, so one other word
 * is enough to keep both. When they say the same after all, a model can merge them later.
 */
export function repeatConflict(existing: MemoryItem, candidateText: string): MergeConflict | null {
  if (normalizeDedupeText(existing.text) === normalizeDedupeText(candidateText)) return null;
  return mergeConflict(existing, candidateText) ?? conflictAbout(changedWord(existing.text, candidateText));
}

/**
 * Whether something said now can be the same as this memory. A model calls one sentence a rule today and a decision
 * tomorrow, so that says nothing. But what holds only for a path or a session does not say it for the whole repo, and
 * what a reviewer wants is not what the user said.
 */
export function mayRepeat(memory: MemoryItem, said: Pick<MemoryItem, "type" | "path_scope">): boolean {
  return memory.scope !== "session"
    && (memory.type === "review_pattern") === (said.type === "review_pattern")
    && (memory.path_scope === null || memory.path_scope === said.path_scope);
}

export interface ClosestStatement {
  memory: MemoryItem;
  /** Null when it says the same. */
  conflict: MergeConflict | null;
}

/**
 * Of several similar ones, the most similar first, the one that says the same, and rather for the same place than for
 * the whole repo. Without one, the first with its conflict.
 */
export function closestStatement(similar: readonly MemoryItem[], said: Pick<MemoryItem, "text" | "path_scope">): ClosestStatement | undefined {
  const judged = similar.map((memory) => ({ memory, conflict: repeatConflict(memory, said.text) }));
  const same = judged.filter(({ conflict }) => !conflict);
  return same.find(({ memory }) => memory.path_scope === said.path_scope) ?? same[0] ?? judged[0];
}

function conflictAbout(changed: string | null): MergeConflict | null {
  return changed === null ? null : { reason: `changed detail: ${changed}` };
}
