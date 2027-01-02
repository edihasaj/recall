import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach } from "vitest";
import { initStandaloneDb, type RecallDb } from "../../src/db/client.js";

// A small stand-in for an own model server on 127.0.0.1, plus a fresh store.
// Tests use it instead of any real server and never touch ~/.recall.

export const OWN_ENV = [
  "RECALL_OWN_LLM_URL", "RECALL_OWN_LLM_MODEL", "RECALL_OWN_LLM_KEY", "RECALL_OWN_LLM_KEY_FILE",
  "RECALL_OWN_LLM_BODY", "RECALL_OWN_LLM_ANSWER_START",
] as const;

export interface StubRequest {
  url: string;
  body: Record<string, unknown>;
}

export type StubAnswer = { status: number; json: unknown };

export interface OwnStub {
  url: string;
  /** Every question but the one about secrets, which comes first for some messages, and the second look. */
  requests: StubRequest[];
  aboutSecrets: StubRequest[];
  /** The same question once more, because the first answer was empty. */
  secondLooks: StubRequest[];
  /** Whether the message changes something that he said before. Asked when a line of the list is near. */
  aboutChanges: StubRequest[];
  /** Whether he decided the lines that were found after an answer of a few words. */
  aboutDecisions: StubRequest[];
  /** In which of his messages he has said what an agent reports. */
  aboutHisWords: StubRequest[];
  /** Whether each line that was found still holds when the work is done. */
  aboutLasting: StubRequest[];
  /** Whether each note about finished work is finished by the text itself. */
  aboutFinished: StubRequest[];
  /** Whether each line says what he said, and what none of them says. */
  proofread: StubRequest[];
  /** In which form he wants what he got, when nothing that lasts was found. First at once, and then with a thought. */
  aboutTaste: StubRequest[];
  /** What it answers to the question about secrets: always the same, or by the question. */
  named: unknown;
  /** What it answers to the question about changes. */
  changed: unknown;
  /** What it answers to the question about decisions. */
  decided: unknown;
  /** What it answers to the question about his messages. A text is an answer that was cut off. */
  said: unknown;
  /** What it answers to the question whether the lines still hold. */
  lasting: unknown;
  /** What it answers to the question whether the notes are finished. */
  finished: unknown;
  /** What it answers when it proofreads the lines: always the same, or one after the other. A number is the status with which it refuses. */
  corrected: unknown;
  /** What it answers to the question about his taste: always the same, or one after the other. */
  taste: unknown;
  /** What it thought before these two. */
  thoughts: string;
  respond: (answer: (req: StubRequest) => StubAnswer) => void;
  close: () => Promise<void>;
}

const OK_EMPTY_RULES: StubAnswer = {
  status: 200,
  json: { choices: [{ message: { content: '{"rules":[]}' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
};

export async function startOwnStub(): Promise<OwnStub> {
  let answer: (req: StubRequest) => StubAnswer = () => OK_EMPTY_RULES;
  const requests: StubRequest[] = [];
  const aboutSecrets: StubRequest[] = [];
  const secondLooks: StubRequest[] = [];
  const aboutChanges: StubRequest[] = [];
  const aboutDecisions: StubRequest[] = [];
  const aboutHisWords: StubRequest[] = [];
  const aboutLasting: StubRequest[] = [];
  const aboutFinished: StubRequest[] = [];
  const proofread: StubRequest[] = [];
  const aboutTaste: StubRequest[] = [];
  const stub = {
    requests, aboutSecrets, secondLooks, aboutChanges, aboutDecisions, aboutHisWords, aboutLasting, aboutFinished, proofread, aboutTaste,
    named: { secrets: [] } as unknown, changed: { changed: [] } as unknown, decided: { decided: Array(9).fill(true) } as unknown, said: { notes: [] } as unknown,
    lasting: { notes: [] } as unknown, finished: { notes: [1, 2].map((note) => ({ note, verdict: "done" })) } as unknown,
    corrected: { notes: [], left_out: [] } as unknown, taste: { kind: "other" } as unknown, thoughts: "He says",
  };
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const request = { url: req.url ?? "", body: raw ? JSON.parse(raw) as Record<string, unknown> : {} };
      const named = (): unknown => (typeof stub.named === "function" ? stub.named((request.body.messages as Array<{ content: string }>)[1]!.content) : stub.named);
      // Each question beyond the first one has words of its own.
      const others: Array<{ words: string; kept: StubRequest[]; says?: () => unknown }> = [
        { words: "You guard a notebook.", kept: aboutSecrets, says: named },
        { words: "You keep the notebook of a user", kept: aboutChanges, says: () => stub.changed },
        { words: "You check the notebook of a user", kept: aboutDecisions, says: () => stub.decided },
        { words: "Only what he himself has said goes into it.", kept: aboutHisWords, says: () => stub.said },
        { words: "You keep the page that an agent reads", kept: aboutLasting, says: () => stub.lasting },
        { words: "Check each note against the whole text.", kept: aboutFinished, says: () => stub.finished },
        { words: "You proofread the notes of an agent", kept: proofread, says: () => (Array.isArray(stub.corrected) ? stub.corrected[proofread.length - 1] : stub.corrected) },
        { words: "You know the taste of a user.", kept: aboutTaste, says: () => (Array.isArray(stub.taste) ? stub.taste[aboutTaste.length - 1] : stub.taste) },
        { words: "A first reader found nothing in this prompt.", kept: secondLooks },
      ];
      const other = others.find(({ words }) => raw.includes(words));
      (other?.kept ?? requests).push(request);
      const fixed = other?.says?.() ?? null;
      const cut = typeof fixed === "string" ? { message: { content: fixed }, finish_reason: "length" } : null;
      const reasoning = other?.kept === proofread || other?.kept === aboutTaste ? stub.thoughts : undefined;
      const { status, json } = typeof fixed === "number" ? { status: fixed, json: {} }
        : fixed ? { status: 200, json: { choices: [cut ?? { message: { content: JSON.stringify(fixed), reasoning } }] } } : answer(request);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return Object.assign(stub, {
    url: `http://127.0.0.1:${address.port}/v1`,
    respond: (next: typeof answer) => { answer = next; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
}

export function freshOwnStore(): RecallDb {
  const dir = mkdtempSync(join(tmpdir(), "recall-own-retry-"));
  return initStandaloneDb(join(dir, "own.db"));
}

export function useOwnEnv(url: string): void {
  for (const key of OWN_ENV) delete process.env[key];
  process.env.RECALL_OWN_LLM_URL = url;
  process.env.RECALL_OWN_LLM_MODEL = "my-model";
}

/** Puts the settings of the process back after each test of a file. */
export function keepEnv(): void {
  const before = { ...process.env };
  afterEach(() => { process.env = { ...before }; });
}

export function clearOwnEnv(): void {
  for (const key of OWN_ENV) delete process.env[key];
}

export const OK_ANSWER: StubAnswer = OK_EMPTY_RULES;
