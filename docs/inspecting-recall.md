---
summary: "How to inspect the installed Recall app, daemon, MCP wiring, logs, and the current production setup."
read_when:
  - Checking whether Recall.app or the bundled daemon is healthy.
  - Verifying Codex/Claude MCP integration.
  - Debugging crashes, launchd issues, or missing memory writes.
  - Diagnosing update checks or in-app upgrades.
---

# Inspecting Recall

## Current Setup

- Production app: `/Applications/Recall.app`
- Login item: Recall.app main app, enabled by default when launched from `/Applications`
- Dock icon: visible while the dashboard is open. Closing the dashboard hides
  the temporary icon and leaves Recall running. **Show Dock Icon** keeps it
  visible after closing; **Show Menu Bar Icon** controls the tray separately.
- LaunchAgent label: `com.recall.daemon`
- Default daemon URL: `http://localhost:7890`
- Data dir: `~/.recall`
- Logs:
  - `~/.recall/logs/daemon.stdout.log`
  - `~/.recall/logs/daemon.stderr.log`
- Codex MCP config: `~/.codex/config.toml`
- Claude MCP config: `~/.claude/settings.json`
- Antigravity: `~/.gemini/config/hooks.json` and `~/.gemini/config/mcp_config.json`

## What Was Shipped

- Recall is now a macOS app bundle, not just repo-local dev scripts.
- The app embeds its own Node runtime plus Recall runtime files.
- The app manages the bundled daemon through launchd.
- Recall MCP is configured globally for Codex, Claude and Antigravity.
- `.recall/context.md` remains optional export/fallback only; MCP is the primary path.
- Global `agent-scripts` guidance now tells agents to:
  - query Recall MCP before repo-specific assumptions
  - report corrections/review feedback back to Recall MCP

## Quick Health Checks

Daemon start retries a job removed during bootstrap/kickstart and reports the
original bootstrap error if loading fails. The macOS app queues install, start,
stop, restart and automatic recovery commands so they cannot unload each
other's jobs. An existing loaded job is reused without rewriting its plist.

Check daemon health:

```bash
curl -s http://localhost:7890/health
```

Check release availability:

```bash
curl -s http://localhost:7890/update
```

The app and tray show an update only after all platform assets are uploaded.
The daemon caches successful release checks for 30 minutes; a manual check uses
`/update?refresh=1` and limits repeated network requests to once per minute.
Failed checks retain their error until a successful retry, with a one-minute
retry interval. A cached release stays available during a network failure;
the Updates tab does not claim Recall is current after a failed check.
Release checks have an eight-second deadline covering both the request and
response body. Even a request that ignores cancellation cannot leave `/update`
waiting indefinitely. On older versions, a daemon restart clears that stuck
request; check GitHub connectivity and `/update?refresh=1` afterward.
On macOS, Recall.app runs `brew update` and `brew fetch --cask recall` before
it quits, then saves a fresh database backup under `~/.recall/backups/`. The
helper installs the downloaded cask while the app is closed. Progress and
failures go to `~/.recall/logs/update.log`. The helper records `success` or
`failed` in `~/.recall/updates/result` and restarts the app in the background.

Every updater restarts Recall with `open -g … --args --background`. That start
shows no dashboard and no Dock icon, also when the update failed or the
dashboard was open before. A script that replaces the app should do the same:
`open -g` alone still shows the window. Helpers of 2.3.0 and older do not pass
the flag, so a result file younger than two minutes has the same effect.
Opening Recall by hand shows the dashboard as before.

Direct downloads installed at `/Applications/Recall.app` also support
**Install & Restart** when the app and Applications folder are writable.
Recall downloads the tagged archive before quitting, checks its SHA-256,
verifies the Recall bundle ID and Applifyer developer team, and asks Gatekeeper
to assess it. The helper swaps the app on the same filesystem and checks the
live daemon version. A startup failure restores the previous app and restarts
its daemon. Local memories stay in `~/.recall`, with a fresh backup made before
the swap. An app in another folder or a protected Applications folder shows
**Download Update** with a manual install explanation.

From 2.0.19, Recall.app installs a ready update by itself: when the daemon
reports a complete release that this copy can install, the app runs the same
verified update without a click and is back in the background in about ten
seconds. It checks every 30 minutes. A version whose update failed on this Mac is never retried
automatically, so a bad release cannot restart Recall in a loop; **Install &
Restart** still works. Turn this off with **Install updates automatically** in
the Updates tab. Versions before 2.0.19 need one last manual update.

Versions through 2.0.2 only supported Homebrew updates. A direct installation
of those versions needs one manual download to get the new updater. Verify the
archive with `shasum -a 256 -c Recall.app.zip.sha256`, quit Recall, replace the
app in `/Applications`, then reopen it. Do not delete `~/.recall`.

