import { hasProviderConfigured } from "../credentials/keychain.js";
import { REDACTED } from "../security/redaction.js";
import { mayHoldSecret } from "../security/secret-phrases.js";
import { isEligibleForOwnCapture, truncateOwnCaptureText } from "./correction-detect.js";

/** What the agent asks stands at the end of what it wrote. */
export const askedIn = (agent_said: string): string => agent_said.slice(-400);

/** "2", "b" and "(1)" pick one of the ways that the agent offers, also when it writes them down without a question. */
const PICKS_ONE = /^[^\p{L}\p{N}]*(?:\p{Nd}{1,2}|\p{L})[^\p{L}\p{N}]*$/u;

/** "…/order?id=4" asks nothing. "_Shall I?_" does. */
const ASKS = /\?(?![A-Za-z0-9=&/%-]|_+[A-Za-z0-9=])|[？؟]/;

/** "yes" and "2" say nothing by themselves. After a question they can decide something that lasts. */
export function isAnswer(message: string, agent_said: string | null | undefined): boolean {
  if (!agent_said || message.replaceAll(REDACTED, "").trim() === "") return false;
  return PICKS_ONE.test(message) || ASKS.test(askedIn(agent_said));
}

/** Also in a language that writes no spaces between its words. */
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/** "po", "yes sure" and "the first one" say nothing to anybody who has not read the question. */
export const hasFewWords = (message: string): boolean => [...segmenter.segment(message)].filter(({ isWordLike }) => isWordLike).length < 4;

/** "ok 4711" says nothing that lasts, but what is stored of it may hold a secret, and only the own model can tell. */
export function isForSecretsOnly(message: string, agent_said?: string): boolean {
  return !isEligibleForOwnCapture(message) && !isAnswer(message, agent_said) && mayHoldSecret(message);
}

/**
 * What the user's own model gets to read: a typed message and the end of what the agent wrote before it. Null when
 * there is no such model or nothing in the message to read.
 *
 * It reads every message, whatever its wording: the patterns know a few English forms of a rule
 * and no facts, so a message that has to match them first is mostly lost. Nobody else reads
 * every message, because a paid model would cost with each of them.
 */
export function forOwnModel(message: string, lastAnswer: (asTheEnd: boolean) => string | null): { text: string; agent_said?: string } | null {
  if (process.env.RECALL_LLM_CAPTURE_DISABLED === "true") return null;
  const isLong = isEligibleForOwnCapture(message) || mayHoldSecret(message);
  const asked = isLong ? null : lastAnswer(true);
  // Too short, and no question before it: do not even ask the Keychain.
  if (!(isLong || isAnswer(message, asked)) || !hasProviderConfigured("own")) return null;
  const agent_said = asked ?? lastAnswer(false);
  return { text: truncateOwnCaptureText(message), ...(agent_said ? { agent_said } : {}) };
}
