import type { IncomingMessage, ServerResponse } from "node:http";
import type { RecallDb } from "../../db/client.js";
import { parseJsonBody } from "../body.js";
import { inferRepoSlugFromPath } from "../../repo/discovery.js";
import { safeIngestMemoryById } from "../../graph/ingest.js";

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  method: string;
  db: RecallDb;
}

export type RouteGroup = (ctx: RouteContext) => Promise<boolean>;

export function send(res: ServerResponse, status: number, data: any): true {
  res.statusCode = status;
  res.end(JSON.stringify(data));
  return true;
}

export const parseBody = parseJsonBody;

// Answers 400 when the body lacks a required non-empty string field and
// returns true so the route can stop. Without it the handler throws on the
// missing value, the client gets a 500 and Sentry records a false error.
export function rejectMissingFields(
  res: ServerResponse,
  body: Record<string, unknown>,
  fields: readonly string[],
): boolean {
  const missing = fields.filter((field) => {
    const value = body[field];
    return typeof value !== "string" || value.trim() === "";
  });
  if (missing.length === 0) return false;
  send(res, 400, { error: `missing required field(s): ${missing.join(", ")}` });
  return true;
}

export function resolveRepo(body: Record<string, any>): string | undefined {
  return body.repo ?? process.env.RECALL_REPO_OVERRIDE?.trim() ??
    inferRepoSlugFromPath(body.repo_path) ?? undefined;
}

export function safeIngestMemory(db: RecallDb, memoryId: string): void {
  safeIngestMemoryById(db, memoryId);
}