`recall daemon start` leaves a running daemon alone. If the app reopens slowly,
check launchd for a respawn throttle:

```bash
/usr/bin/log show --last 10m --info --style compact \
  --predicate 'process == "launchd" AND subsystem CONTAINS "com.recall.daemon"' |
  grep -E "throttle|Successfully spawned"
```

## App-associated launchd identity

Recall associates its LaunchAgent with `com.edihasaj.recall` only when both the
canonical Node binary and daemon script resolve inside the same
`Recall.app/Contents/Resources/Runtime` and that app's `Info.plist` has the
expected bundle ID. A custom Node path, custom daemon script, external runtime,
or a bundle with another ID is intentionally not associated.

To migrate a pre-association plist after installing a current Recall.app, run
one explicit command:

```bash
/Applications/Recall.app/Contents/Resources/Runtime/bin/recall daemon start
# or, when the service is not loaded:
/Applications/Recall.app/Contents/Resources/Runtime/bin/recall daemon install \
  --node-path /Applications/Recall.app/Contents/Resources/Runtime/bin/node \
  --daemon-script /Applications/Recall.app/Contents/Resources/Runtime/dist/daemon.js
```

`daemon start` updates only the static plist metadata and preserves its existing
label, environment, and other settings. It does not unload or reload an already
loaded daemon. `daemon install` is explicit configuration: it rewrites the
plist and reloads it, so pass any custom port, data directory, runtime, or other
desired settings again. The association becomes active after the next planned
reload; that can be this explicit install or a later normal
`bootout`/`bootstrap` update. macOS may ask for first approval again after that
identity migration, and macOS may require initial approval at that point.
Recall.app also reuses a healthy daemon without invoking the CLI; opening the
app alone is therefore not a migration command.

## Scheduling priority

The LaunchAgent sets `ProcessType` to `Interactive`. Without that key, launchd
applies light CPU and I/O limits. On a heavily loaded Mac the daemon then gets
too little CPU to answer MCP calls, and agents report startup timeouts.
`daemon start` adds the key to an older plist that lacks it, through the same
metadata migration as the app association above, and it takes effect after the
next reload. The app updater's stop and restart is such a reload. A
`ProcessType` already present in the plist is left as it is.

`launchctl print` shows the class in effect. The throttled default reads
`spawn type = daemon (3)`; an unthrottled daemon reads
`spawn type = interactive (4)`:

```bash
launchctl print "gui/$(id -u)/com.recall.daemon" | grep "spawn type"
```

Windows updates run in a separate PowerShell window and back up the database
under `%USERPROFILE%\.recall\backups\` before replacing the tray.

Check the setup report used by the Windows tray:

```bash
curl -s http://localhost:7890/doctor
```

The report includes the daemon version, database path, detected agent wiring,
and upgrade signal. Use `recall doctor` for the full database and OS audit.
A detected Codex install also reports
`hook_trust_missing: true` when its Recall hooks lack trust keys. Review those
hooks in Codex with `/hooks` before treating setup as ready.

Check launchd status via the bundled runtime:

```bash
/Applications/Recall.app/Contents/Resources/Runtime/bin/node \
  /Applications/Recall.app/Contents/Resources/Runtime/dist/cli.js daemon status
```

Check the listener:

```bash
lsof -nP -iTCP:7890 -sTCP:LISTEN
```

## Reliability Verdict

`recall reliability` measures repo attribution, emission and outcome coverage,
retrieval observations, and the candidate backlog over the last 14 days. The
daemon now runs the same report about two minutes after it starts and then once
every 24 hours. It saves the result so that a failure lasting for weeks is
visible without anyone running the command.

The verdict is stored in `~/.recall/reliability-verdict.json`, next to
`recall.db`, so it follows `RECALL_DATA_DIR`. The file is written atomically
with owner-only permissions. A missing or corrupt file is treated as "no
verdict yet".

| Field | Meaning |
| --- | --- |
| `computed_at` | When the daemon measured the 14-day window. |
| `overall` | `pass`, `warn`, or `fail`; any failing check fails the verdict. |
| `checks` | Each check's `name`, `status`, measured `value`, and `target`. |
| `first_fail_at` | Start of the current run of `fail` verdicts, or `null`. |
| `consecutive_fail_days` | Number of UTC calendar days with a `fail` verdict in the current run. |
| `sustained_fail` | `true` once consecutive observed failures span at least 7 days. |
| `last_notified_at` | Last macOS notification about a sustained failure. |

A missed UTC day or a backward clock change starts a new failure streak.
Daemon downtime is missing evidence and cannot establish sustained failure.

A `fail` that follows a `fail` keeps the earlier `first_fail_at`. Any `pass` or
`warn` resets the run.

Read the latest verdict from the daemon or from doctor:

```bash
curl -s http://localhost:7890/health | jq .reliability_verdict
recall doctor
```

`recall doctor` prints a `## Reliability` section with the overall result, how
long it has failed (for example `FAIL since 2026-10-10 (3 days)`), and every
failing or warning check with its value, target, and a hint about the likely
cause. A verdict older than 48 hours is marked `STALE`, which usually means the
daemon is not running.

