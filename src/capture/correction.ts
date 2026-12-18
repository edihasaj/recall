export { isNonUserCaptureContext } from "./context.js";

export {
  detectCorrections,
  isDestructiveRisky,
  isHighRiskRule,
  isPromptWorthLLM,
  isTriggerTemplateRule,
} from "./correction-detect.js";

export { processCorrection } from "./correction-capture.js";
export type { CorrectionContext, ProcessCorrectionResult } from "./correction-capture.js";

export { processReviewFeedback } from "./correction-review.js";

export {
  isSimilarToRejectedFragment,
  isSimilarToRejectedFragmentSemantic,
} from "./correction-rejected.js";
