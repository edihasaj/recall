import { withoutInstructions } from "../capture/attached.js";
import { isGivenAtStart } from "../compiler/list-heading.js";
import { note, notedAbout, readConversation, untilNow, type Conversation, type TypedMessage } from "./antigravity-file.js";
import { logHookError } from "./hook-errors.js";
import type { HookExecutionOptions } from "./hook-types.js";
import { lastAnswerIn } from "./last-answer.js";

// The hooks of Google Antigravity, for its command line, its apps, and editors and T3 Code that start `agy acp`. It knows
// no hook for a message. It has one before each call of its model, and that one also stands for the start of a session.
// Most of these calls bring nothing new, so the rest of Recall is loaded only when one does.

const AGENT = "antigravity";
/** With this tool it shows a card of questions. */
const CARD = "ask_question";
/** Why a turn ended that the agent itself brought to its end. */
const ENDED_BY_ITSELF = "NO_TOOL_CALL";
const MOST_OF_AN_ANSWER = 20_000;
/** So long a message that Recall could not take is tried again before each call of the model. */
const TRY_AGAIN_FOR_MS = 10 * 60_000;
/** "/compact" and the like are for the program. Claude Code and Codex do not pass them on, but this one does. */
const COMMAND_ALONE = /^\/[\w:-]+$/;

/** What Antigravity writes to a hook, see https://antigravity.google/docs/hooks */
export interface AntigravityEvent {
  hookEventName?: string;
  conversationId?: string;
  /** Another one than `conversationId` in a subagent. */
  rootConversationId?: string;
  transcriptPath?: string;
  cwd?: string;
  workspacePaths?: string[];
  lastUserInput?: string;
  /** Counts the calls of the model in this turn, from 0. */
  invocationNum?: number;
  toolCall?: { name?: string; args?: unknown };
  result?: string;
  terminationReason?: string;
}

export interface AntigravityAnswer {
  injectSteps?: { systemMessage: { systemMessage: string } }[];
}

interface Session {
  agent: string;
  session_id: string;
  repo_path?: string;
}

interface Options extends HookExecutionOptions {
  /** Messages are read as always, but what matches them is not given to the agent. */
  silentOnMessages?: boolean;
}

/** What Recall answers to one hook. Nothing for most of them. */
export async function answerAntigravity(event: AntigravityEvent, options: Options = {}): Promise<AntigravityAnswer> {
  const session_id = event.conversationId ?? "";
  // It becomes the name of a file.
  if (!/^[\w-]{1,128}$/.test(session_id)) return {};
  // What a subagent reads was written by an agent.
  if (event.rootConversationId && event.rootConversationId !== session_id) return {};
  const session: Session = { agent: AGENT, session_id, repo_path: event.cwd || event.workspacePaths?.[0] };

  if (event.hookEventName === "PreInvocation") {
    const notes = await beforeCall(event, session, options);
    return notes.length > 0 ? { injectSteps: notes.map((note) => ({ systemMessage: { systemMessage: note } })) } : {};
  }
  if (event.hookEventName === "PostToolUse" && event.toolCall?.name === CARD) await afterCard(event, session, options);
  if (event.hookEventName === "Stop" && (event.terminationReason ?? ENDED_BY_ITSELF) === ENDED_BY_ITSELF) await afterTurn(event, session, options);
  return {};
}

async function beforeCall(event: AntigravityEvent, session: Session, options: Options): Promise<string[]> {
  const { readUntil, givenAt } = notedAbout(session.session_id);
  const conversation = readConversation(event.transcriptPath, readUntil);
  const messages = newMessages(event, conversation, readUntil === null);
  const noted = { readUntil: conversation?.last?.at ?? (event.invocationNum === 0 ? untilNow() : readUntil), givenAt };
  const notes: string[] = [];

  const summaryAt = conversation?.summaryAt ?? "";
  const needsList = conversation?.hasList !== true && givenAt !== summaryAt
    && (event.invocationNum === 0 || messages.length > 0 || conversation?.isShortened === true);
  // Without the file nobody can tell whether the list stands in the conversation. Then it is given only once.
  const list = needsList ? await attempt("list", () => theList(session, conversation ? "startup" : "resume", options)) : null;
  if (list) notes.push(...list);
  // The few lines that come when the list is switched off have no heading by which they could be found again.
  if (list && list.length > 0 && !list.some(isGivenAtStart)) noted.givenAt = summaryAt;

  for (const message of messages) {
    const matches = await attempt("message", () => onMessage(message.text, event, session, options));
    if (matches) notes.push(...matches);
    else if (isYoung(message)) {
      // The next call of the model brings this one again, and all behind it.
      noted.readUntil = rightBefore(message);
      break;
    }
  }
  // Not before: when Antigravity ends this program, because it takes too long, the next call brings the message again.
  if (noted.readUntil !== readUntil || noted.givenAt !== givenAt) await attempt("mark", async () => note(session.session_id, noted));
  return notes;
}

