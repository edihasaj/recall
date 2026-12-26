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
  CAPTURE_REASON_CODES, explainCapture, listCaptureReceipts,
  promptHash, recordCaptureReceipt,
} from "./receipts.js";
export type {
  CaptureReasonCode, CaptureReceipt, CaptureReceiptOutcome, CaptureReceiptStage,
} from "./receipts.js";

export {
  isSimilarToRejectedFragment,
  isSimilarToRejectedFragmentSemantic,
} from "./correction-rejected.js";