When a failure has lasted 7 days or more, every daemon run writes
`[recall] reliability FAIL for N days: <failing checks>` to
`daemon.stderr.log`. The daemon itself never posts desktop notifications. On
macOS the Recall app reads `/health` and shows one native "Recall"
notification, at most once every 24 hours, when the daemon reports
`reliability_verdict_notify: true`. The first notification asks for
notification permission.

Environment flags:

- `RECALL_RELIABILITY_VERDICT_ENABLED=false` stops the daily computation.
  `/health` and doctor still show the last saved verdict.
- `RECALL_RELIABILITY_VERDICT_NOTIFY=false` keeps the log line but tells the
  Recall app not to notify. Notifications are always off under a test runner.
- `RECALL_RELIABILITY_VERDICT_DELAY_SECONDS` (default 120) and
  `RECALL_RELIABILITY_VERDICT_INTERVAL_SECONDS` (default 86400, minimum 300)
  change the timing.

## Open Logs

Tail daemon logs:

```bash
tail -f ~/.recall/logs/daemon.stdout.log ~/.recall/logs/daemon.stderr.log
```

Open the data folder:

```bash
open ~/.recall
open ~/.recall/logs
```

## Crash Reports

Distinguish process crashes from resource diagnostics and expected service
restarts. A macOS `.diag` report saying `Action taken: none` is not a crash.
Check the responsible application and executable path in `.ips` reports;
another application's Node process is not necessarily Recall.

A macOS dialog saying Apple could not verify `Recall.app` is a Gatekeeper
launch block, not an app crash. Check the path that macOS selected. A local
unsigned Xcode Debug build can appear beside the notarized app in Spotlight.
Xcode builds now go to the repo's `build/DerivedData.noindex` directory, which
Spotlight excludes. Existing copies may still be registered. Run
`recall doctor` to list them, then `recall doctor --fix` to remove those
registrations without deleting files. Open `/Applications/Recall.app` by its
full path and check it with `spctl -a -vv -t execute /Applications/Recall.app`.
Keep the quarantine attribute on a signed release so Gatekeeper can assess it.

If Recall was moved to Trash, Homebrew can still record it as installed even
though `/Applications/Recall.app` is missing. Restore it with:

```bash
brew trust --cask edihasaj/tap/recall
brew reinstall --cask edihasaj/tap/recall
open /Applications/Recall.app
```

Homebrew trust applies to the package definition. macOS assesses the app
separately. A fresh signed install may wait for an Open confirmation before
its bundled Node runtime can start. Complete that prompt, then check `/health`.
Reinstalling the cask preserves `~/.recall`; do not use `brew uninstall --zap`
for this recovery, because the cask's zap removes that data directory.

Recall 1.4.3 contains dashboard file-read failures within the HTTP request and
serializes dashboard start/stop operations. An unavailable bundle returns 503;
the daemon stays running and can serve the repaired bundle without a restart.
Stopping the dashboard also closes existing clients so an abandoned browser
connection cannot hold the listener open.

Recall 1.4.4 adds Windows tray recovery after an unexpected daemon exit, with
one-to-thirty-second backoff. Intentional Stop or Quit disables recovery. The
tray log records unexpected exits and retry delays; verify both the replacement
process ID and `/health` after a controlled recovery test.

On platforms without a packaged sqlite-vec extension, such as native ARM64
Windows, retrieval falls back to lexical matching. `/health` reports
`retrieval_mode: "lexical"` and the native-extension reason. This avoids
repeated background failures; semantic vector search remains unavailable on
that platform until a compatible extension is installed.

On Linux, inspect `systemctl --user show recall-daemon -p NRestarts
-p ExecMainStatus` and the matching journal interval. After testing on a copy
of real data, compare process IDs, request errors, latency, and memory across
the observation window. A passing check is evidence for that window, not a
guarantee against every future crash.

Find Recall.app crash reports:

```bash
ls -t ~/Library/Logs/DiagnosticReports/Recall* | head
```

Open the newest crash report:

```bash
open "$(ls -t ~/Library/Logs/DiagnosticReports/Recall* | head -n 1)"
```

## Inspect MCP Wiring

Recall reaches Codex, Claude Code and Antigravity over one of two MCP transports:

