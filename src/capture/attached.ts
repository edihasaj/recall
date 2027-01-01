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
