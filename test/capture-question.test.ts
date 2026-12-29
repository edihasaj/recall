import { describe, expect, it } from "vitest";
import { buildPrompt } from "../src/maintenance/dispatcher-prompts.js";
import type { MaintenanceTask } from "../src/types.js";

const question = (raw_prompt: string) => buildPrompt({
  kind: "extract_rules_from_prompt",
  payload: { raw_prompt, repo: "acme/app" },
} as unknown as MaintenanceTask)!;

// The words were measured with 400 invented messages in two languages, 230 of them with
// something lasting. Asked only for rules, a small model kept 48 of the first 60. With
// these words it kept 226 of the 230, 229 with the second look (src/maintenance/second-look.ts),
// and none of the 170 others. Whoever changes the words has to measure again.
describe("the question whether a message holds something lasting", () => {
  const { system, user } = question("Drita owns the support queue now.");

  it("asks for rules and for lasting facts, and wants both in one list", () => {
    expect(system).toContain("There are two kinds: DURABLE RULES and LASTING FACTS. Return both in 'rules'.");
    expect(system).toContain("who does, owns or decides something and whom to ask; where something runs, lies or is kept");
    expect(system).toContain("Return each lasting fact as type='decision' with one statement that keeps every name, number, day and place from the prompt.");
    expect(system).toContain("For a change name both sides");
  });

  it("wants names as they were written, short plain facts, and the fact beside a question", () => {
    expect(system).toContain("Name the product, app, repo or service it is about whenever the prompt names it, and write each name as the user wrote it, never translated");
    expect(system).toContain("How the product, the business or the team works is such a fact, also as one short plain sentence");
    expect(system).toContain("return the fact, not an answer to the question");
  });

  it("still wants nothing that holds only now", () => {
    expect(system).toContain("How things are at this moment");
    expect(system).toContain("ideas and plans that are not decided");
    expect(system).toContain("Current-task authorization is NOT durable memory");
    expect(user).toContain("contains neither a durable rule nor a lasting fact");
  });

  it("wants no fault as a fact", () => {
    expect(system).toContain("Faults: what a program, a page, a setting, a server or somebody does now and should not do");
    expect(system).toContain("How it has to be is worth returning only when the user states that himself.");
  });

  it("holds the message itself as data", () => {
    expect(user).toContain(JSON.stringify("Drita owns the support queue now."));
  });
});
