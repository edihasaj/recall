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
  /** What it answers to the question about secrets: always the same, or by the question. */
  named: unknown;
  /** What it answers to the question about changes. */
  changed: unknown;
  /** What it answers to the question about decisions. */
  decided: unknown;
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
  const stub = {
    requests, aboutSecrets, secondLooks, aboutChanges, aboutDecisions,
    named: { secrets: [] } as unknown, changed: { changed: [] } as unknown, decided: { decided: Array(9).fill(true) } as unknown,
  };
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const request = { url: req.url ?? "", body: raw ? JSON.parse(raw) as Record<string, unknown> : {} };
      const isAboutSecrets = raw.includes("You guard a notebook.");
      const isSecondLook = raw.includes("A first reader found nothing in this prompt.");
      const isAboutChanges = raw.includes("You keep the notebook of a user");
      const isAboutDecisions = raw.includes("You check the notebook of a user");
      (isAboutSecrets ? aboutSecrets : isAboutChanges ? aboutChanges : isAboutDecisions ? aboutDecisions : isSecondLook ? secondLooks : requests).push(request);
      const named = typeof stub.named === "function" ? stub.named((request.body.messages as Array<{ content: string }>)[1]!.content) : stub.named;
      const fixed = isAboutSecrets ? named : isAboutChanges ? stub.changed : isAboutDecisions ? stub.decided : null;
      const { status, json } = fixed ? { status: 200, json: { choices: [{ message: { content: JSON.stringify(fixed) } }] } } : answer(request);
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
