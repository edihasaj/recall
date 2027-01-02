import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  antigravityHookCommand,
  antigravityHookFiles,
  antigravityHookProblem,
  installAntigravityHooks,
  isAntigravityDetected,
  registerAntigravityMcp,
  uninstallAntigravityHooks,
  unregisterAntigravityMcp,
} from "../src/agents/antigravity.js";
import { purgeLocalData } from "../src/data/purge.js";
import { inspectAgentInstalls } from "../src/doctor/report.js";
import { runRecallSetup } from "../src/setup/local.js";

const CLI = "/opt/recall/dist/cli.js";
const NODE = "/opt/recall/bin/node";
const MCP = "/opt/recall/dist/mcp.js";
const COMMAND = `'${NODE}' '/opt/recall/dist/antigravity-hook.js'`;

/** What another tool keeps in the same file. */
const OTHER = {
  "routed-antigravity": {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "routed pre", timeout: 5 }] }],
    PreInvocation: [{ type: "command", command: "routed pre-invocation", timeout: 5 }],
  },
};

let root: string;
let home: string;
let hooksFile: string;
let mcpFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "recall-antigravity-"));
  home = join(root, "home");
  mkdirSync(home);
  hooksFile = join(home, ".gemini", "config", "hooks.json");
  mcpFile = join(home, ".gemini", "config", "mcp_config.json");
  // Without the real `agy` of this machine.
  vi.stubEnv("PATH", "/usr/bin:/bin");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const read = (path: string) => JSON.parse(readFileSync(path, "utf-8"));

function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}

function t3Folder(account: string): string {
  const folder = join(home, ".t3", "userdata", "providers", "antigravity", account, "config");
  mkdirSync(folder, { recursive: true });
  return folder;
}

const install = (more: object = {}) => installAntigravityHooks({ homeDir: home, cliPath: CLI, nodePath: NODE, ...more });
const uninstall = () => uninstallAntigravityHooks({ homeDir: home });
const register = (more: object = {}) => registerAntigravityMcp({ homeDir: home, nodePath: NODE, mcpPath: MCP, ...more });

describe("where Antigravity is", () => {
  it("is found by its own folders, not by the one of the Gemini CLI", () => {
    mkdirSync(join(home, ".gemini"));
    expect(isAntigravityDetected(home)).toBe(false);
    mkdirSync(join(home, ".gemini", "antigravity-cli"));
    expect(isAntigravityDetected(home)).toBe(true);
  });

  it("reads the main file first, then the one of each account in T3 Code", () => {
    const [b, a] = [t3Folder("b"), t3Folder("a")];
    mkdirSync(join(dirname(dirname(a)), "without-a-config"));
    expect(antigravityHookFiles({ homeDir: home })).toEqual([hooksFile, join(a, "hooks.json"), join(b, "hooks.json")]);
  });

  it("lists a file once that several accounts link to", () => {
    write(hooksFile, {});
    symlinkSync(hooksFile, join(t3Folder("a"), "hooks.json"));
    expect(antigravityHookFiles({ homeDir: home })).toEqual([hooksFile]);
  });

  it("lists it once also while it is not there yet and only the links are", () => {
    mkdirSync(dirname(hooksFile), { recursive: true });
    symlinkSync(hooksFile, join(t3Folder("a"), "hooks.json"));
    mkdirSync(dirname(dirname(t3Folder("x"))), { recursive: true });
    rmSync(t3Folder("x"), { recursive: true });
    symlinkSync(dirname(hooksFile), join(home, ".t3", "userdata", "providers", "antigravity", "x", "config"));
    expect(antigravityHookFiles({ homeDir: home })).toEqual([hooksFile]);
  });

  it("is found in T3 Code, too, where an app without the path of the terminal looks for it", () => {
    t3Folder("a");
    expect(isAntigravityDetected(home)).toBe(true);
  });

  it("has a place of its own in a project", () => {
    expect(antigravityHookFiles({ homeDir: home, scope: "project", cwd: "/work/shop" })).toEqual(["/work/shop/.agents/hooks.json"]);
  });
});

