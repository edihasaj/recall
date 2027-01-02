import { Command } from "commander";
import { resolve } from "node:path";
import { writeFileSync, readFileSync } from "node:fs";
import { initDb } from "../db/client.js";
import { runUmpServer } from "../ump/serve.js";
import {
  listRepos,
  getMemory,
  confirmMemory,
  rejectMemory,
  queryMemories,
} from "../models/memory.js";
import { finishedWorkNotes, removeFinishedWork } from "../models/finished-work.js";
import { isSameProject } from "../repo/aliases.js";
import { scanAndStore } from "../scanner/repo.js";
import { compileContext, compileContextHybrid } from "../compiler/context.js";
import { processCorrection, processReviewFeedback } from "../capture/correction.js";
import { CAPTURE_REASONS } from "../capture/outcome.js";
import { exportClaude, exportCodex, exportMarkdown } from "../adapters/markdown.js";
import { writeRepoContextArtifact } from "../artifacts/context.js";
import { inferRepoSlugFromPath } from "../repo/discovery.js";
import { setCloudQueryBackgroundEnabled } from "../cloud/query-lookup.js";
import { createActivityEvent } from "../models/activity.js";
import { recordAudit } from "../audit/trail.js";
import { findByPrefix } from "./shared.js";

export function registerMemoryCommands(program: Command): void {
  // --- ump (Universal Memory Protocol provider) ---

  program
    .command("ump")
    .description("Serve the Universal Memory Protocol (UMP) over Recall's engine")
    .option("--http <port>", "Serve the UMP HTTP binding on this port")
    .option("--stdio", "Serve the UMP MCP binding over stdio (default)")
    .option("--smart", "Route writes through Recall's capture/judgement pipeline")
    .action(async (opts) => {
      setCloudQueryBackgroundEnabled(true);
      await runUmpServer({
        http: opts.http ? parseInt(opts.http, 10) : undefined,
        stdio: opts.stdio,
        smart: opts.smart,
      });
    });

  // --- scan ---

  program
    .command("scan")
    .description("Scan a repository and bootstrap memories")
    .argument("[path]", "Repository path", ".")
    .option("-s, --session <id>", "Session ID")
    .action((path: string, opts) => {
      const db = initDb();
      const repoPath = resolve(path);
      const ids = scanAndStore(db, repoPath);
      const artifact = writeRepoContextArtifact(db, {
        repo: inferRepoSlugFromPath(repoPath),
        repo_path: repoPath,
      });
      const scanned = ids
        .map((id) => getMemory(db, id))
        .filter((mem) => mem != null);
      const activeCount = scanned.filter((mem) => mem.status === "active").length;
      const candidateCount = scanned.filter((mem) => mem.status === "candidate").length;
      console.log("Scanned repo:", { path: repoPath });
      console.log(`Created ${ids.length} memories (${activeCount} active, ${candidateCount} candidate).`);
      if (artifact.output_path) {
        console.log("Updated context artifact:", { path: artifact.output_path });
      }
      createActivityEvent(db, {
        session_id: opts.session ?? null,
        repo: scanned[0]?.repo ?? null,
        source: "cli",
        event_type: "scan",
        memory_ids: ids,
        request: { repo_path: repoPath },
        result: { created: ids.length, active: activeCount, candidate: candidateCount },
      });

      if (ids.length > 0) {
        console.log("\nMemories:");
        for (const id of ids) {
          const mem = getMemory(db, id);
          if (mem) {
            console.log(
              `  [${mem.status}] (${mem.confidence.toFixed(2)}) ${mem.type}: ${mem.text}`,
            );
          }
        }
        console.log(
          "\nUse `recall confirm <id>` to promote candidates, or `recall reject <id>` to discard.",
        );
      }
    });

  // --- list ---

  program
    .command("repos")
    .description("List repositories known to Recall")
    .action(() => {
      const db = initDb();
      const repos = listRepos(db);
      if (repos.length === 0) {
        console.log("No repositories found.");
        return;
      }
      for (const repo of repos) {
        console.log(repo);
      }
      console.log(`\n${repos.length} repos total.`);
    });

  program
    .command("list")
    .description("List memories")
    .option("-r, --repo <repo>", "Filter by repository")
    .option(
      "-s, --status <status>",
      "Filter by status (transient|candidate|active|rejected)",
    )
    .option("-t, --type <type>", "Filter by type")
    .option("-n, --limit <n>", "Limit results")
    .option("--offset <n>", "Skip first N results", "0")
    .action((opts) => {
      const db = initDb();
      const items = queryMemories(db, {
        repo: opts.repo,
        status: opts.status,
        type: opts.type,
        limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
        offset: opts.offset ? parseInt(opts.offset, 10) : undefined,
      });

      if (items.length === 0) {
        console.log("No memories found.");
        return;
      }

      for (const m of items) {
        const prefix = m.id.slice(0, 8);
        console.log(
          `${prefix}  [${m.status.padEnd(9)}] (${m.confidence.toFixed(2)}) ${m.type.padEnd(14)} ${m.text}`,
        );
      }
      console.log(`\n${items.length} memories total.`);
    });

  // --- finished ---

  program
    .command("finished")
    .description("List what agents finished in the last 30 days, or throw a wrong note out")
    .option("-r, --repo <repo>", "Only this project")
    .option("--remove <id>", "Throw out the note with this id (full or prefix)")
    .action((opts: { repo?: string; remove?: string }) => {
      const db = initDb();
      const notes = finishedWorkNotes(db).filter(({ repo }) => !opts.repo || (repo !== null && isSameProject(repo, opts.repo)));
      if (opts.remove !== undefined) {
        const [found, another] = notes.filter(({ id }) => opts.remove && id.startsWith(opts.remove));
        if (!found || another) {
          console.error(another ? `More than one note begins with ${opts.remove}` : `Note not found: ${opts.remove}`);
          process.exit(1);
        }
        removeFinishedWork(db, found.id);
        console.log(`Removed: ${found.text}`);
        return;
      }
      for (const { id, at, repo, text } of notes) console.log(`${id.slice(0, 8)}  ${at.slice(0, 16).replace("T", " ")}  ${repo ?? "-"}  ${text}`);
      console.log(notes.length > 0 ? `\n${notes.length} notes.` : "No finished work noted.");
    });

  // --- show ---

  program
    .command("show")
    .description("Show memory details")
    .argument("<id>", "Memory ID (full or prefix)")
    .action((idPrefix: string) => {
      const db = initDb();
      const mem = findByPrefix(db, idPrefix);
      if (!mem) {
        console.error(`Memory not found: ${idPrefix}`);
        process.exit(1);
      }
      console.log(JSON.stringify(mem, null, 2));
    });

  // --- confirm ---

  program
    .command("confirm")
    .description("Confirm a memory (promote to active)")
    .argument("<id>", "Memory ID (full or prefix)")
    .action((idPrefix: string) => {
      const db = initDb();
      const mem = findByPrefix(db, idPrefix);
      if (!mem) {
        console.error(`Memory not found: ${idPrefix}`);
        process.exit(1);
      }
      const ok = confirmMemory(db, mem.id);
      if (ok) {
        console.log(`Confirmed: ${mem.id.slice(0, 8)} → active`);
      } else {
        console.error("Could not confirm (may be rejected).");
      }
    });

  // --- reject ---

  program
    .command("reject")
    .description("Reject a memory (never inject again)")
    .argument("<id>", "Memory ID (full or prefix)")
    .action((idPrefix: string) => {
      const db = initDb();
      const mem = findByPrefix(db, idPrefix);
      if (!mem) {
        console.error(`Memory not found: ${idPrefix}`);
        process.exit(1);
      }
      const before = JSON.stringify(mem);
      rejectMemory(db, mem.id, "cli");
      const after = getMemory(db, mem.id);
      recordAudit(
        db,
        mem.id,
        "rejected",
        "cli",
        "manual reject",
        before,
        after ? JSON.stringify(after) : null,
      );
      console.log(`Rejected: ${mem.id.slice(0, 8)}`);
    });

  // --- compile ---

  program
    .command("compile")
    .description("Compile active memories into injection pack")
    .requiredOption("-r, --repo <repo>", "Repository name")
    .option("-p, --path <path>", "File path for scoping")
    .option("-q, --query <text>", "Optional query text for hybrid reranking")
    .option("--include-candidates", "Allow strong candidate memories into hybrid ranking")
    .option("-s, --session <id>", "Session ID")
    .option("--threshold <n>", "Confidence threshold (default: dynamic from quality profile)")
    .action(async (opts) => {
      const db = initDb();
      const result = opts.query || opts.includeCandidates
        ? await compileContextHybrid(db, {
            repo: opts.repo,
            path: opts.path,
            session_id: opts.session,
            query_text: opts.query,
            config: {
              ...(opts.threshold ? { confidence_threshold: parseFloat(opts.threshold) } : {}),
              ...(opts.includeCandidates ? { include_candidates: true } : {}),
            },
          })
        : compileContext(db, {
            repo: opts.repo,
            path: opts.path,
            session_id: opts.session,
            config: opts.threshold ? { confidence_threshold: parseFloat(opts.threshold) } : {},
          });
      createActivityEvent(db, {
        session_id: opts.session ?? null,
        repo: opts.repo,
        path: opts.path ?? null,
        source: "cli",
        event_type: "compile",
        memory_ids: result.memories_included,
        request: {
          threshold: opts.threshold ? parseFloat(opts.threshold) : null,
          query_text: opts.query ?? null,
          include_candidates: opts.includeCandidates ?? false,
        },
        result: {
          included: result.memories_included,
          dropped: result.memories_dropped,
          history_included: result.history_included,
          token_estimate: result.token_estimate,
        },
      });

      if (!result.text) {
        console.log("No context above threshold. Nothing to inject.");
        return;
      }

      console.log(result.text);
      console.log(`---`);
      console.log(
        `${result.memories_included.length} memories included, ${result.history_included.length} history snippets included, ${result.memories_dropped.length} dropped, ~${result.token_estimate} tokens`,
      );
    });

  // --- correct ---

  program
    .command("correct")
    .description("Report a correction to learn from")
    .argument("<text>", "Correction text")
    .option("-r, --repo <repo>", "Repository name")
    .option("-p, --path <path>", "File path context")
    .option("-s, --session <id>", "Session ID", "cli")
    .action(async (text: string, opts) => {
      const db = initDb();
      const { ids, pendingTaskId, blockedByRejectedExemplar, reason_code, unsaved_reason_codes } = await processCorrection(db, text, {
        sessionId: opts.session,
        repo: opts.repo,
        path: opts.path,
        force_semantic_capture: true,
        // Without a terminal it is a script or an agent that calls.
        reported_by_agent: !process.stdin.isTTY,
        typed: process.stdin.isTTY === true,
      });
      createActivityEvent(db, {
        session_id: opts.session,
        repo: opts.repo ?? null,
        path: opts.path ?? null,
        source: "cli",
        event_type: "correction",
        memory_ids: ids,
        request: { text },
        result: {
          created: ids,
          pending_task_id: pendingTaskId ?? null,
          blocked_by_rejected_exemplar: blockedByRejectedExemplar ?? 0,
          reason_code,
          unsaved_reason_codes,
        },
      });

      if (ids.length === 0) {
        if (blockedByRejectedExemplar) {
          console.log(
            `Not captured: this closely matches ${blockedByRejectedExemplar} memory/memories you previously rejected.`,
          );
          console.log(
            'Re-word it away from the rejected phrasing, or review them with `recall list --status rejected`.',
          );
          return;
        }
        if (pendingTaskId) {
          console.log(`Enqueued for LLM extraction (task ${pendingTaskId.slice(0, 16)}).`);
          console.log("The candidate memory will appear once the dispatcher processes the prompt.");
          return;
        }
        if (reason_code === "holds_secret") {
          console.log(CAPTURE_REASONS.holds_secret);
          return;
        }
        console.log("No correction pattern detected.");
        console.log(
          'Try: "don\'t use X, use Y", "always do Z", "let\'s use editorconfig defaults", or "review said to use W"',
        );
        return;
      }

      console.log(`Created ${ids.length} candidate(s):`);
      for (const id of ids) {
        const mem = getMemory(db, id);
        if (mem)
          console.log(`  ${id.slice(0, 8)}: ${mem.text}`);
      }
    });

  // --- review ---

  program
    .command("review")
    .description("Report review feedback")
    .argument("<feedback>", "Review feedback text")
    .option("-r, --repo <repo>", "Repository name")
    .option("-p, --path <path>", "File path context")
    .option("-s, --session <id>", "Session ID", "cli-review")
    .option("--reviewer <name>", "Reviewer name")
    .action(async (feedback: string, opts) => {
      const db = initDb();
      const ids = await processReviewFeedback(db, feedback, {
        sessionId: opts.session,
        repo: opts.repo,
        path: opts.path,
        reviewer: opts.reviewer,
      });
      createActivityEvent(db, {
        session_id: opts.session,
        repo: opts.repo ?? null,
        path: opts.path ?? null,
        source: "cli",
        event_type: "review",
        memory_ids: ids,
        request: { feedback, reviewer: opts.reviewer ?? null },
        result: { created: ids },
      });

      console.log(`Created ${ids.length} candidate(s) from review feedback.`);
      for (const id of ids) {
        const mem = getMemory(db, id);
        if (mem) console.log(`  ${id.slice(0, 8)}: ${mem.text}`);
      }
    });

  // --- export ---

  program
    .command("export")
    .description("Export memories as markdown instruction files")
    .requiredOption("-r, --repo <repo>", "Repository name")
    .option(
      "-f, --format <format>",
      "Export format: claude | codex | markdown | context",
      "markdown",
    )
    .option("-o, --output <path>", "Output file path")
    .action((opts) => {
      const db = initDb();
      let content: string;

      switch (opts.format) {
        case "claude":
          content = exportClaude(db, opts.repo);
          break;
        case "codex":
          content = exportCodex(db, opts.repo);
          break;
        case "context": {
          const artifact = writeRepoContextArtifact(db, { repo: opts.repo });
          if (!artifact.output_path) {
            console.error(`Could not resolve local repo path for ${opts.repo}`);
            process.exit(1);
          }
          content = readFileSync(artifact.output_path, "utf-8");
          if (!opts.output) {
            console.log(content);
            return;
          }
          break;
        }
        default:
          content = exportMarkdown(db, opts.repo);
      }

      if (opts.output) {
        writeFileSync(opts.output, content);
        console.log(`Exported to ${opts.output}`);
      } else {
        console.log(content);
      }
    });

  program
    .command("publish")
    .description("Write repo-local .recall/context.md for the current repo")
    .argument("[path]", "Repository path", ".")
    .action((path: string) => {
      const db = initDb();
      const repoPath = resolve(path);
      const artifact = writeRepoContextArtifact(db, {
        repo: inferRepoSlugFromPath(repoPath),
        repo_path: repoPath,
      });
      if (!artifact.output_path) {
        console.error(`Could not write repo-local context for ${repoPath}`);
        process.exit(1);
      }
      console.log("Wrote context artifact:", { path: artifact.output_path });
    });

}