/** What he has typed since the call before, the oldest first. */
function newMessages(event: AntigravityEvent, conversation: Conversation | null, isUnknown: boolean): TypedMessage[] {
  const beginsTurn = event.invocationNum === 0;
  const last = conversation?.last;
  // All that stands in a conversation from before Recall was there is old, apart from the message that begins this turn.
  const fresh = last && !isUnknown ? conversation.fresh : beginsTurn ? [last ?? { at: "", text: "" }] : [];
  return fresh
    .map(({ at, text }) => ({ at, text: withoutInstructions(at === (last?.at ?? "") ? event.lastUserInput || text : text).trim() }))
    .filter(({ text }) => text !== "" && !COMMAND_ALONE.test(text));
}

const isYoung = ({ at }: TypedMessage): boolean => Date.now() - Date.parse(at.split(" ")[0]!) < TRY_AGAIN_FOR_MS;
/** A little less than the place of this message, and more than that of the one before. */
const rightBefore = ({ at }: TypedMessage): string => at.slice(0, -1);

/** Hands a message to Recall, and gives back what it has to say to it. */
async function onMessage(text: string, event: AntigravityEvent, session: Session, options: Options): Promise<string[]> {
  const { executePromptHook } = await import("./hook-client.js");
  const { formatInjectionContext } = await import("./session-hooks.js");
  const silent = options.silentOnMessages === true;
  const { injection } = await executePromptHook({
    ...session, text, transcript_path: event.transcriptPath, ...await whoWrites(), ...(silent ? { silent } : {}),
  }, options);
  return injection && !silent ? [formatInjectionContext(injection)] : [];
}

async function theList(session: Session, source: "startup" | "resume", options: Options): Promise<string[]> {
  const { executeSessionListHook, executeSessionStartHook } = await import("./hook-client.js");
  const { formatSessionStartContext } = await import("./session-hooks.js");
  const { SESSION_LIST_MAX_PARTS } = await import("../compiler/session-list.js");
  const first = formatSessionStartContext(await executeSessionStartHook({ ...session, source }, options));
  const others = await Promise.all(Array.from({ length: SESSION_LIST_MAX_PARTS - 1 }, (_, at) =>
    executeSessionListHook({ ...session, source, part: at + 2 }, options)));
  return [first, ...others.map(({ text }) => text ?? "")].filter(Boolean);
}

/** His answers on a card are his words, and no message brings them. */
async function afterCard(event: AntigravityEvent, session: Session, options: Options): Promise<void> {
  await attempt("card", async () => {
    const { answersInText } = await import("./question-card.js");
    const answers = answersInText(event.toolCall?.args, event.result);
    if (answers.length === 0) return;
    const { executeToolHook } = await import("./hook-client.js");
    const { QUESTION_CARD } = await import("./hook-types.js");
    await executeToolHook({ ...session, name: QUESTION_CARD, exit_code: 0, answers, transcript_path: event.transcriptPath, ...await whoWrites() }, options);
  });
}

async function afterTurn(event: AntigravityEvent, session: Session, options: Options): Promise<void> {
  await attempt("turn", async () => {
    const { executeSessionEndHook } = await import("./hook-client.js");
    const said = lastAnswerIn(event.transcriptPath, true, MOST_OF_AN_ANSWER);
    await executeSessionEndHook({ ...session, ...(said ? { last_assistant_turn: said } : {}) }, options);
  });
}

async function whoWrites(): Promise<{ automated?: true; typed?: true }> {
  const { antigravityPromptWriter, writtenBy } = await import("./prompt-writer.js");
  return writtenBy(antigravityPromptWriter());
}

/** A fault in one part costs neither the others nor the turn of the agent. Null after one. */
async function attempt<T>(part: string, work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    logHookError(`antigravity ${part}`, error);
    return null;
  }
}
