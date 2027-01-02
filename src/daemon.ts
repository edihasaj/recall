// Sentry error reporting first (no-op unless SENTRY_DSN is set).
import "./observability/instrument.js";
import { Sentry } from "./observability/sentry.js";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { initDb, type RecallDb } from "./db/client.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { CloudService } from "./cloud/service.js";
import { createCloudIndexRefresher } from "./cloud/local-index.js";
import { handleCloudRoute } from "./cloud/routes.js";
import { reconcileGraphIfStale } from "./graph/reconcile.js";
import { endChecks } from "./llm/check-command.js";
import { handleRecallMcpHttpRequest } from "./mcp/http.js";
import { authorizeLocalRequest } from "./daemon/http-security.js";
import { JsonBodyError } from "./daemon/body.js";
import { ensureDailyBackup } from "./backups/snapshot.js";
import { isRunning as webUiIsRunning } from "./webui/server.js";
import { fileURLToPath } from "node:url";
import { reliabilityState, startBackgroundLoops, wakeDispatcherDebounced } from "./daemon/loops.js";
import { type RouteGroup, send } from "./daemon/routes/context.js";
import { handleSystemRoutes } from "./daemon/routes/system.js";
import { handleHooksRoutes } from "./daemon/routes/hooks.js";
import { handleCaptureRoutes } from "./daemon/routes/capture.js";
import { handleGraphRoutes } from "./daemon/routes/graph.js";
import { handleMemoriesRoutes } from "./daemon/routes/memories.js";
import { handleInsightsRoutes } from "./daemon/routes/insights.js";
import { handleGovernanceRoutes } from "./daemon/routes/governance.js";

let db: RecallDb;
const PORT = parseInt(process.env.RECALL_PORT ?? "7890", 10);
const requireFromHere = createRequire(import.meta.url);
const pkg = requireFromHere("../package.json") as { version: string };

const systemRouteDeps = {
  version: pkg.version,
  port: PORT,
  reliability: reliabilityState,
  wakeDispatcher: wakeDispatcherDebounced,
};

// Optional Recall Cloud sync. Inert (no worker, no network) until the user connects in the app.
let refreshCloudIndex: ReturnType<typeof createCloudIndexRefresher> | undefined;
const cloudService = new CloudService({
  log: (message) => console.log(message),
  onPull: (dbPath) => { void refreshCloudIndex?.(dbPath); },
});

const routeGroups: RouteGroup[] = [
  (ctx) => handleSystemRoutes(ctx, systemRouteDeps),
  handleHooksRoutes,
  handleCaptureRoutes,
  handleGraphRoutes,
  handleMemoriesRoutes,
  handleInsightsRoutes,
  handleGovernanceRoutes,
];

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (!authorizeLocalRequest(req, res)) return;

  if (method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return;
  }

  try {
    if (path === "/mcp") {
      return await handleRecallMcpHttpRequest(req, res, db);
    }

    res.setHeader("Content-Type", "application/json");

    const ctx = { req, res, url, path, method, db };
    for (const group of routeGroups) {
      if (await group(ctx)) return;
    }

    if (await handleCloudRoute(cloudService, req, res, path, method)) return;

    send(res, 404, { error: "not found" });
  } catch (err: any) {
    // Report the unhandled request failure (no-op unless SENTRY_DSN is set).
    if (err instanceof JsonBodyError) {
      return send(res, err.status, { error: err.message });
    }
    Sentry.captureException(err);
    send(res, 500, { error: "internal server error" });
  }
});

// Re-export for callers that want to introspect WebUI state without
// importing webui/server directly (e.g. the recall ui CLI).
export { webUiIsRunning };

async function startDaemon() {
  let backup = ensureDailyBackup();
  if (backup.created) {
    console.log(`[recall] backup created ${backup.created} (retained ${backup.retained.length})`);
  }

  db = initDb();
  refreshCloudIndex = createCloudIndexRefresher(db, () => console.error("[recall-cloud] local index refresh failed; maintenance will retry"));
  // A first install has no database before init, so the pre-migration backup
  // is a no-op. Create its first verified snapshot immediately after schema
  // initialization so the daily reliability probe has a restore point.
  if (!backup.created && backup.retained.length === 0) {
    backup = ensureDailyBackup();
    if (backup.created) {
      console.log(`[recall] initial backup created ${backup.created}`);
    }
  }

  // Auto-clean the knowledge graph when the extractor rules have changed since
  // this install last rebuilt it (one-time per version bump, all users).
  try {
    const dataDir = process.env.RECALL_DATA_DIR ?? join(homedir(), ".recall");
    const reconciled = reconcileGraphIfStale(db, dataDir);
    if (reconciled) {
      console.log(
        `[recall] graph rebuilt under new extractor rules — ${reconciled.memories} active memories, ${reconciled.entity_touches} entity touches`,
      );
    }
  } catch (error: unknown) {
    console.error(`[recall] graph reconcile failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Recall daemon listening on http://127.0.0.1:${PORT}`);
    startBackgroundLoops(db, fileURLToPath(new URL("./cli.js", import.meta.url)));
    void cloudService.startIfEnabled();
  });

  // Stop the cloud sync child before exiting; then re-raise so default termination still applies.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void cloudService.shutdown().finally(() => {
        endChecks();
        process.kill(process.pid, signal);
      });
    });
  }
  process.on("exit", () => {
    cloudService.killSync();
    endChecks();
  });
}

void startDaemon().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`[recall] daemon startup failed: ${message}`);
  process.exit(1);
});
