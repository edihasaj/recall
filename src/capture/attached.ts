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

const REQUEST = "<user_request>";
const REQUEST_ENDS = "</user_request>";
const INSTRUCTIONS = "<t3_code_instructions>";
const INSTRUCTIONS_END = "</t3_code_instructions>";

/**
 * The message without the instructions of T3 Code. An agent that has no other place for them gets them in the first
 * message, in front of the request or behind it, and right behind the last tag stands more of T3 Code. His own words are
 * between the tags of the request. He can have pasted such tags himself, so the last end that fits counts.
 */
export function withoutInstructions(message: string): string {
  const text = message.trimStart();
  const isInFront = text.startsWith(INSTRUCTIONS);
  const request = isInFront ? behind(text, text.indexOf(INSTRUCTIONS_END), INSTRUCTIONS_END) : text;
  if (!request.startsWith(REQUEST)) return message;
  for (let end = request.lastIndexOf(REQUEST_ENDS); end > 0; end = request.lastIndexOf(REQUEST_ENDS, end - 1)) {
    if (isInFront || behind(request, end, REQUEST_ENDS).startsWith(INSTRUCTIONS)) {
      return request.slice(REQUEST.length, end).replace(/^\n/, "").replace(/\n$/, "");
    }
  }
  return message;
}

/** What stands behind the tag at this place. Nothing when the tag is not there. */
const behind = (text: string, at: number, tag: string): string => (at < 0 ? "" : text.slice(at + tag.length).trimStart());
