import { Command } from "commander";
import { initDb } from "../db/client.js";
import { sync, createTeam, joinTeam } from "../sync/client.js";
import type { SyncConfig } from "../types.js";
import { listHistorySnippets } from "../history/snippets.js";
import { searchHistorySnippets } from "../history/retrieval.js";
import { setCloudQueryBackgroundEnabled } from "../cloud/query-lookup.js";

function loadSyncConfig(): SyncConfig | null {
  const url = process.env.RECALL_SYNC_URL;
  const key = process.env.RECALL_SYNC_KEY;
  if (!url || !key) return null;
  return {
    remote_url: url,
    api_key: key,
    team_id: process.env.RECALL_TEAM_ID,
    auto_sync: false,
    sync_interval_seconds: 300,
  };
}

export function registerHistorySyncCommands(program: Command): void {
  const historyCmd = program
    .command("history")
    .description("Inspect rolled-up history snippets");

  historyCmd
    .command("list")
    .description("List history snippets")
    .option("-r, --repo <repo>", "Filter by repository")
    .option("-s, --session <id>", "Filter by session id")
    .option("-k, --kind <kind>", "Filter by kind")
    .option("-n, --limit <n>", "Limit results", "20")
    .action((opts) => {
      const db = initDb();
      const items = listHistorySnippets(db, {
        repo: opts.repo,
        session_id: opts.session,
        kind: opts.kind,
        limit: parseInt(opts.limit, 10),
      });

      if (items.length === 0) {
        console.log("No history snippets found.");
        return;
      }

      for (const item of items) {
        console.log(`${item.id.slice(0, 8)}  [${item.kind}] repo=${item.repo ?? "-"} session=${item.session_id ?? "-"} ${item.text.split("\n")[0]}`);
      }
    });

  historyCmd
    .command("search")
    .description("Search history snippets with hybrid lexical/vector retrieval")
    .argument("<query>", "Search query")
    .option("-r, --repo <repo>", "Filter by repository")
    .option("-n, --limit <n>", "Limit results", "10")
    .action(async (query: string, opts) => {
      const db = initDb();
      const results = await searchHistorySnippets(db, query, {
        repo: opts.repo,
        limit: parseInt(opts.limit, 10),
      });

      if (results.length === 0) {
        console.log("No matching history snippets found.");
        return;
      }

      for (const result of results) {
        console.log(
          `${result.snippet.id.slice(0, 8)}  (score=${result.score.toFixed(3)} vec=${result.similarity.toFixed(3)} lex=${result.lexical_score.toFixed(3)}) [${result.snippet.kind}] ${result.snippet.text.split("\n")[0]}`,
        );
      }
    });

  // --- serve (MCP) ---

  program
    .command("serve")
    .description("Start the MCP server (stdio transport)")
    .action(async () => {
      setCloudQueryBackgroundEnabled(true);
      // Dynamic import to avoid loading MCP deps for other commands
      await import("../mcp/server.js");
    });

  // --- Phase 2: sync ---

  const syncCmd = program
    .command("sync")
    .description("Sync memories with remote server");

  syncCmd
    .command("push")
    .description("Push local memories to remote")
    .action(async () => {
      const db = initDb();
      const config = loadSyncConfig();
      if (!config) {
        console.error("No sync config. Set RECALL_SYNC_URL and RECALL_SYNC_KEY.");
        process.exit(1);
      }
      const result = await sync(db, config);
      console.log(`Pushed: ${result.pushed}, Pulled: ${result.pulled}, Conflicts: ${result.conflicts}`);
      if (result.errors.length > 0) {
        console.error("Errors:", result.errors.join("; "));
      }
    });

  syncCmd
    .command("pull")
    .description("Pull team memories from remote")
    .action(async () => {
      const db = initDb();
      const config = loadSyncConfig();
      if (!config) {
        console.error("No sync config. Set RECALL_SYNC_URL and RECALL_SYNC_KEY.");
        process.exit(1);
      }
      const result = await sync(db, config);
      console.log(`Pulled: ${result.pulled}, Conflicts: ${result.conflicts}`);
    });

  // --- Phase 2: team ---

  const teamCmd = program
    .command("team")
    .description("Manage teams");

  teamCmd
    .command("create")
    .description("Create a new team")
    .argument("<name>", "Team name")
    .action(async (name: string) => {
      const config = loadSyncConfig();
      if (!config) {
        console.error("No sync config.");
        process.exit(1);
      }
      const teamId = await createTeam(config, name);
      console.log(`Team created: ${teamId}`);
      console.log(`Set RECALL_TEAM_ID=${teamId} to use this team.`);
    });

  teamCmd
    .command("join")
    .description("Join an existing team")
    .argument("<team-id>", "Team ID")
    .action(async (teamId: string) => {
      const config = loadSyncConfig();
      if (!config) {
        console.error("No sync config.");
        process.exit(1);
      }
      await joinTeam(config, teamId);
      console.log(`Joined team: ${teamId}`);
    });

}
