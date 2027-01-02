import { isNonUserCaptureContext, isQuestionContext } from "./context.js";
import { isPastedTranscriptText, isQuestionOnlyText } from "./correction-detect.js";

/**
 * Why a sentence was or was not remembered, in words for the person who said it.
 *
 * The code is kept on the activity event that already records the sentence:
 * `capture_skipped` on a prompt that never reached capture, `reason_code` on a
 * correction and on a prompt that went to the user's own model. `recall explain`
 * reads them back.
 */
export const CAPTURE_REASONS = {
  agent_authored: "Not saved. An agent wrote it, not you.",
  automated: "Not saved. It came from an automated run.",
  not_user_text: "Not saved. It looks like generated or system text.",
  card_answer: "Each answer on the card was read by itself.",
  question_only: "Not saved. It reads as a question, and a question sets no rule.",
  pasted_text: "Not saved. It looks like pasted output.",
  no_rule_signal: "Not saved. Nothing in the wording marks a lasting rule.",
  low_quality: "Not saved. It looked like a rule, but it was too unclear to keep.",
  holds_secret: "Not saved. It is about a password or key, and Recall keeps none.",
  session_only: "Not saved. It was meant for that session only.",
  similar_to_rejected: "Not saved. It is too close to something you rejected.",
  queued: "Handed to a model, which decides whether to save it.",
  already_queued: "The same sentence had already been handed to a model.",
  stored: "Saved.",
  repeated: "Not saved again. It repeats something Recall already had.",
} as const;

export type CaptureReason = keyof typeof CAPTURE_REASONS;

/** Why a text that nobody marked as a rule is not treated as one. */
export function skipReason(text: string): CaptureReason {
  if (isQuestionOnlyText(text) || isQuestionContext(text)) return "question_only";
  if (isPastedTranscriptText(text)) return "pasted_text";
  if (isNonUserCaptureContext(text)) return "not_user_text";
  return "no_rule_signal";
}
