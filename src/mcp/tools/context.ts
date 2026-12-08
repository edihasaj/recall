import type { RecallDb } from "../../db/client.js";
import type { ActivitySource } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ToolRegistrar = (name: string, description: string, schema: any, handler: (args: any, extra: any) => any) => void;

export interface ToolContext {
  db: RecallDb;
  tool: ToolRegistrar;
  mcpSource: () => ActivitySource;
}
