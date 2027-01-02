export type AgentAuthoredEnvelope =
  | "t3_delegated_result"
  | "routed_worker"
  | "t3_context_handoff"
  | "t3_note"
  | "t3_side_chat"
  | "t3_continuation"
  | "t3_guest_message"
  | "t3_agent_message"
  | "t3_pull_request_update"
  | "claude_loop"
  | "delegation_brief";

// T3 may truncate an inline result after any character. Match the stable
// transport prefix instead of validating optional titles, thread IDs, status,
// or result text.
//
// Every pattern below is tested against the prompt with leading whitespace
// and invisible format characters removed, so a stray non-breaking space,
// zero-width character or byte-order mark cannot hide an envelope.
const LEADING_INVISIBLE_RE = /^[\s\u200B-\u200D\u2060\uFEFF]+/;

// T3 has rendered delegated work in several forms. Notices about one task open
// with its id. Since December 2026 a finished task opens with its title and
// status instead, `Delegated task "Title" [completed] in child thread ...`, and
// the title is missing when the task has none. T3 collapses a title to one line
// but keeps its quotes, so the status bracket is what ends it. Requiring an id,
// that bracket or a fixed T3 sentence keeps a person's own sentence about
// delegated tasks capturable.
const T3_DELEGATED_RESULT_RE = new RegExp([
  /^Delegated task node:delegated-task:/,
  /^Delegated task (?:"[^\r\n]*" )?\[[a-z][a-z_-]*\](?: in child thread \S+)? \(\u2026/,
  /^Delegated task finished\. Read the result with task_status \{/,
  /^Delegated tasks finished\. Call task_status once per taskId in \[/,
].map((pattern) => pattern.source).join("|"));

const ROUTED_WORKER_RE = /^\[routed worker\]/;

const T3_CONTEXT_HANDOFF_RE = /^Context handoff \(/;

// After a restart or a Stop, T3 puts a note about lost work in front of the
// user's next message, or sends it alone.
const T3_NOTE_RE =
  /^Note: (?:(?:the T3 server restarted|the agent runtime process exited), and this background work was cancelled|Stop on this thread also stopped these delegated tasks)\b/;

// What a side chat begins with: what it is for, and what happened in the main thread. The message stands behind it.
const T3_SIDE_CHAT_RE = /^You are in a side chat beside the main thread\./;

// The text with which T3 goes on after a turn that was cut short. The same
// sentence comes back in session after session, so it would look confirmed.
const T3_CONTINUATION_RE = /^Continue where you left off\. Your last turn was cut short\b/;

const T3_GUEST_MESSAGE_RE = /^Message from guest [^\r\n]{1,200}, sent by the owner:/;

const T3_AGENT_MESSAGE_RE =
  /^\[T3 Code: (?:the agent in T3 thread "|scheduled task "|this message came through T3 Code's tools,)/;

// Checks, reviews and comments T3 posts for a pull request it watches, and its last word when it is merged or closed.
const T3_PULL_REQUEST_UPDATE_RE = new RegExp([
  /^Update on pull request #\d+ \([^\s)]+\), which T3 Code is watching for you:/,
  /^Pull request #\d+ \([^\s)]+\) was (?:merged into|closed without merging)\b[^\r\n]{0,300}, so T3 Code stopped watching it\./,
].map((pattern) => pattern.source).join("|"));

// What Claude Code asks by itself each time its `/loop` wakes up.
const CLAUDE_LOOP_RE = /^# Autonomous loop check\r?\n/;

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
  if (T3_NOTE_RE.test(text)) return "t3_note";
  if (T3_SIDE_CHAT_RE.test(text)) return "t3_side_chat";
  if (T3_CONTINUATION_RE.test(text)) return "t3_continuation";
  if (T3_GUEST_MESSAGE_RE.test(text)) return "t3_guest_message";
  if (T3_AGENT_MESSAGE_RE.test(text)) return "t3_agent_message";
  if (T3_PULL_REQUEST_UPDATE_RE.test(text)) return "t3_pull_request_update";
  if (CLAUDE_LOOP_RE.test(text)) return "claude_loop";
  if (looksLikeDelegationBrief(text)) return "delegation_brief";
  return null;
}

export function isAgentAuthoredPrompt(text: string): boolean {
  return agentAuthoredEnvelope(text) !== null;
}

/** Envelopes that stand in front of the user's own message instead of replacing it. */
export function carriesUserMessage(envelope: AgentAuthoredEnvelope | null): boolean {
  return envelope === "t3_context_handoff" || envelope === "t3_note" || envelope === "t3_side_chat";
}

/**
 * A transport envelope only an agent or tool produces. The delegation-brief
 * heuristic is excluded: it is a judgement about wording, good enough to skip
 * one capture but not to disown a rule that is already stored.
 */
export function hasAgentTransportEnvelope(text: string): boolean {
  const envelope = agentAuthoredEnvelope(text);
  return envelope !== null && envelope !== "delegation_brief";
}

/**
 * Every text that follows a `User message:` separator in a context handoff or
 * behind a note, one entry per separator. Empty when the text is neither or
 * carries no separator, for example because it was truncated before the user
 * message.
 */
export function handoffUserMessages(text: string): string[] {
  if (!carriesUserMessage(agentAuthoredEnvelope(text))) return [];
  const delimiters = [...text.matchAll(/\r?\n\r?\nUser message:\r?\n/g)];
  if (delimiters.length > 0) {
    return delimiters.map((delimiter) => text.slice(delimiter.index! + delimiter[0].length).trim());
  }
  const lines = text.split(/\r?\n/);
  return lines.flatMap((line, index) =>
    line === "User message:" ? [lines.slice(index + 1).join("\n").trim()] : []);
}

/**
 * Extract the final user message behind a T3 context handoff, note or side-chat text. Prefer the
 * renderer's blank-line delimiter. Older or transformed envelopes may retain
 * only the `User message:` line, which is safe only when it occurs once.
 */
export function userAuthoredPortion(text: string): string | null {
  if (!carriesUserMessage(agentAuthoredEnvelope(text))) return null;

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
