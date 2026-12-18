import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { initDb, type RecallDb } from "../db/client.js";
import { tagActivitySource } from "../types.js";
import { createActivityEvent } from "../models/activity.js";
import { registerTemporalTools } from "../temporal/mcp.js";
import type { ToolContext } from "./tools/context.js";
import { registerMemoryTools } from "./tools/memory.js";
import { registerSignalTools } from "./tools/signals.js";
import { registerGovernanceTools } from "./tools/governance.js";
import { registerActivityTools } from "./tools/activity.js";
import { registerMaintenanceTools } from "./tools/maintenance.js";
import { registerGraphTools } from "./tools/graph.js";

// The stdio entry point must answer `initialize` and `tools/list` before
// SQLite opens: initDb() can wait on busy_timeout (15 s) behind the daemon's
// maintenance, a large WAL checkpoint, or migrations, and Codex kills an MCP
// server whose initialize reply takes over 30 s. Tool registration only
// captures db inside handler closures (verified across temporal/memory/
// signals/governance/activity/maintenance/graph tools), so a memoizing proxy
// defers the open to the first real tool call.
function lazyInitDb(): RecallDb {
  let real: RecallDb | undefined;
  const load = () => (real ??= initDb());
  const handler: ProxyHandler<RecallDb> = {
    get(_target, prop) {
      const db = load();
      const value = Reflect.get(db, prop, db);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(db) : value;
    },
    set(_target, prop, value) {
      return Reflect.set(load(), prop, value);
    },
    has(_target, prop) {
      return Reflect.has(load(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(load());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(load(), prop);
      if (desc) desc.configurable = true;
      return desc;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(load());
    },
  };
  return new Proxy({} as RecallDb, handler);
}

export function createRecallMcpServer(db: RecallDb = lazyInitDb()) {
  const server = new McpServer({
    name: "recall",
    version: "0.5.0",
  });

  const mcpClientContext = new AsyncLocalStorage<{ name?: string }>();

  function mcpSource() {
    return tagActivitySource("mcp", mcpClientContext.getStore()?.name);
  }

  function resolveCurrentClientName(): string | undefined {
    return server.server.getClientVersion()?.name;
  }

  function summarizeArgs(args: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "string") {
        out[k] = v.length > 200 ? `${v.slice(0, 200)}…(len=${v.length})` : v;
      } else if (typeof v === "number" || typeof v === "boolean") {
        out[k] = v;
      } else if (Array.isArray(v)) {
        out[k] = { array_length: v.length };
      } else if (typeof v === "object") {
        out[k] = { object_keys: Object.keys(v as object).length };
      }
    }
    return out;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function tool(name: string, description: string, schema: any, handler: (args: any, extra: any) => any) {
    server.tool(name, description, schema, async (args: Record<string, unknown>, extra: unknown) => {
      const start = Date.now();
      let ok = true;
      let errorMessage: string | undefined;
      return mcpClientContext.run({ name: resolveCurrentClientName() }, async () => {
        try {
          return await handler(args, extra);
        } catch (err) {
          ok = false;
          errorMessage = err instanceof Error ? err.message : String(err);
          throw err;
        } finally {
          try {
            createActivityEvent(db, {
              session_id: typeof args.session_id === "string" ? args.session_id : null,
              repo: typeof args.repo === "string" ? args.repo : null,
              path: typeof args.path === "string" ? args.path : null,
              source: mcpSource(),
              event_type: "tool_call",
              request: { tool: name, args: summarizeArgs(args) },
              result: {
                ok,
                duration_ms: Date.now() - start,
                ...(errorMessage ? { error: errorMessage } : {}),
              },
            });
          } catch {
            // telemetry must never break a tool call
          }
        }
      });
    });
  }

  // --- Tools ---

  registerTemporalTools(server, db);

  const ctx: ToolContext = { db, tool, mcpSource };
  registerMemoryTools(ctx);
  registerSignalTools(ctx);
  registerGovernanceTools(ctx);
  registerActivityTools(ctx);
  registerMaintenanceTools(ctx);
  registerGraphTools(ctx);
  return server;
}
