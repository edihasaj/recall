import { withoutInstructions } from "../capture/attached.js";
import { noteReadUntil, readConversation, readUntilIn, type Conversation } from "./antigravity-file.js";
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
  const readUntil = readUntilIn(session.session_id);
  const conversation = readConversation(event.transcriptPath, readUntil);
  const messages = newMessages(event, conversation, readUntil === null);
  const needsList = conversation?.hasList !== true
    && (event.invocationNum === 0 || messages.length > 0 || conversation?.isShortened === true);
  const notes: string[] = [];
  // Without the file nobody can tell whether the list stands in the conversation. Then it is given only once.
  if (needsList) await attempt("list", async () => notes.push(...await theList(session, conversation ? "startup" : "resume", options)));
  if (messages.length > 0) {
    await attempt("message", async () => {
      const matches = await onMessages(messages, event, session, options);
      if (!options.silentOnMessages) notes.push(...matches);
    });
  }
  // Not before: when Antigravity ends this program, because it takes too long, the next call brings the message again.
  const last = conversation?.last;
  if (last && last.at !== readUntil) await attempt("mark", async () => noteReadUntil(session.session_id, last.at));
  return notes;
}

/** What he has typed since the call before, the oldest first. */
function newMessages(event: AntigravityEvent, conversation: Conversation | null, isUnknown: boolean): string[] {
  const beginsTurn = event.invocationNum === 0;
  const last = conversation?.last;
  // All that stands in a conversation from before Recall was there is old, apart from the message that begins this turn.
  const fresh = last && !isUnknown ? conversation.fresh : beginsTurn ? [last ?? { at: "", text: "" }] : [];
  return fresh
    .map((message) => (message.at === (last?.at ?? "") ? event.lastUserInput || message.text : message.text))
    .map((text) => withoutInstructions(text).trim())
    .filter((text) => text !== "" && !COMMAND_ALONE.test(text));
}

/** Hands them to Recall, and gives back what it has to say to them. */
async function onMessages(messages: readonly string[], event: AntigravityEvent, session: Session, options: Options): Promise<string[]> {
  const { executePromptHook } = await import("./hook-client.js");
  const { formatInjectionContext } = await import("./session-hooks.js");
  const writer = await whoWrites();
  const notes: string[] = [];
  for (const text of messages) {
    const { injection } = await executePromptHook({ ...session, text, transcript_path: event.transcriptPath, ...writer }, options);
    if (injection) notes.push(formatInjectionContext(injection));
  }
  return notes;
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

/** A fault in one part costs neither the others nor the turn of the agent. */
async function attempt(part: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    logHookError(`antigravity ${part}`, error);
  }
}
