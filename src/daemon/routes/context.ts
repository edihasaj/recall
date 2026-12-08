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

export function resolveRepo(body: Record<string, any>): string | undefined {
  return body.repo ?? process.env.RECALL_REPO_OVERRIDE?.trim() ??
    inferRepoSlugFromPath(body.repo_path) ?? undefined;
}

export function safeIngestMemory(db: RecallDb, memoryId: string): void {
  safeIngestMemoryById(db, memoryId);
}
