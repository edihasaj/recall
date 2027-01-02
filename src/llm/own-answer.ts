/** What a model of one's own answered, without what it thought. Many local servers hand over both in one text. */

export const CLOSING_MARK = "</think>";

/**
 * Some chat templates put the opening think mark into the prompt, so the answer
 * holds only the closing one. Cut up to the last closing mark then. A closing
 * mark that sits inside prose after an opening mark is left alone.
 */
export function ownAnswerText(content: string, jsonOutput = false): string {
  if (jsonOutput) return findJson(content)?.json ?? behindTheThoughts(content);
  const closing = content.lastIndexOf(CLOSING_MARK);
  const opening = content.indexOf("<think>");
  if (closing >= 0 && (opening < 0 || content.trimStart().startsWith("<think>"))) {
    return content.slice(closing + CLOSING_MARK.length).trim();
  }
  return content.trim();
}

/**
 * Whether the JSON is there and can be no draft, for an answer that was cut off somewhere. The mark before it can be one
 * that the thoughts quote, so it has to stand first. Words behind a later mark can be the beginning of the real answer.
 */
export function holdsFinishedJson(content: string, thoughtsApart: boolean): boolean {
  const found = findJson(content);
  return found !== null && found.nothingBehind && (thoughtsApart || found.standsFirst);
}

/** Whether a thought stands before the answer. A mark that the answer quotes ends none, and between two marks can be nothing. */
export const beginsWithThought = (content: string): boolean =>
  content.slice(0, stretchesOf(content).at(-1)!.start).replace(/<\/?think>/g, "").trim() !== "";

/** The objects between two marks. A model can think, answer, and quote the mark in a remark behind its answer. */
interface Stretch {
  start: number;
  objects: Array<{ start: number; end: number }>;
}

/**
 * The one JSON object that is the answer: behind the last thought, whatever stands around it. When nothing comes
 * behind the last mark, it is an object that a stretch begins with, because a thought does not begin that way.
 * Of two objects nobody can say which one is meant.
 */
function findJson(content: string): { json: string; standsFirst: boolean; nothingBehind: boolean } | null {
  const stretches = stretchesOf(content);
  const stretch = [...stretches].reverse().find(({ objects }) => objects.length > 0);
  const [object, another] = stretch?.objects ?? [];
  if (!stretch || !object || another) return null;
  const standsFirst = /^\s*(```\w*\s*)?$/.test(content.slice(stretch.start, object.start));
  if (stretch !== stretches.at(-1) && !standsFirst) return null;
  const later = stretches[stretches.indexOf(stretch) + 1];
  const nothingBehind = !later || content.slice(later.start).replaceAll(CLOSING_MARK, "").trim() === "";
  return { json: content.slice(object.start, object.end), standsFirst, nothingBehind };
}

function behindTheThoughts(content: string): string {
  return content.slice(stretchesOf(content).at(-1)!.start).trim();
}

/** A saved rule can quote the mark, so one inside an object ends no thought. */
function stretchesOf(content: string): Stretch[] {
  const stretches: Stretch[] = [{ start: 0, objects: [] }];
  const next = /\{|<\/think>/g;
  let unclear = false;
  for (let found = next.exec(content); found; found = next.exec(content)) {
    if (found[0] === CLOSING_MARK) {
      stretches.push({ start: next.lastIndex, objects: [] });
      unclear = false;
      continue;
    }
    if (unclear) continue;
    const end = endOfBraces(content, found.index);
    const text = end === null ? "" : content.slice(found.index, end);
    if (end === null || (!isJson(text) && text.includes(CLOSING_MARK))) {
      // Up to the next mark, a whole object cannot be told from a part of one.
      unclear = true;
      continue;
    }
    if (isJson(text)) stretches.at(-1)!.objects.push({ start: found.index, end });
    next.lastIndex = end;
  }
  return stretches;
}

/** Behind the } that belongs to the { at this place. What stands inside a string counts for nothing. */
function endOfBraces(text: string, start: number): number | null {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i += 1) {
    if (quoted && text[i] === "\\") i += 1;
    else if (text[i] === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && (depth -= 1) === 0) return i + 1;
    else if (text.startsWith(CLOSING_MARK, i)) return null;
  }
  return null;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
