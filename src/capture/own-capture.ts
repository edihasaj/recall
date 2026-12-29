import { hasProviderConfigured } from "../credentials/keychain.js";
import { mayHoldSecret } from "../security/secret-phrases.js";
import { isEligibleForOwnCapture, truncateOwnCaptureText } from "./correction-detect.js";

/** "ok 4711" says nothing that lasts, but what is stored of it may hold a secret, and only the own model can tell. */
export function isForSecretsOnly(message: string): boolean {
  return !isEligibleForOwnCapture(message) && mayHoldSecret(message);
}

/**
 * What the user's own model gets to read of a typed message, or null when there is no such
 * model or nothing in it to read.
 *
 * It reads every message, whatever its wording: the patterns know a few English forms of a rule
 * and no facts, so a message that has to match them first is mostly lost. Nobody else reads
 * every message, because a paid model would cost with each of them.
 */
export function forOwnModel(message: string): string | null {
  // Capture switched off, or too short: do not even ask the Keychain.
  if (process.env.RECALL_LLM_CAPTURE_DISABLED === "true" || !(isEligibleForOwnCapture(message) || mayHoldSecret(message))) return null;
  return hasProviderConfigured("own") ? truncateOwnCaptureText(message) : null;
}
