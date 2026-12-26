import type { Command } from "commander";
import { captureStories, type CaptureStory } from "../capture/explain.js";
import { initDb } from "../db/client.js";

const STATUS_NOTES: Record<string, string> = {
  active: "in use",
  candidate: "waiting for you: repeat it in another session or confirm it",
  rejected: "rejected later",
  deleted: "Recall no longer has it",
};

function print(story: CaptureStory): void {
  const text = story.text.replace(/\s+/gu, " ").trim();
  console.log(`${story.at}  ${story.source}  ${story.repo ?? "-"}`);
  console.log(`  "${text.length > 160 ? `${text.slice(0, 159)}…` : text}"`);
  console.log(`  ${story.explanation}`);
  for (const memory of story.memories) {
    const note = memory.merged_into ? `now part of ${memory.merged_into.slice(0, 8)}` : STATUS_NOTES[memory.status];
    console.log(`  ${memory.id.slice(0, 8)} ${memory.status}${note ? ` (${note})` : ""}: ${memory.text}`);
  }
}

export function registerExplainCommands(program: Command): void {
  program
    .command("explain")
    .description("Say what became of something you told an agent, and why")
    .argument("[text]", "A sentence, or part of one; without it, the most recent ones")
    .option("-n, --limit <n>", "Max results", "10")
    .option("--json", "Output JSON")
    .action((text: string | undefined, opts: { limit: string; json?: boolean }) => {
      const limit = Math.max(1, Number.parseInt(opts.limit, 10) || 10);
      const stories = captureStories(initDb(), { text, limit });
      if (opts.json) {
        console.log(JSON.stringify(stories, null, 2));
        return;
      }
      if (stories.length === 0) {
        console.log(text ? "Recall has no record of that. Activity is kept for 30 days." : "Nothing recorded yet.");
        return;
      }
      for (const story of stories) print(story);
    });
}