describe("the hooks", () => {
  it("run before each call of the model, after a question card and at the end", () => {
    expect(install()).toMatchObject({ ok: true, changed: true });
    const hook = { type: "command", command: COMMAND, timeout: 30 };
    expect(read(hooksFile)).toEqual({
      recall: { PreInvocation: [hook], PostToolUse: [{ matcher: "ask_question", hooks: [hook] }], Stop: [hook] },
    });
  });

  it("leave the entries of other tools as they are, also when they go again", () => {
    write(hooksFile, OTHER);
    const before = readFileSync(hooksFile, "utf-8");
    expect(install()).toMatchObject({ ok: true, changed: true });
    expect(Object.keys(read(hooksFile))).toEqual(["routed-antigravity", "recall"]);
    expect(read(hooksFile)["routed-antigravity"]).toEqual(OTHER["routed-antigravity"]);
    expect(uninstall()).toMatchObject({ ok: true, changed: true, message: `Removed the Recall hooks from ${hooksFile}` });
    expect(readFileSync(hooksFile, "utf-8")).toBe(before);
    expect(uninstall()).toMatchObject({ ok: true, changed: false });
  });

  it("write nothing the second time, and the new path after a move of the program", () => {
    install();
    const files = readdirSync(dirname(hooksFile));
    expect(install()).toMatchObject({ ok: true, changed: false });
    expect(readdirSync(dirname(hooksFile))).toEqual(files);
    expect(install({ cliPath: "/other/dist/cli.js" })).toMatchObject({ ok: true, changed: true });
    expect(read(hooksFile).recall.Stop[0].command).toBe(`'${NODE}' '/other/dist/antigravity-hook.js'`);
  });

  it("keep a link a link and the file as private as it was", () => {
    const shared = join(root, "dotfiles", "hooks.json");
    write(shared, OTHER);
    chmodSync(shared, 0o600);
    mkdirSync(dirname(hooksFile), { recursive: true });
    symlinkSync(shared, hooksFile);
    symlinkSync(hooksFile, join(t3Folder("a"), "hooks.json"));
    expect(install()).toMatchObject({ ok: true, changed: true });
    expect(lstatSync(hooksFile).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(t3Folder("a"), "hooks.json")).isSymbolicLink()).toBe(true);
    expect(read(shared).recall).toBeTruthy();
    expect(statSync(shared).mode & 0o777).toBe(0o600);
  });

  it("go through a link to a file that is not there yet", () => {
    const shared = join(root, "dotfiles", "hooks.json");
    mkdirSync(dirname(hooksFile), { recursive: true });
    symlinkSync(shared, hooksFile);
    expect(install()).toMatchObject({ ok: true, changed: true });
    expect(lstatSync(hooksFile).isSymbolicLink()).toBe(true);
    expect(read(shared).recall).toBeTruthy();
  });

  it("come into each account of T3 Code that has a file of its own", () => {
    write(join(t3Folder("a"), "hooks.json"), OTHER);
    const empty = t3Folder("b");
    expect(install().message).toBe(`Installed the Recall hooks in ${hooksFile} and 2 more`);
    expect(Object.keys(read(join(t3Folder("a"), "hooks.json")))).toEqual(["routed-antigravity", "recall"]);
    expect(read(join(empty, "hooks.json")).recall).toBeTruthy();
  });

  it.each([
    ["broken JSON", "{ not json"],
    ["a list", "[]"],
    ["an entry with this name that runs something else", JSON.stringify({ recall: { Stop: [{ type: "command", command: "product-recalls --check" }] } })],
  ])("leave %s alone", (_what, text) => {
    write(hooksFile, text);
    const result = install();
    expect(result).toMatchObject({ ok: false, changed: false });
    expect(result.message).toContain(hooksFile);
    uninstall();
    expect(readFileSync(hooksFile, "utf-8")).toBe(text);
  });

  it("take an empty file for no hooks", () => {
    write(hooksFile, "");
    expect(install()).toMatchObject({ ok: true, changed: true });
    expect(read(hooksFile).recall).toBeTruthy();
  });

  it("stay switched off when the user has switched them off", () => {
    install();
    write(hooksFile, { recall: { ...read(hooksFile).recall, enabled: false } });
    expect(install({ cliPath: "/other/dist/cli.js" })).toMatchObject({ ok: true, changed: true });
    expect(read(hooksFile).recall.enabled).toBe(false);
  });

  it("start the program through the shell, whatever its path looks like", () => {
    const odd = join(root, "it's a \"path\" $HOME");
    write(join(odd, "node"), "#!/bin/sh\nprintf '%s|' \"$@\"\n");
    chmodSync(join(odd, "node"), 0o755);
    const run = (command: string) => execFileSync("sh", ["-c", command], { encoding: "utf-8" });
    expect(run(antigravityHookCommand(join(odd, "node"), join(odd, "hook.js")))).toBe(`${odd}/hook.js|`);
    expect(run(antigravityHookCommand(join(odd, "node"), join(odd, "hook.js"), false))).toBe(`${odd}/hook.js|--no-prompt-injection|`);
  });

  it("never begin with a quote for cmd.exe, because it would take off the first and the last one", () => {
    const command = (node: string, hook: string) => antigravityHookCommand(node, hook, true, "win32");
    expect(command("C:\\node\\node.exe", "C:\\npm\\antigravity-hook.js")).toBe("C:\\node\\node.exe C:\\npm\\antigravity-hook.js");
    expect(command("C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\Jane Doe\\antigravity-hook.js"))
      .toBe('call "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Jane Doe\\antigravity-hook.js"');
  });
});