| Transport | Registration | Processes |
| --- | --- | --- |
| `stdio` (default for new setups) | `Runtime/bin/node Runtime/dist/mcp.js` | one `mcp.js` per loaded chat and sub-agent |
| `http` | `http://127.0.0.1:7890/mcp` on the daemon | none; every chat is a session on the running daemon |

Switch with `recall setup --mcp-transport http` (or `stdio`); `--daemon-port`
follows `RECALL_PORT`. A later `recall setup` or `recall doctor --fix` without
the flag keeps whichever transport each agent already uses.

Named Claude Code profiles, such as `~/.claude-primary` selected through
`CLAUDE_CONFIG_DIR`, keep their own `.claude.json`. Setup registers Recall in
each `~/.claude-*` directory that holds one, skipping backup-suffixed names,
with the same rule: the requested transport, else the profile's current one.
Set `RECALL_CLAUDE_CONFIG_DIRS` to a `:`/`,` separated list to override
discovery. Sessions already running keep their old `mcp.js` until they restart. The HTTP transport
needs the daemon running, which Recall.app keeps alive; while it is down,
chats have no Recall tools until it returns.

Over HTTP each chat gets its own MCP session at `initialize`, so activity keeps
the client's name (`mcp:codex-mcp-client`, `mcp:claude-code`) as with stdio.
A session unused for 24 hours is closed, and at most 256 stay open (the least
recently used closes first). A client whose session closed gets HTTP 404 and
starts a new one. The endpoint accepts loopback requests only.

Codex:

```bash
codex mcp get recall
```

Claude:

```bash
claude mcp get recall
```

Direct config grep:

```bash
rg -n "mcp_servers.recall|Runtime/bin/node|dist/mcp.js" ~/.codex/config.toml
rg -n '"mcpServers"|dist/mcp.js|Runtime/bin/node|localhost:7890/mcp' ~/.claude/settings.json ~/.claude.json
```

Inspect setup planning / uninstall:

```bash
recall setup --dry-run
recall setup --scope project --dry-run
recall setup --uninstall-hooks --dry-run
```

Inspect hook telemetry:

```bash
recall hook stats
recall hook stats --agent claude-code
recall hook stats --json
```

## Inspect Stored Memory

List known repos:

```bash
recall repos
```

List memories for one repo:

```bash
recall list -r owner/repo
```

Recent activity:

```bash
recall activity -n 20
recall sessions -n 20
```

What became of something you told an agent:

```bash
recall explain                       # the ten most recent prompts and corrections
recall explain "use pnpm"            # the ones that contain this text
recall explain "use pnpm" --json
```

Each answer says why the sentence was or was not saved, and names the memory
with the state it has now:

- **Saved** or **Not saved again**: Recall had the memory at that time. Below it
  is its state today. A `candidate` is not used in answers yet. It becomes
  `active` when you say the same in another session or confirm it. A `merged`
  memory names the one it is now part of, which is listed as well, and a
  `deleted` one is gone.
- **Not saved**: with the reason, for example a question, pasted output, an
  agent's own text, an instruction for that session only, a password in it, or
  wording without the mark of a lasting rule.
- **About another part of it**: the text held several rules, and this is why
  another one of them was not saved.
- **Handed to a model**: with how far the extraction got. Without a connected
  model it keeps waiting.

The command only reads. The reasons are part of the activity entries
(`capture_skipped` on a prompt, `reason_code` and `unsaved_reason_codes` on a
correction), so they go when the activity goes. A correction from before this
version is shown without a reason. An older prompt that never reached capture is
not listed.

HTTP activity:

```bash
curl -s 'http://localhost:7890/activity?limit=20'
curl -s 'http://localhost:7890/sessions?limit=20'
```

## Embeddings

Recall now runs local embeddings by default. Useful overrides:

```bash
RECALL_EMBEDDING_PROVIDER=multilingual-e5
RECALL_EMBEDDING_DIMS=384
RECALL_EMBEDDINGS_DISABLED=true
```

Quick checks:

```bash
recall doctor
recall embeddings setup
recall embeddings info
recall embeddings verify
recall search -r owner/repo "pnpm"
```

## How Memory Writes Happen

Read path:

- `query`

Write path:

- `report_correction`
- `capture_correction`
- `report_review`
- `signal_outcome`
- `session_end`

So Recall memory improves only when the agent actually calls those MCP tools.

## If Something Breaks

1. Confirm `/Applications/Recall.app` exists.
2. Confirm launchd points at the app-bundled runtime, not repo-local dev paths.
3. Check `curl -s http://localhost:7890/health`.
4. If using HTTP MCP, check `http://localhost:7890/mcp` is configured as an MCP endpoint, not as a REST endpoint.
5. Check daemon logs in `~/.recall/logs/`.
6. Check MCP config with `codex mcp get recall` / `claude mcp get recall`.
7. Check crash reports in `~/Library/Logs/DiagnosticReports/Recall*`.
