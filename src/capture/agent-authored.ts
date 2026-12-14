export type AgentAuthoredEnvelope =
  | "t3_delegated_result"
  | "routed_worker"
  | "t3_context_handoff"
  | "t3_agent_message"
  | "delegation_brief";

// T3 may truncate an inline result after any character. Match the stable
// transport prefix instead of validating optional titles, thread IDs, status,
// or result text.
//
// Every pattern below is tested against the prompt with leading whitespace
// and invisible format characters removed, so a stray non-breaking space,
// zero-width character or byte-order mark cannot hide an envelope.
const LEADING_INVISIBLE_RE = /^[\s\u200B-\u200D\u2060\uFEFF]+/;
const T3_DELEGATED_RESULT_RE = /^Delegated task node:delegated-task:/;

const ROUTED_WORKER_RE = /^\[routed worker\]/;

const T3_CONTEXT_HANDOFF_RE = /^Context handoff \(/;

const T3_AGENT_MESSAGE_RE =
  /^\[T3 Code: (?:the agent in T3 thread "|scheduled task "|this message came through T3 Code's tools,)/;

const DELEGATION_BRIEF_MARKERS: RegExp[] = [
  /^[ \t]*(?:Repository )?Worktree:[ \t]*(?:\/|~\/)[^\r\n]*/im,
  /\bWork only there\b|\bWork only in\s+\S+/i,
  /\bDo the work yourself\b/i,
  /\bdo not start\s+(?:any\s+)?(?:agents?|subagents?|workers?)\b/i,
  /^ROLE:[ \t]*(?:implementer|tester|explorer|researcher|verifier)\b/i,
  /^Implement exactly the (?:spec|ticket)\b/i,
  /^[ \t]*(?:Owned files|Acceptance commands|Acceptance checks|Forbidden actions):/im,
];

const EXPLICIT_PERSISTENCE_REQUEST_RE =
  /\b(?:remember this|save this|make (?:this|it) a rule|from now on|going forward)\b/i;

function looksLikeDelegationBrief(text: string): boolean {
  if (EXPLICIT_PERSISTENCE_REQUEST_RE.test(text)) return false;
  let markerCount = 0;
  for (const marker of DELEGATION_BRIEF_MARKERS) {
    if (marker.test(text)) markerCount++;
    if (markerCount >= 2) return true;
  }
  return false;
}

/** Identify stable transport envelopes used for prompts written by agents. */
export function agentAuthoredEnvelope(rawText: string): AgentAuthoredEnvelope | null {
  const text = rawText.replace(LEADING_INVISIBLE_RE, "");
  if (T3_DELEGATED_RESULT_RE.test(text)) return "t3_delegated_result";
  if (ROUTED_WORKER_RE.test(text)) return "routed_worker";
  if (T3_CONTEXT_HANDOFF_RE.test(text)) return "t3_context_handoff";
  if (T3_AGENT_MESSAGE_RE.test(text)) return "t3_agent_message";
  if (looksLikeDelegationBrief(text)) return "delegation_brief";
  return null;
}

export function isAgentAuthoredPrompt(text: string): boolean {
  return agentAuthoredEnvelope(text) !== null;
}

/**
 * Whether a stored evidence context was written by an agent. A context
 * handoff that still carries its final user message is not counted: before
 * handoffs were parsed, the whole prompt was stored as evidence, and the rule
 * may have come from that user message. Such a memory keeps its standing. A
 * handoff with no recoverable user message, for example one truncated before
 * it, is agent-written.
 */
export function isAgentAuthoredEvidenceContext(context: string): boolean {
  const envelope = agentAuthoredEnvelope(context);
  if (envelope === null) return false;
  return envelope !== "t3_context_handoff" || userAuthoredPortion(context) === null;
}

/**
 * Extract the final user message replayed by a T3 context handoff. Prefer the
 * renderer's blank-line delimiter. Older or transformed envelopes may retain
 * only the `User message:` line, which is safe only when it occurs once.
 */
export function userAuthoredPortion(text: string): string | null {
  if (agentAuthoredEnvelope(text) !== "t3_context_handoff") return null;

  const rendererDelimiter = /\r?\n\r?\nUser message:\r?\n/g;
  const delimiters = [...text.matchAll(rendererDelimiter)];
  if (delimiters.length === 1) {
    const delimiter = delimiters[0]!;
    const portion = text.slice(delimiter.index! + delimiter[0].length).trim();
    return portion.length > 0 ? portion : null;
  }
  if (delimiters.length > 1) return null;

  const lines = text.split(/\r?\n/);
  const markerIndexes = lines.flatMap((line, index) => line === "User message:" ? [index] : []);
  if (markerIndexes.length !== 1) return null;
  const portion = lines.slice(markerIndexes[0]! + 1).join("\n").trim();
  return portion.length > 0 ? portion : null;
}
