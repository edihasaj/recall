import { processCorrection } from "../capture/correction.js";
import { forOwnModel } from "../capture/own-capture.js";
import { initDb, type RecallDb } from "../db/client.js";
import { profileOf } from "../llm/check-command.js";
import { createActivityEvent } from "../models/activity.js";
import { redactTypedMessage } from "../security/redaction.js";
import { resolveHookSource, resolveRepo } from "./hook-shared.js";
import type { CardAnswer, HookResult, HookRuntimeOptions, ToolHookInput } from "./hook-types.js";
import { atMost } from "./last-answer.js";

/** What he answered, from what the tool gives back: `{ questions: [{ question, options: [{ label, description }] }], answers: { question: label } }`. */
export function answersOnCard(response: unknown): CardAnswer[] {
  const { questions, answers } = Object(response) as { questions?: unknown; answers?: Record<string, unknown> | null };
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((one) => {
    const { question, options } = Object(one) as { question?: unknown; options?: unknown };
    return typeof question === "string" ? answerOnCard(question, options, answers?.[question]) ?? [] : [];
  });
}

/** What Antigravity writes for a question that he left open. */
const LEFT_OPEN = "User Skipped";

/**
 * What he answered on a card of Antigravity: it gives back one text, "A1: Blue, and keep it\nA2: User Skipped". His own
 * words can hold lines too, so each answer ends where the next number in turn begins.
 */
export function answersInText(args: unknown, result: unknown): CardAnswer[] {
  const { questions } = Object(args) as { questions?: unknown };
  if (!Array.isArray(questions) || typeof result !== "string") return [];
  const answers: CardAnswer[] = [];
  let rest = `\n${result}`;
  for (const [at, one] of questions.entries()) {
    const start = rest.indexOf(`\nA${at + 1}: `);
    if (start < 0) break;
    rest = rest.slice(start + `\nA${at + 1}: `.length);
    const end = at + 1 < questions.length ? rest.indexOf(`\nA${at + 2}: `) : -1;
    const text = end < 0 ? rest : rest.slice(0, end);
    const { question, options } = Object(one) as { question?: unknown; options?: unknown };
    const answer = typeof question === "string" && text.trim() !== LEFT_OPEN ? answerOnCard(question, options, text) : null;
    if (answer) answers.push(answer);
  }
  return answers;
}

/** One answer with what the card asked. A way is a mere text on some cards. Null when he answered nothing. */
export function answerOnCard(question: string, options: unknown, text: unknown): CardAnswer | null {
  if (typeof text !== "string" || !text.trim()) return null;
  const ways = (Array.isArray(options) ? options : []).map((way) => {
    const { label, description } = typeof way === "string" ? { label: way } : Object(way) as { label?: unknown; description?: unknown };
    return [label, description].filter((part): part is string => typeof part === "string" && part !== "");
  });
  // What an agent asks stands at the end of what it writes, so here too.
  const asked = [...ways.map((way) => `- ${way.join(": ")}`), question].join("\n");
  const answer = withoutAdvice(text);
  return { asked: atMost(withoutAdvice(asked)), text: answer, picked: isPicked(answer, ways.map(([label = ""]) => withoutAdvice(label))) };
}

/** Whether his answer is made of nothing but the ways that the card offers. Between several picks stand commas. */
function isPicked(answer: string, labels: readonly string[]): boolean {
  const longestFirst = [...labels].sort((a, b) => b.length - a.length);
  return longestFirst.reduce((rest, label) => rest.replace(label, ""), answer).replace(/[\s,]/g, "") === "";
}

/** Behind a way the agent writes that it recommends it. That is no part of what he picks. */
const withoutAdvice = (text: string): string => text.replace(/ ?\(recommended\)/gi, "");

/** His answers on a card go to a model of his own, like a message that he types. Nobody else gets them, and what the card asked is not kept. */
export async function handleCard(given: ToolHookInput, opts: HookRuntimeOptions = {}): Promise<HookResult> {
  const db = opts.db ?? initDb();
  const sessionId = given.session_id?.trim() || "hook";
  const repo = resolveRepo(given.repo, given.repo_path);
  const answers = given.automated !== true && isHis(db, sessionId) ? given.answers ?? [] : [];
  for (const { asked, text, picked } of answers) {
    const forModel = forOwnModel(redactTypedMessage(text), () => asked);
    if (!forModel) continue;
    const { pendingTaskId, reason_code } = await processCorrection(db, forModel.text, {
      sessionId, repo: repo ?? undefined, agent: given.agent, profile: profileOf(given.transcript_path), typed: given.typed === true, agent_said: forModel.agent_said, picked,
    });
    createActivityEvent(db, {
      session_id: sessionId,
      repo,
      path: null,
      source: resolveHookSource(opts.source, given.agent),
      event_type: "session_event",
      request: { client: given.agent ?? "hook", name: "question_answered", repo_path: given.repo_path ?? null, ...(given.typed === true ? { typed: true } : {}), ...(picked ? { picked } : {}) },
      result: {
        text: forModel.text,
        submitted_at: new Date().toISOString(),
        ...(pendingTaskId ? { reason_code, pending_task_id: pendingTaskId } : { capture_skipped: reason_code }),
      },
    });
  }
  return { event: "tool_invoked", session_id: sessionId, repo, recent_tool_calls: [], transport: "direct" };
}

/**
 * An agent that hands work to another one can answer its cards too. So a person has to have begun the session, or to have
 * typed last in it. In between is not enough: then an agent has begun it and goes on with it.
 */
function isHis(db: RecallDb, sessionId: string): boolean {
  const prompts = (db.$client.prepare(
    `SELECT json_extract(result, '$.capture_skipped') AS skipped FROM activity_events
     WHERE session_id = ? AND json_extract(request, '$.name') = 'prompt_submitted' ORDER BY created_at, rowid`,
  ).all(sessionId) as Array<{ skipped: string | null }>)
    // In Codex an answer arrives as a message. It does not say who gave it.
    .filter(({ skipped }) => skipped !== "card_answer");
  return [prompts[0], prompts.at(-1)].some((prompt) => prompt && !NOT_HIS.has(prompt.skipped ?? ""));
}

const NOT_HIS = new Set(["automated", "agent_authored", "not_user_text"]);
