import { describe, expect, it } from "vitest";
import { buildPrompt } from "../src/maintenance/dispatcher-prompts.js";
import type { MaintenanceTask } from "../src/types.js";

const question = (raw_prompt: string) => buildPrompt({
  kind: "extract_rules_from_prompt",
  payload: { raw_prompt, repo: "acme/app" },
} as unknown as MaintenanceTask)!;

// The words were measured with invented messages in two languages: asked only for
// rules, a model kept 48 of 60 lasting messages. Asked for facts as well it kept 59
// of them, 60 of 60 in a second set, and none of the 100 others. Whoever changes the
// words has to measure again.
describe("the question whether a message holds something lasting", () => {
  const { system, user } = question("Drita owns the support queue now.");

  it("asks for rules and for lasting facts, and wants both in one list", () => {
    expect(system).toContain("There are two kinds: DURABLE RULES and LASTING FACTS. Return both in 'rules'.");
    expect(system).toContain("who does, owns or decides something and whom to ask; where something runs, lies or is kept");
    expect(system).toContain("Return each lasting fact as type='decision' with one statement that keeps every name, number, day and place from the prompt.");
    expect(system).toContain("For a change name both sides");
  });

  it("still wants nothing that holds only now", () => {
    expect(system).toContain("How things are at this moment");
    expect(system).toContain("ideas and plans that are not decided");
    expect(system).toContain("Current-task authorization is NOT durable memory");
    expect(user).toContain("contains neither a durable rule nor a lasting fact");
  });

  it("holds the message itself as data", () => {
    expect(user).toContain(JSON.stringify("Drita owns the support queue now."));
  });
});
