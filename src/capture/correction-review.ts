import type { RecallDb } from "../db/client.js";
import { appendEvidence, countDistinctCorrectionSessions, createMemory, getMemory, promoteMemory } from "../models/memory.js";
import { getRepoQualityProfile, seedCandidateConfidence } from "../repo/quality.js";
import { toKeep } from "../security/named-secrets.js";
import { withoutSecret } from "../security/redaction.js";
import type { EvidenceEntry } from "../types.js";
import { detectCorrections } from "./correction-detect.js";
import { findDuplicateMemory } from "./correction-rejected.js";
import type { CorrectionContext } from "./correction-capture.js";
import { isAgentAuthoredPrompt } from "./agent-authored.js";
import { isGeneratedCaptureContext } from "./provenance.js";

// --- Report review feedback ---

export async function processReviewFeedback(
  db: RecallDb,
  feedback: string,
  ctx: CorrectionContext & { reviewer?: string },
): Promise<string[]> {
  if (isAgentAuthoredPrompt(feedback) || isGeneratedCaptureContext(feedback)) return [];
  ({ text: feedback } = toKeep(ctx.sessionId, { text: feedback }));

  const profile = getRepoQualityProfile(db, ctx.repo);
  const evidence: EvidenceEntry = {
    type: "review_feedback",
    reported_by_user: true,
    reviewer: ctx.reviewer,
    timestamp: new Date().toISOString(),
    context: feedback,
  };

  // Try to detect structured corrections from the feedback
  const corrections = detectCorrections(feedback).flatMap((found) => {
    const text = withoutSecret(found.text);
    return text === null ? [] : [{ ...found, text }];
  });

  if (corrections.length > 0) {
    const ids: string[] = [];
    for (const correction of corrections) {
      const place = {
        scope: ctx.path ? "path" : "repo",
        path_scope: ctx.path ?? null,
        repo: ctx.repo ?? null,
      } as const;
      const closest = await findDuplicateMemory(
        db,
        { type: correction.type, text: correction.text, ...place },
        profile.dedup_similarity_threshold,
      );

      if (closest && !closest.conflict) {
        const duplicate = closest.memory;
        appendEvidence(db, duplicate.id, evidence);
        const updated = getMemory(db, duplicate.id);
        if (
          updated &&
          updated.status !== "active" &&
          countDistinctCorrectionSessions(updated) >= Math.max(1, profile.repeat_sessions_required - 1)
        ) {
          promoteMemory(db, duplicate.id, "review_feedback");
        }
        ids.push(duplicate.id);
        continue;
      }

      const id = createMemory(db, {
        type: correction.type,
        text: correction.text,
        ...place,
        source: "user_reported_review",
        confidence: seedCandidateConfidence(correction.confidence + 0.1, profile),
        evidence: [evidence],
      });
      ids.push(id);
    }
    return ids;
  }

  // Unstructured — store as-is with lower confidence
  const text = withoutSecret(feedback);
  if (text === null) return [];
  const id = createMemory(db, {
    type: "review_pattern",
    text,
    scope: ctx.path ? "path" : "repo",
    path_scope: ctx.path ?? null,
    repo: ctx.repo ?? null,
    source: "user_reported_review",
    confidence: seedCandidateConfidence(0.4, profile),
    evidence: [evidence],
  });

  return [id];
}
