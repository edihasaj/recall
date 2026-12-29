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
import { changedDetail, changedWord } from "./same-statement.js";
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
  const candidate: MemoryItem = { ...existing, text: candidateText, supersedes: null };
  const contradiction = checkContradiction(existing, candidate);
  if (contradiction) {
    return { reason: contradiction.description, contradiction };
  }

  const flip = polarityFlips(existing.text, candidateText)[0];
  if (flip) {
    return { reason: `the statements disagree about ${flip.term}` };
  }

  return conflictAbout(changedDetail(existing.text, candidateText));
}

/**
 * For something the user has just said, which would count as a repetition. Nobody looks at it again, so one other word
 * is enough to keep both. When they say the same after all, a model can merge them later.
 */
export function repeatConflict(existing: MemoryItem, candidateText: string): MergeConflict | null {
  return mergeConflict(existing, candidateText) ?? conflictAbout(changedWord(existing.text, candidateText, existing.type));
}

function conflictAbout(changed: string | null): MergeConflict | null {
  return changed === null ? null : { reason: `changed detail: ${changed}` };
}
