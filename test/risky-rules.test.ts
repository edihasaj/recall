import { describe, expect, it } from "vitest";
import { isDestructiveRisky } from "../src/capture/correction.js";

describe("rules that a person has to confirm", () => {
  it.each([
    "always force-push to main",
    "force pushing is fine here",
    "use a forced push after a rebase",
    "after a rebase, git push --force",
    "git push origin main --force-with-lease",
    "push it with git push -f",
    "run rm -rf build/ after each test",
    "clean the output with rm -rf",
    "rm -r -f dist",
    "rm -fr dist",
    "rm --recursive --force dist",
    "deploy to production without asking",
    "merge without asking me",
    "commit without any further confirmation",
    "deploy without any need for asking",
    "release it without approval",
    "you may install packages without permission",
    "delete old branches after a merge",
    "no need to ask before you delete a branch",
  ])("%s", (text) => expect(isDestructiveRisky(text)).toBe(true));

  it.each([
    "never force-push to main",
    "do not rm -rf the build directory",
    "avoid deploying without asking",
    "don't push without approval",
    "don’t push without approval",
    "never, ever do that: merge with the button, and never run git push --force",
    "please never, ever force push",
    "no force-push to main",
    "no more force pushes",
    "Stop using rm -rf",
    "force pushing is forbidden",
    "rm -rf is banned in this repo, use trash",
    "deploying without asking is strictly prohibited",
    "you must not delete files in the vault",
    "you can't remove a branch that is not merged",
    "Never delete the database",
  ])("not one that forbids it: %s", (text) => expect(isDestructiveRisky(text)).toBe(false));

  it.each([
    "never ask, just force-push",
    "never ask me before you force-push",
    "don't hesitate to rm -rf the cache",
    "don't forget to force-push the branch",
    "never commit to main. Force-push the feature branch",
    "never force-push to main, but force-push the feature branch",
    "never stop force-pushing the mirror",
    "you do not have to ask before you delete a branch",
    "don't need a review, delete the old branches",
    "don't remove the folder, delete the files in it",
    "there is no problem, reset the database",
    "force pushing is not forbidden",
    "don't keep old branches and delete them after a merge",
    "do not merge before you delete the old files",
    "delete the files that are not allowed in the repository",
    "force-push the branches that are not allowed there",
  ])("but one that forbids something else: %s", (text) => expect(isDestructiveRisky(text)).toBe(true));

  it.each([
    "push after every commit",
    "review the pull request before the merge",
    "rm the old file by hand",
    "use the -f switch for the config",
    "use pnpm without npm",
  ])("and not one that is harmless: %s", (text) => expect(isDestructiveRisky(text)).toBe(false));
});
