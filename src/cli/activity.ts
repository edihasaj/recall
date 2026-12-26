import { Command } from "commander";
import { initDb } from "../db/client.js";
import { listActivityEvents, listActivitySessions } from "../models/activity.js";

export function registerActivityCommands(program: Command): void {
  // --- Activity ---

  program
    .command("activity")
    .description("List recent activity events")
    .option("-r, --repo <repo>", "Filter by repo")
    .option("-s, --session <id>", "Filter by session ID")
    .option("--source <source>", "Filter by source: cli|daemon|mcp|system")
    .option("--type <type>", "Filter by event type: compile|query|scan|correction|review|feedback|signal|session_start|session_event|session_end|tool_call|capture_receipt")
    .option("--since <iso>", "Filter by created_at >= ISO timestamp")
    .option("-n, --limit <n>", "Max events", "20")
    .action((opts) => {
      const db = initDb();
      const events = listActivityEvents(db, {
        repo: opts.repo,
        session_id: opts.session,
        source: opts.source,
        event_type: opts.type,
        since: opts.since,
        limit: parseInt(opts.limit, 10),
      });
      if (events.length === 0) {
        console.log("No activity found.");
        return;
      }
      for (const event of events) {
        console.log(
          `${event.created_at}  ${event.source}/${event.event_type}  session:${event.session_id ?? "-"}  repo:${event.repo ?? "-"}  memories:${event.memory_ids.length}`,
        );
      }
      console.log(`\n${events.length} activity events total.`);
    });

  program
    .command("sessions")
    .description("List recent activity sessions")
    .option("-r, --repo <repo>", "Filter by repo")
    .option("--source <source>", "Filter by source: cli|daemon|mcp|system")
    .option("--type <type>", "Filter by event type: compile|query|scan|correction|review|feedback|signal|session_start|session_event|session_end|tool_call|capture_receipt")
    .option("--since <iso>", "Filter by created_at >= ISO timestamp")
    .option("-n, --limit <n>", "Max sessions", "20")
    .action((opts) => {
      const db = initDb();
      const sessions = listActivitySessions(db, {
        repo: opts.repo,
        source: opts.source,
        event_type: opts.type,
        since: opts.since,
        limit: parseInt(opts.limit, 10),
      });
      if (sessions.length === 0) {
        console.log("No sessions found.");
        return;
      }
      for (const session of sessions) {
        console.log(
          `${session.last_at}  ${session.session_id}  repo:${session.repo ?? "-"}  events:${session.event_count}  types:${session.event_types.join(",")}`,
        );
      }
      console.log(`\n${sessions.length} sessions total.`);
    });

}
