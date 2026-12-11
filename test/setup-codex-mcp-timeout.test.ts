import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runRecallSetup } from "../src/setup/local.js";

function fixture(codexConfig: string) {
  const home = mkdtempSync(join(tmpdir(), "recall-codex-timeout-home-"));
  const appPath = join(mkdtempSync(join(tmpdir(), "recall-codex-timeout-app-")), "Recall.app");
  const runtime = join(appPath, "Contents", "Resources", "Runtime");
  mkdirSync(join(runtime, "bin"), { recursive: true });
  mkdirSync(join(runtime, "dist"), { recursive: true });
  for (const file of ["bin/node", "dist/cli.js", "dist/mcp.js"]) writeFileSync(join(runtime, file), "");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), codexConfig);
  writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
  const bin = mkdtempSync(join(tmpdir(), "recall-codex-timeout-bin-"));
  for (const name of ["codex", "claude"]) {
    writeFileSync(join(bin, name), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(join(bin, name), 0o755);
  }
  return { home, appPath, bin, config: join(home, ".codex", "config.toml") };
}

function withEnv<T>(home: string, bin: string, run: () => T): T {
  const saved = {
    HOME: process.env.HOME, PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME,
    RECALL_CODEX_HOMES: process.env.RECALL_CODEX_HOMES, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    RECALL_CLAUDE_CONFIG_DIRS: process.env.RECALL_CLAUDE_CONFIG_DIRS,
  };
  process.env.HOME = home; process.env.PATH = `${bin}:/usr/bin:/bin`;
  delete process.env.CODEX_HOME; delete process.env.RECALL_CODEX_HOMES;
  delete process.env.CLAUDE_CONFIG_DIR; delete process.env.RECALL_CLAUDE_CONFIG_DIRS;
  try { return run(); } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

const noopRunner = () => {};

// Mimics `codex mcp remove/add recall`: drop the block, then append a fresh one
// without startup_timeout_sec, as Codex 0.174 does.
const RECALL_BLOCK = /^\[mcp_servers\.recall\]\s*\n(?:(?!\[).*\n?)*/m;
function codexRunner(command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) {
  if (command !== "codex" || args[0] !== "mcp") return;
  const config = join(options?.env?.CODEX_HOME ?? "", "config.toml");
  const raw = read(config);
  if (args[1] === "remove") writeFileSync(config, raw.replace(RECALL_BLOCK, ""));
  if (args[1] === "add") {
    writeFileSync(config, `${raw.trimEnd()}\n\n[mcp_servers.recall]\ncommand = "node"\nargs = ["mcp.js"]\n`);
  }
}
const read = (path: string) => readFileSync(path, "utf8");

describe("Recall setup Codex MCP startup timeout", () => {
  it("adds startup_timeout_sec = 60 to the recall block for stdio", () => {
    const f = fixture('model = "x"\n');
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: codexRunner }));
    const config = read(f.config);
    expect(config).toMatch(/^\[mcp_servers\.recall\]\ncommand = "node"\nargs = \["mcp\.js"\]\nstartup_timeout_sec = 60$/m);
    expect(config).toContain('model = "x"');
  });

  it("is idempotent across repeated setups", () => {
    const f = fixture('model = "x"\n');
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: codexRunner }));
    const first = read(f.config);
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: codexRunner }));
    expect(read(f.config)).toBe(first);
    expect(first.match(/startup_timeout_sec/g)).toHaveLength(1);
  });

  it("leaves a config without a recall block untouched", () => {
    const f = fixture('model = "x"\n');
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: noopRunner }));
    expect(read(f.config)).toBe('model = "x"\n');
  });

  it("inserts the key inside an existing recall block, not after later tables", () => {
    const f = fixture('[mcp_servers.recall]\ncommand = "/x/node"\nargs = ["/x/mcp.js"]\n\n[mcp_servers.other]\ncommand = "y"\n');
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: noopRunner }));
    const config = read(f.config);
    expect(config.indexOf("startup_timeout_sec = 60")).toBeLessThan(config.indexOf("[mcp_servers.other]"));
    expect(config.match(/startup_timeout_sec/g)).toHaveLength(1);
  });

  it("keeps a larger user-set value", () => {
    const f = fixture('[mcp_servers.recall]\ncommand = "/x/node"\nstartup_timeout_sec = 120\n');
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: noopRunner }));
    const config = read(f.config);
    expect(config).toContain("startup_timeout_sec = 120");
    expect(config).not.toContain("startup_timeout_sec = 60");
  });

  it("raises a smaller value to 60", () => {
    const f = fixture('[mcp_servers.recall]\ncommand = "/x/node"\nstartup_timeout_sec = 5\n');
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: noopRunner }));
    expect(read(f.config)).toContain("startup_timeout_sec = 60");
  });

  it("does not touch config.toml for the http transport", () => {
    const f = fixture('model = "x"\n');
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, mcpTransport: "http", daemonPort: 7899, runner: noopRunner }));
    expect(read(f.config)).toBe('model = "x"\n');
  });

  it("describes the timeout in a dry run without writing", () => {
    const f = fixture('model = "x"\n');
    let message = "";
    withEnv(f.home, f.bin, () => {
      const result = runRecallSetup({ appPath: f.appPath, mcpOnly: true, dryRun: true, runner: () => { throw new Error("must not run"); } });
      message = result.agents.find((agent) => agent.agent === "codex")?.mcp.message ?? "";
    });
    expect(read(f.config)).toBe('model = "x"\n');
    expect(message).toContain("startup_timeout_sec = 60");
  });
});
