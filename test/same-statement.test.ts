import { describe, expect, it } from "vitest";
import { changedDetail, changedWord, lostDetail } from "../src/capture/same-statement.js";
import type { MemoryType } from "../src/types.js";

const bothWays = (a: string, b: string, type: MemoryType): Array<string | null> => [changedWord(a, b, type), changedWord(b, a, type)];

describe("the same said again", () => {
  it.each([
    ["Always use pnpm", "Please use pnpm."],
    ["Never push to main without a review", "Don't push to main without a review"],
    ["never push to main directly", "do not push directly to main"],
    ["Use TypeScript for new code", "use typescript for new code"],
    ["Done. Use pnpm", "Done. Always use pnpm"],
    ["Run the tests before pushing", "Run tests before you push"],
    ["The limit is 100MB", "The limit is 100 MB"],
    ["1,000 rows are kept", "1000 rows are kept"],
    ["Keep eight hundred and five rows", "Keep 805 rows"],
    ["Keep forty-five backups", "Keep 45 backups"],
    ["Keep 12000 rows", "Keep twelve thousand rows"],
    ["The gate opens at 8am", "The gate opens at 8 am"],
    ["Remember: the repository has two owners", "The repo has 2 owners"],
    ["100 and 200 are the limits", "200 and 100 are the limits"],
    ["Use pnpm, not npm", "Use pnpm, no npm"],
    ["The release is on 5 March at noon", "On March 5 at noon is the release"],
  ])("as a rule: %j and %j", (a, b) => expect(bothWays(a, b, "rule")).toEqual([null, null]));

  it("with less in it, but not with more", () => {
    expect(bothWays("Use pnpm in the api package", "Use pnpm", "rule")).toEqual([null, "api"]);
  });

  it.each([
    ["Drita owns the queue now.", "Drita now owns the queue"],
    ["Çelik owns the queue", "çelik owns the queue"],
    ["The team has eight members", "The team has 8 members."],
  ])("as a fact: %j and %j", (a, b) => expect(bothWays(a, b, "decision")).toEqual([null, null]));
});

describe("something else in nearly the same words", () => {
  it.each([
    ["a person", "The billing database is led by Arben", "The billing database is led by Drita", "Drita", "Arben"],
    ["a person with a sign on a letter", "The Müller team owns the queue", "The Möller team owns the queue", "Möller", "Müller"],
    ["a team called by one letter", "Tickets go to team A", "Tickets go to team B", "B", "A"],
    ["a tool", "Use pytest for the unit tests", "Use unittest for the unit tests", "unittest", "pytest"],
    ["an ordinary word", "Run the unit tests weekly", "Run the unit tests monthly", "monthly", "weekly"],
    ["a number", "The service accepts 100 requests", "The service accepts 200 requests", "200", "100"],
    ["a number in words", "The service accepts five requests", "The service accepts six requests", "six", "five"],
    ["a comma", "The rate is 12,50", "The rate is 1250", "1250", "12,50"],
    ["a version", "Version 2.1.0 is current", "Version 2.1.1 is current", "2.1.1", "2.1.0"],
    ["a time", "The job runs at 10:30", "The job runs at 10:31", "10:31", "10:30"],
    ["morning and evening", "The job runs at 8am", "The job runs at 8pm", "8 pm", "8 am"],
    ["a day", "The release is on 12 January", "The release is on 19 January", "19", "12"],
    ["the way round", "Use pnpm instead of npm", "Use npm instead of pnpm", "pnpm", "npm"],
    ["from and to", "Move the data from staging to production", "Move the data from production to staging", "production", "staging"],
    ["who depends on whom", "The cache depends on the database", "The database depends on the cache", "cache", "database"],
    ["old and new", "Copy the data from the old server to the new server", "Copy the data from the new server to the old server", "new", "old"],
    ["in and out", "Keep the secrets in the repository", "Keep the secrets out of the repository", "out", "out"],
    ["a limit", "Deploy on Fridays", "Deploy only on Fridays", "only", "only"],
    ["a condition", "Merge it unless the tests fail", "Merge it when the tests fail", "when", "unless"],
    ["what is forbidden", "Use pnpm, not npm", "Use npm, not pnpm", "pnpm", "npm"],
    ["yes and no", "Deploy on Fridays", "Do not deploy on Fridays", "not", "not"],
    ["can and can't", "Guests can open the door", "Guests can't open the door", "can't", "can't"],
    ["on and off", "The cache is on", "The cache is off", "off", "off"],
    ["before and then", "Run the tests before pushing", "Push, then run the tests", "then", "before"],
  ])("%s", (_, a, b, forward, reverse) => {
    expect(bothWays(a, b, "rule")).toEqual([forward, reverse]);
    expect(bothWays(a, b, "decision")).not.toContain(null);
  });

  it("is a fact with its words in another order, but no rule", () => {
    expect(bothWays("Drita replaced Arben", "Arben replaced Drita", "decision")).toEqual(["Arben", "Drita"]);
    expect(bothWays("Drita replaced Arben", "Arben replaced Drita", "rule")).toEqual([null, null]);
  });
});

describe("what overrules a model", () => {
  it.each([
    ["The queue is owned by Drita", "The queue is owned by Arben", "Drita", "Arben"],
    ["Keep 100 rows", "Keep rows", "100", "100"],
    ["Keep rows", "Keep 100 rows", "100", "100"],
    // A better wording may say whom or what it is about, but not leave a name out.
    ["Always uh use uv not pip", "Use uv for Python, not pip", null, "Python"],
    ["Use Chrome in the tests", "Use the browser in the tests", "Chrome", "Chrome"],
    ["Use pytest here", "Use unittest here", null, null],
    ["Arben reports to Drita", "Drita reports to Arben", null, null],
  ])("%j to %j", (before, next, lost, changed) => {
    expect(lostDetail(before, next)).toBe(lost);
    expect(changedDetail(before, next)).toBe(changed);
  });

  it("stays fast on a 100,000 character text", () => {
    for (const piece of ["The billing database at Acme is led by Arben this quarter. ", "twenty ", "hundred ", "1,", "a'b", "ings", "not "]) {
      const text = piece.repeat(Math.ceil(100_000 / piece.length));
      const start = performance.now();
      expect(changedWord(text, text, "decision")).toBeNull();
      expect(changedWord(text, `${text} x`, "rule")).toBe("x");
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });
});
