// Sentry error reporting first (no-op unless SENTRY_DSN is set).
import "./observability/instrument.js";
import { setCloudQueryBackgroundEnabled } from "./cloud/query-lookup.js";
import { Command } from "commander";
import { registerHarness2Commands } from "./cli/harness2.js";
import { registerCloudQueryCommands } from "./cli/cloud-query.js";
import { registerStoreCommands } from "./cli/store.js";
import { registerSetupCommands } from "./cli/setup.js";
export { defaultRecallAppPath } from "./cli/setup.js";
import { registerHookCommands } from "./cli/hook-commands.js";
import { registerMemoryCommands } from "./cli/memory.js";
import { registerHistorySyncCommands } from "./cli/history-sync.js";
import { registerEvalCommands } from "./cli/eval.js";
import { registerEmbeddingsCommands } from "./cli/embeddings.js";
import { registerSearchCommands } from "./cli/search.js";
import { registerGovernanceCommands } from "./cli/governance.js";
import { registerActivityCommands } from "./cli/activity.js";
import { registerServiceCommands } from "./cli/service.js";
import { registerGraphCommands } from "./cli/graph.js";
import { registerMaintenanceCommands } from "./cli/maintenance.js";
import { registerExplainCommands } from "./cli/explain.js";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");

const program = new Command();

program
  .name("recall")
  .description("Cross-tool coding memory and instruction compiler")
  .version(pkg.version);

registerHarness2Commands(program);
registerCloudQueryCommands(program);
registerStoreCommands(program);
registerSetupCommands(program);
registerHookCommands(program);
registerMemoryCommands(program);
registerHistorySyncCommands(program);
registerEvalCommands(program);
registerEmbeddingsCommands(program);
registerSearchCommands(program);
registerGovernanceCommands(program);
registerActivityCommands(program);
registerServiceCommands(program);
registerGraphCommands(program);
registerMaintenanceCommands(program);
registerExplainCommands(program);

export { program };

export function isDirectCliInvocation(moduleUrl: string, argvPath?: string): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argvPath);
  } catch {
    return false;
  }
}

if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  setCloudQueryBackgroundEnabled(false);
  await program.parseAsync(process.argv);
}
