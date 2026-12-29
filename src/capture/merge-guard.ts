/**
 * Merge guard — may a new capture be folded into an existing memory?
 *
 * Deduplication treats a similar memory as "the same rule said again": it
 * appends evidence, counts a repetition, and can promote the old text to
 * active. That is only correct for a restatement. A capture that contradicts
 * the match must become its own memory; otherwise the old text wins and the
 * user's new rule silently disappears. A changed name, number or date is
 * a new statement too, even when the rest of the wording is the same.
 */

import { checkContradiction } from "../contradictions/detector.js";
import type { ContradictionMatch } from "../contradictions/detector.js";
import { polarityFlips } from "../contradictions/polarity.js";
import { changedDetail } from "./same-statement.js";
import type { MemoryItem } from "../types.js";

export interface MergeConflict {
  reason: string;
  /** Set when the pair is a real contradiction worth flagging for review. */
  contradiction?: ContradictionMatch;
}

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

  const changed = changedDetail(existing.text, candidateText, existing.type);
  if (changed !== null) {
    return { reason: `changed detail: ${changed}` };
  }

  return null;
}