describe("the MCP server", () => {
  it("starts as a process, or is the running service when that is wanted", () => {
    expect(register()).toMatchObject({ ok: true, changed: true });
    expect(read(mcpFile)).toEqual({ mcpServers: { recall: { command: NODE, args: [MCP] } } });
    expect(register()).toMatchObject({ ok: true, changed: false });
    register({ transport: "http", mcpUrl: "http://127.0.0.1:7899/mcp" });
    expect(read(mcpFile)).toEqual({ mcpServers: { recall: { serverUrl: "http://127.0.0.1:7899/mcp" } } });
  });

  it("keeps how it is reached, what the user set there, and the other servers", () => {
    write(mcpFile, {
      mcpServers: { other: { command: "other" }, recall: { url: "http://127.0.0.1:7890/mcp", disabled: true, timeoutSeconds: 60 } },
    });
    register();
    expect(read(mcpFile).mcpServers).toEqual({
      other: { command: "other" },
      recall: { disabled: true, timeoutSeconds: 60, serverUrl: "http://127.0.0.1:7890/mcp" },
    });
  });

  it("goes alone", () => {
    write(mcpFile, "");
    register();
    expect(unregisterAntigravityMcp({ homeDir: home })).toMatchObject({ ok: true, changed: true });
    expect(read(mcpFile)).toEqual({});
  });

  it("is not forced into a file that has another shape", () => {
    write(mcpFile, { mcpServers: ["other"] });
    const before = readFileSync(mcpFile, "utf-8");
    expect(register()).toMatchObject({ ok: false, changed: false });
    expect(readFileSync(mcpFile, "utf-8")).toBe(before);
  });
});

