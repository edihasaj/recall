// T3 Code writes two things behind a message: what the user attached to it, such as another thread, and the sentences of
// the agent that he marked to speak about them. He typed none of it, only the remark that he can give with a mark.

const ATTACHED = /\s*<(t3_context|assistant_citations)(?: [^>\n]*)?>\n[\s\S]*?\n<\/\1>/g;
const MARKS = /<assistant_citations>\n[^\n]*\n(\[\n[\s\S]*?\n\])\n<\/assistant_citations>/;
const PLACE_OF_A_MARK = /\[(assistant-quote-\d+)\] ?/g;

interface Mark {
  id?: unknown;
  citation?: { text?: unknown; comment?: unknown };
}

function marksIn(message: string): Mark[] {
  try {
    return JSON.parse(MARKS.exec(message)?.[1] ?? "[]") as Mark[];
  } catch {
    return [];
  }
}

/** The message as he typed it. A remark stands at the place of its mark. */
export function typedPart(message: string): string {
  const marks = new Map(marksIn(message).map(({ id, citation }) => [id, citation?.comment]));
  const typed = message.replace(ATTACHED, "");
  if (marks.size === 0) return typed;
  return typed.replace(PLACE_OF_A_MARK, (place, id) => (marks.has(id) ? String(marks.get(id) ?? "") : place)).trim();
}

/** What he marked. "From now on, yes" is about that, and not about the end of what the agent wrote last. */
export function markedIn(message: string): string | null {
  return marksIn(message).flatMap(({ citation }) => (typeof citation?.text === "string" ? [citation.text] : [])).join("\n\n") || null;
}

const REQUEST = "<user_request>\n";
const REQUEST_ENDS = "\n</user_request>";
const INSTRUCTIONS = "<t3_code_instructions>\n";
const INSTRUCTIONS_END = "\n</t3_code_instructions>\n\n";

/**
 * The message without the instructions of T3 Code. An agent that has no other place for them gets them in the first
 * message, in front of the request or behind it, and right behind the last tag stands more of T3 Code. His own words are
 * between the tags of the request.
 */
export function withoutInstructions(message: string): string {
  const text = message.trimStart();
  const isBehind = text.startsWith(INSTRUCTIONS);
  const from = isBehind ? text.indexOf(INSTRUCTIONS_END + REQUEST) + INSTRUCTIONS_END.length : 0;
  const to = text.lastIndexOf(isBehind ? REQUEST_ENDS : `${REQUEST_ENDS}\n\n${INSTRUCTIONS}`);
  const start = from + REQUEST.length;
  return text.startsWith(REQUEST, from) && to >= start - 1 ? text.slice(start, Math.max(start, to)) : message;
}
