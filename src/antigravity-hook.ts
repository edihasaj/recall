import { answerAntigravity, type AntigravityAnswer } from "./hooks/antigravity.js";
import { logHookError } from "./hooks/hook-errors.js";

// The program that Antigravity starts for its hooks. It is apart from the command line of Recall, which takes ten times as
// long to load, because Antigravity waits for it before each call of its model.

async function main(): Promise<AntigravityAnswer> {
  const parts: Buffer[] = [];
  for await (const part of process.stdin) parts.push(part as Buffer);
  return answerAntigravity(JSON.parse(Buffer.concat(parts).toString("utf-8")), {
    silentOnMessages: process.argv.includes("--no-prompt-injection") || process.env.RECALL_HOOK_INJECT_PROMPT === "false",
  });
}

main()
  .catch((error: unknown): AntigravityAnswer => {
    logHookError("antigravity", error);
    return {};
  })
  // A connection to the service can stand open for a while, and Antigravity would wait for it.
  .then((answer) => process.stdout.write(`${JSON.stringify(answer)}\n`, () => process.exit(0)));
