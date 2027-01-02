import { type RouteContext, send, parseBody, safeIngestMemory } from "./context.js";
import { createMemory } from "../../models/memory.js";
import { emit as emitEvent } from "../events.js";
import {
  getEmbeddingModelInfo,
  getEmbeddingUnavailableReason,
  loadEmbeddingConfigFromEnv,
} from "../../embeddings/embeddings.js";
import { recallBuildInfo } from "../../runtime/build.js";
import { getDoctorStatusReport } from "../../doctor/report.js";
import { releaseChecker } from "../../updates/check.js";
import {
  getStatus as getWebUiStatus,
  start as startWebUi,
  stop as stopWebUi,
} from "../../webui/server.js";
import { spawn } from "node:child_process";
import { APP_SESSION } from "../../capture/provenance.js";
import { DISPATCH_WAKE_DEBOUNCE_MS } from "../../maintenance/dispatch-scheduling.js";
import type { ReliabilityProbeResult } from "../../reliability/probe.js";
import type { ReliabilityVerdict } from "../../reliability/verdict.js";

export interface SystemRouteDeps {
  version: string;
  port: number;
  reliability(): { probe: ReliabilityProbeResult | null; verdict: ReliabilityVerdict | null; notify: boolean };
  wakeDispatcher(): void;
}

export async function handleSystemRoutes(ctx: RouteContext, deps: SystemRouteDeps): Promise<boolean> {
  const { req, res, url, path, method, db } = ctx;

  // Health
  if (path === "/health" && method === "GET") {
    const reliability = deps.reliability();
    return send(res, 200, {
      status: "ok",
      version: deps.version,
      instance_id: process.env.RECALL_INSTANCE_ID ?? null,
      build: recallBuildInfo,
      reliability_probe: reliability.probe,
      reliability_verdict: reliability.verdict,
      reliability_verdict_notify: reliability.notify,
      embeddings: getEmbeddingModelInfo(),
      retrieval_mode: loadEmbeddingConfigFromEnv() ? "hybrid" : "lexical",
      embedding_unavailable_reason: getEmbeddingUnavailableReason(),
    });
  }

  // Local runtime/setup status for desktop tray clients.
  if (path === "/doctor" && method === "GET") {
    return send(res, 200, {
      version: deps.version,
      ...getDoctorStatusReport(),
    });
  }

  if (path === "/update" && method === "GET") {
    if (process.env.RECALL_DISTRIBUTION === "mac-app-store") {
      return send(res, 200, {
        current_version: deps.version, update_available: false, managed_by: "mac-app-store",
      });
    }
    return send(res, 200, await releaseChecker.check(deps.version, url.searchParams.get("refresh") === "1"));
  }

  if (path === "/store/memory" && method === "POST"
      && process.env.RECALL_DISTRIBUTION === "mac-app-store") {
    const body = await parseBody(req);
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 8192) {
      return send(res, 400, { error: "A memory must contain 1 to 8192 characters." });
    }
    const repo = typeof body.repo === "string" && body.repo.trim() ? body.repo.trim() : null;
    const text = body.text.trim();
    const id = createMemory(db, {
      text, type: "rule", scope: repo ? "repo" : "global", repo,
      source: "user_correction", confidence: 1,
      evidence: [{ type: "session_correction", session: APP_SESSION, timestamp: new Date().toISOString(), context: text }],
    });
    safeIngestMemory(db, id);
    emitEvent("memory.created", { memory_id: id, repo, source: "manual" });
    return send(res, 201, { id });
  }

  // WebUI lifecycle: start/stop/status. The :7891 listener is opt-in; only
  // mounted when the user opens the dashboard from the menubar or CLI.
  if (path === "/webui/status" && method === "GET") {
    return send(res, 200, getWebUiStatus());
  }
  if (path === "/webui/start" && method === "POST") {
    const body = await parseBody(req).catch(() => ({}));
    const status = await startWebUi({
      port: typeof body.port === "number" ? body.port : undefined,
    });
    if (body.open !== false && status.url) {
      openInBrowser(status.url);
    }
    return send(res, 200, status);
  }
  if (path === "/webui/stop" && method === "POST") {
    const status = await stopWebUi();
    return send(res, 200, status);
  }

  // Dispatch wake: called by the capture hook after enqueuing a task.
  // Debounced 3s so a burst of hook calls collapses to one dispatch run.
  if (path === "/dispatch/wake" && method === "POST") {
    deps.wakeDispatcher();
    return send(res, 202, { status: "queued", debounce_ms: DISPATCH_WAKE_DEBOUNCE_MS });
  }

  return false;
}

function openInBrowser(url: string): void {
  // Per-platform default opener. macOS gets `open`, Linux `xdg-open`,
  // Windows `start`. Errors are swallowed: the daemon should not crash
  // because the user has no graphical session.
  const platform = process.platform;
  try {
    if (platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else if (platform === "win32") {
      spawn("explorer.exe", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch (err) {
    console.error("[recall] failed to open browser:", { url, error: err });
  }
}
