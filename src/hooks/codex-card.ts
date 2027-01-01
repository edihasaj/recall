import type { CardAnswer } from "./hook-types.js";
import { lastBytesOf } from "./last-answer.js";
import { answerOnCard } from "./question-card.js";

// A card in Codex gives its answers back as a message: each question once more, and below it what the user answered. Read
// as a message, the questions of the agent become his words. Of 14 lines from four real cards none was right.

const TOOL = "request_user_input";
const CARD_TOOLS = new Set([TOOL, `${TOOL}_async`]);
/** The agent can go on working for hours before he answers. In real sessions up to 18 MB stood between the two. */
const MOST_BYTES = 64 * 1024 * 1024;

interface CardQuestion {
  question: string;
  options: unknown;
}

/** What he answered, when this message is a card of this session. Null when it is a message like any other. */
export function codexCardAnswers(transcriptPath: unknown, message: string): CardAnswer[] | null {
  if (typeof transcriptPath !== "string" || !transcriptPath.endsWith(".jsonl") || !message.includes("\n")) return null;
  for (const line of cardLines(lastBytesOf(transcriptPath, MOST_BYTES))) {
    const questions = questionsIn(line);
    const answers = questions && answersTo(questions, message);
    if (answers) return questions.flatMap(({ question, options }, at) => answerOnCard(question, options, answers[at]) ?? []);
  }
  return null;
}

/** The lines that name the tool, the last one first. Only these become a text, because the rest is long. */
function* cardLines(file: Buffer): Generator<string> {
  for (let at = file.lastIndexOf(TOOL); at >= 0;) {
    const start = file.lastIndexOf("\n", at) + 1;
    const end = file.indexOf("\n", at);
    yield file.toString("utf-8", start, end < 0 ? file.length : end);
    at = start > 0 ? file.lastIndexOf(TOOL, start - 1) : -1;
  }
}

function questionsIn(line: string): CardQuestion[] | null {
  const { payload } = parsed(line) as { payload?: { type?: unknown; name?: unknown; arguments?: unknown } };
  if (payload?.type !== "function_call" || !CARD_TOOLS.has(String(payload.name))) return null;
  const { questions } = parsed(payload.arguments) as { questions?: unknown };
  if (!Array.isArray(questions)) return null;
  const read = questions.map((one) => {
    const { title, question, options } = Object(one) as { title?: unknown; question?: unknown; options?: unknown };
    return { question: String(title ?? question ?? "").trim(), options };
  });
  return read.length > 0 && read.every(({ question }) => question) ? read : null;
}

/** The line can still be on its way into the file, and the one at the start is cut off. */
function parsed(text: unknown): object {
  try {
    return Object(typeof text === "string" ? JSON.parse(text) : text);
  } catch {
    return {};
  }
}

/** `<question>\n<answer>` for each, with a blank line between them. An answer can have blank lines too, so the next question has to follow. */
function answersTo(questions: readonly CardQuestion[], message: string): string[] | null {
  const [{ question } = { question: "" }, ...others] = questions;
  if (!message.startsWith(`${question}\n`)) return null;
  const rest = message.slice(question.length + 1);
  if (others.length === 0) return [rest];
  for (let end = rest.indexOf("\n\n"); end >= 0; end = rest.indexOf("\n\n", end + 1)) {
    const answers = answersTo(others, rest.slice(end + 2));
    if (answers) return [rest.slice(0, end), ...answers];
  }
  return null;
}