describe("recall setup", () => {
  function setup(more: object) {
    const appPath = join(root, "Recall.app");
    for (const file of ["bin/node", "dist/cli.js", "dist/mcp.js", "dist/antigravity-hook.js"]) {
      write(join(appPath, "Contents", "Resources", "Runtime", file), "");
    }
    vi.stubEnv("HOME", home);
    return runRecallSetup({ appPath, agent: ["antigravity"], ...more }).agents[0]!;
  }

  it("connects both, for the user or for one project", () => {
    expect(setup({})).toMatchObject({ hooks: { ok: true }, mcp: { ok: true } });
    expect(read(hooksFile).recall.Stop[0].command).toBe(
      `'${root}/Recall.app/Contents/Resources/Runtime/bin/node' '${root}/Recall.app/Contents/Resources/Runtime/dist/antigravity-hook.js'`,
    );
    expect(read(mcpFile).mcpServers.recall.args).toEqual([`${root}/Recall.app/Contents/Resources/Runtime/dist/mcp.js`]);

    const project = join(root, "shop");
    expect(setup({ scope: "project", cwd: project })).toMatchObject({ hooks: { ok: true }, mcp: { ok: true } });
    expect(readdirSync(join(project, ".agents")).sort()).toEqual(["hooks.json", "mcp_config.json"]);
  });

  it("only tells what it would do in a dry run, for each file", () => {
    const account = t3Folder("a");
    const result = setup({ dryRun: true });
    expect(result.hooks.message).toContain(`${hooksFile}, ${account}/hooks.json`);
    expect(result.mcp.message).toContain(`${mcpFile}, ${account}/mcp_config.json`);
    expect(existsSync(join(home, ".gemini"))).toBe(false);
    expect(readdirSync(account)).toEqual([]);
  });

  it("does one half when only that is wanted, and takes the hooks out again", () => {
    setup({ hooksOnly: true });
    expect(existsSync(mcpFile)).toBe(false);
    setup({ mcpOnly: true });
    setup({ hooksOnly: true, uninstallHooks: true });
    expect(read(hooksFile)).toEqual({});
    expect(read(mcpFile).mcpServers.recall).toBeTruthy();
  });
});

describe("recall doctor", () => {
  const found = () => inspectAgentInstalls(home).find((one) => one.agent === "antigravity");

  function installed(dist = join(home, "dist")): void {
    for (const file of ["cli.js", "antigravity-hook.js"]) write(join(dist, file), "");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    install({ cliPath: join(dist, "cli.js") });
    register();
  }

  it("does not name a program that is not there", () => {
    expect(found()).toBeUndefined();
  });

  it.each(["dist", "it's a \"dist\" of mine"])("has nothing to say when both are connected from %s", (folder) => {
    installed(join(home, folder));
    expect(found()).toMatchObject({ detected: true, hooks: true, mcp: true, notes: [] });
  });

  it("names each file without the hooks or the server", () => {
    installed();
    const other = t3Folder("a");
    expect(found()).toMatchObject({
      hooks: false,
      mcp: false,
      notes: [
        `No Recall hooks in ${other}/hooks.json — run \`recall setup\``,
        `Recall MCP server not registered in ${other}/mcp_config.json — run \`recall setup\``,
      ],
    });
  });

  it("says why hooks that stand there do not run", () => {
    installed();
    const good = read(hooksFile).recall;
    write(hooksFile, { recall: { ...good, enabled: false } });
    expect(found()).toMatchObject({ hooks: false, notes: [expect.stringContaining("switched off")] });
    write(hooksFile, { recall: { Stop: good.Stop } });
    expect(antigravityHookProblem(hooksFile)).toContain("not complete");
    write(hooksFile, { recall: good });
    rmSync(join(home, "dist", "antigravity-hook.js"));
    expect(found()).toMatchObject({ hooks: false, notes: [expect.stringContaining("no longer exists")] });
  });
});

describe("recall purge", () => {
  it("names the program in its plan", () => {
    const plan = purgeLocalData({ dataDir: join(home, "data"), dryRun: true, homeDir: home, repoRoots: [] });
    expect(plan.actions).toContainEqual(expect.objectContaining({
      category: "integration",
      target: "Antigravity hooks and Recall MCP",
      status: "planned",
    }));
  });
});
