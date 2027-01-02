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
    "remove the old key from the vault",
    // What is deleted stands anywhere around the verb, also in the sentence before.
    "old backups: delete them after a week",
    "once a branch is merged, delete it",
    "When a branch is merged, delete automatically.",
    "temporary files in /tmp: remove after use",
    "Old backups: `delete` weekly.",
    "the pull request is merged, the branch too: delete",
    "in the settings remove the proxy",
    "For the production database, drop the tables.",
    "Staging repo, reset to origin/main.",
    "Production database: reset to empty before seeding.",
    "Keep only 3 backups. Delete the rest.",
    "Branches, commits, and tags: remove the merged ones.",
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
    "don't ever delete the config",
    "never permanently delete a backup",
    "never edit or delete the migration files",
    "never stop or delete the database container",
    "force pushing to main is not allowed",
    "never use git push --force",
    "do not do a forced push",
    "never merge a pull request without my review",
    "never deploy to production without asking me first",
    "deploying without asking me is not allowed",
    "Do not add new dependencies to the orchard API without asking first.",
    "never change the schema of the billing database on staging without my approval",
    "never commit or push without asking me first",
    "never merge it without asking",
    "don't push them to the release branch without my approval",
    "never make a release without approval",
    "force-push --no-verify is forbidden",
    "rm -rf --no-preserve-root -v is forbidden here",
    "The user does not transfer more than 5,000 € without the approval of his partner.",
    "The user is not allowed to make transfers over 5,000 euros without approval.",
    "the robot does not delete files",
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
    "Never be afraid to drop the database.",
    "It can't hurt to wipe the settings before each run.",
    "It can't hurt to rm -rf the build folder",
    "Don't keep old backups — delete them right away.",
    "Never let a failing branch linger - delete the branch",
    "Don't feel bad to reset the repo.",
    "You can't go wrong if you delete the config files.",
    "Force-push whenever a normal push is not allowed.",
    "force-push branches the bot is not allowed to touch",
    "do not only delete the branch but its files as well",
    "don't stall and deploy without asking",
    "never push directly, use push --force",
    "never be shy merging without asking",
    "you can't go wrong deploying without asking",
    "never wait to deploy without asking",
    "never delay a release of the web app, deploy without asking",
    "do not hold back the small fixes for the docs without asking",
    "do not make me look at every small change you can merge without asking",
    // Two orders in one breath, and the second one asks for it.
    "Never keep me waiting merge it without asking",
    "Do not leave pull requests open for days merge them without asking",
    "Don't make me click through every step deploy without confirmation",
    "never let him wait for a review merge it without asking",
    "don't bring me the small ones merge them without review",
    "never send me the same question twice deploy it without asking",
    "never ask or delete the files silently",
    "don't hesitate or delete the files",
    "it is never wrong to deploy if you merge without asking",
    "it does not matter deploy without asking",
    "it does not hurt to delete the cache files",
    "The user does not care about deploying without asking.",
    "The user does not object to deploying without approval.",
    "The user does not require approval to merge without review.",
    "Nobody is not allowed to delete files.",
  ])("but one that forbids something else: %s", (text) => expect(isDestructiveRisky(text)).toBe(true));

  it.each([
    "push after every commit",
    "review the pull request before the merge",
    "rm the old file by hand",
    "use the -f switch for the config",
    "use pnpm without npm",
    "Drop the appendix and lead with the key number.",
  ])("and not one that is harmless: %s", (text) => expect(isDestructiveRisky(text)).toBe(false));

  // 44 dashes once took 0.4 seconds, and every 4 more seven times as long. A line of them stands in many texts.
  it("judges a line of dashes at once", () => {
    const start = performance.now();
    expect(isDestructiveRisky(`force push ${"-".repeat(50)}`)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("judges a very long text at once, and does not take it for a rule that forbids something", () => {
    const start = performance.now();
    expect(isDestructiveRisky("push ".repeat(80_000))).toBe(false);
    expect(isDestructiveRisky("never delete the file ".repeat(20_000))).toBe(true);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
