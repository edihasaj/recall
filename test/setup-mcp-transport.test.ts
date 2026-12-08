import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recallMcpUrl, registeredClaudeTransport, registeredCodexTransport, runRecallSetup } from "../src/setup/local.js";

function fixture(codexConfig: string, claudeJson?: unknown) {
  const home = mkdtempSync(join(tmpdir(), "recall-transport-home-"));
  const appPath = join(mkdtempSync(join(tmpdir(), "recall-app-")), "Recall.app");
  const runtime = join(appPath, "Contents", "Resources", "Runtime");
  mkdirSync(join(runtime, "bin"), { recursive: true });
  mkdirSync(join(runtime, "dist"), { recursive: true });
  for (const file of ["bin/node", "dist/cli.js", "dist/mcp.js"]) writeFileSync(join(runtime, file), "");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), codexConfig);
  writeFileSync(join(home, ".claude", "settings.json"), "{}\n");
  if (claudeJson) writeFileSync(join(home, ".claude.json"), JSON.stringify(claudeJson));
  const bin = mkdtempSync(join(tmpdir(), "recall-agent-stub-"));
  for (const name of ["codex", "claude"]) {
    writeFileSync(join(bin, name), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(join(bin, name), 0o755);
  }
  return { home, appPath, bin, runtime };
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

const adds = (calls: { command: string; args: string[] }[]) => calls.filter((call) => call.args[1] === "add");

type Call = { command: string; args: string[]; configDir?: string };

function profile(home: string, name: string, recall?: unknown) {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".claude.json"), JSON.stringify(recall ? { mcpServers: { recall } } : {}));
  return dir;
}

function claudeAdds(calls: Call[]) {
  return calls.filter((call) => call.command === "claude" && call.args[1] === "add");
}

describe("Recall MCP transport in setup", () => {
  it("registers the daemon's shared HTTP endpoint with --mcp-transport http", () => {
    const f = fixture('model = "x"\n');
    const calls: { command: string; args: string[] }[] = [];
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, mcpTransport: "http", daemonPort: 7899,
      runner: (command, args) => { calls.push({ command, args }); } }));
    expect(adds(calls).sort((a, b) => a.command.localeCompare(b.command))).toEqual([
      { command: "claude", args: ["mcp", "add", "--transport", "http", "-s", "user", "recall", "http://127.0.0.1:7899/mcp"] },
      { command: "codex", args: ["mcp", "add", "recall", "--url", "http://127.0.0.1:7899/mcp"] },
    ]);
  });

  it("keeps an existing HTTP registration when re-run without a transport (doctor --fix)", () => {
    const f = fixture('[mcp_servers.recall]\nurl = "http://127.0.0.1:7890/mcp"\n\n[mcp_servers.other]\ncommand = "x"\n',
      { mcpServers: { recall: { type: "http", url: "http://127.0.0.1:7890/mcp" } } });
    const calls: { command: string; args: string[] }[] = [];
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: (command, args) => { calls.push({ command, args }); } }));
    expect(adds(calls).map((call) => call.args.includes("--url") || call.args.includes("--transport"))).toEqual([true, true]);
  });

  it("keeps stdio for existing stdio and new registrations", () => {
    const f = fixture('[mcp_servers.recall]\ncommand = "/x/node"\nargs = ["/x/mcp.js"]\n');
    const calls: { command: string; args: string[] }[] = [];
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, runner: (command, args) => { calls.push({ command, args }); } }));
    expect(adds(calls).every((call) => call.args.at(-1) === join(f.runtime, "dist", "mcp.js"))).toBe(true);
  });

  it("registers named Claude profiles through their own CLAUDE_CONFIG_DIR", () => {
    const f = fixture('model = "x"\n');
    const primary = profile(f.home, ".claude-primary", { type: "stdio", command: "/x/node", args: ["/x/mcp.js"] });
    const secondary = profile(f.home, ".claude-secondary");
    profile(f.home, ".claude-primary.bak", { type: "stdio", command: "/x/node" });
    mkdirSync(join(f.home, ".claude-empty"), { recursive: true });
    const calls: Call[] = [];
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true, mcpTransport: "http", daemonPort: 7899,
      runner: (command, args, options) => { calls.push({ command, args, configDir: options?.env?.CLAUDE_CONFIG_DIR }); } }));
    const http = ["mcp", "add", "--transport", "http", "-s", "user", "recall", "http://127.0.0.1:7899/mcp"];
    expect(claudeAdds(calls)).toEqual([
      { command: "claude", args: http, configDir: undefined },
      { command: "claude", args: http, configDir: primary },
      { command: "claude", args: http, configDir: secondary },
    ]);
  });

  it("keeps each profile's own transport when no transport is requested", () => {
    const f = fixture('model = "x"\n', { mcpServers: { recall: { type: "http", url: "http://127.0.0.1:7890/mcp" } } });
    const stdioProfile = profile(f.home, ".claude-tertiary", { type: "stdio", command: "/x/node", args: ["/x/mcp.js"] });
    const calls: Call[] = [];
    withEnv(f.home, f.bin, () => runRecallSetup({ appPath: f.appPath, mcpOnly: true,
      runner: (command, args, options) => { calls.push({ command, args, configDir: options?.env?.CLAUDE_CONFIG_DIR }); } }));
    const [native, tertiary] = claudeAdds(calls);
    expect(native).toMatchObject({ configDir: undefined, args: expect.arrayContaining(["--transport", "http"]) });
    expect(tertiary).toMatchObject({ configDir: stdioProfile, args: expect.arrayContaining([join(f.runtime, "dist", "mcp.js")]) });
  });

  it("registers ~/.claude.json even when setup inherits a profile's CLAUDE_CONFIG_DIR", () => {
    const f = fixture('model = "x"\n');
    const calls: Call[] = [];
    withEnv(f.home, f.bin, () => {
      process.env.CLAUDE_CONFIG_DIR = join(f.home, ".claude-primary");
      runRecallSetup({ appPath: f.appPath, mcpOnly: true, mcpTransport: "http",
        runner: (command, args, options) => { calls.push({ command, args, configDir: options?.env?.CLAUDE_CONFIG_DIR }); } });
    });
    expect(claudeAdds(calls).map((call) => call.configDir)).toEqual([undefined]);
  });

  it("reads the registered transport only from the recall block", () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-transport-"));
    const config = join(dir, "config.toml");
    writeFileSync(config, '[mcp_servers.recall]\ncommand = "node"\n\n[mcp_servers.zapfeed]\nurl = "https://zapfeed.io/api/mcp"\n');
    expect(registeredCodexTransport(config)).toBe("stdio");
    writeFileSync(config, '[mcp_servers.zapfeed]\nurl = "https://zapfeed.io/api/mcp"\n');
    expect(registeredCodexTransport(config)).toBeUndefined();
    expect(registeredClaudeTransport(dir)).toBeUndefined();
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ mcpServers: { recall: { command: "node", args: [] } } }));
    expect(registeredClaudeTransport(dir)).toBe("stdio");
    expect(recallMcpUrl(7890)).toBe("http://127.0.0.1:7890/mcp");
  });
});
