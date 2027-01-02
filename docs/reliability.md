---
summary: How Recall measures delivery uncertainty and checks long-running installations.
read_when:
  - Diagnosing whether agents receive and use memories
  - Setting reliability targets or operating Recall over time
  - Testing database backups, local embeddings, or candidate retention
---

# Reliability and uncertainty

Recall reports what it can prove. A selected memory is not evidence that the
agent received it, and receiving a rule is not evidence that the agent followed
it. The reliability report keeps these stages separate:

1. `selected`: the compiler chose the memory and recorded an injection row.
2. `emitted`: the lifecycle hook returned a context block containing it.
3. `observed use`: an assistant completion matched the emitted memory.
4. `resolved outcome`: later tool or correction evidence marked the memory as
   followed, overridden, contradicted, or ignored.

Daemon HTTP feedback, hooks, and MCP now write the same canonical injection
outcome and value-event records. The separate device sync client exports
followed outcomes only for distinct resolved sessions whose original compiler
text snapshot matches the current memory. Reconstructed history and unresolved
delivery provide no positive proof; later negative evidence wins.

Run the report over the default 14-day window:

```bash
recall reliability
recall reliability --json
recall reliability --repo owner/repo
recall reliability --since 2026-09-01T00:00:00Z
```

The report treats existing directories without a Git checkout, such as
organization folders under `~/Projects`, as unscoped. They do not lower
repository-attribution coverage because no repository identity is established.
`session_scope_coverage` separately warns when fewer than half of recorded
sessions are scoped, and lists their common working directories. A perfect
attribution rate among a small scoped minority is not proof of broad delivery.

Repository discovery reads Git metadata directly, including worktree `.git`
files and `commondir`. It does not depend on `git` being available on a hook's
PATH. Deleted directories retain conservative path-based uncertainty rather
than automatically becoming unscoped.

## Reliability targets

The report starts with these operating targets:

| Signal | Target |
| --- | --- |
| Repository attribution for scoped sessions | at least 95% |
| Sessions with repository scope | at least 50% (warning only) |
| Selected memories emitted by the hook | at least 99% |
| Resolved outcomes once 20 or more memories were emitted (`outcome_loop`) | at least 1 |
| Emitted memories with a resolved outcome (`outcome_coverage`) | at least 80% (warning only) |
| Used or missed retrieval observations per 14 days | at least 20 (warning only: sample sufficiency) |
| Candidates still eligible for automatic injection | at most 50 in one repo |

A small retrieval sample cannot prove a retrieval failure. Database integrity and
the real retrieval canary are measured separately. A sustained failure streak
resets whenever the set of failing checks changes, so a new failure never
inherits the duration of a different resolved failure. On startup, the daemon
keeps the saved verdict available for diagnostics but only enables alerts after
a fresh computation with the running build.

An empty denominator is `warn`, not `pass`. Missing evidence never becomes a
successful outcome.

Recall resolves an outcome only from observable evidence: a tool call or
correction that matches the rule. A rule that did not apply in a session stays
unresolved, so unresolved injections mix "not applicable" with "missed".
`outcome_loop` therefore fails only when nothing resolves at all, which points
to broken tool or session-end hooks. A low `outcome_coverage` warns about
over-broad rules that are injected where they never apply.

## Agent-authored prompts

A script and an agent use the same hooks as you do. Recall still injects memory
into their sessions, but it never learns corrections or outcomes from their
prompts. The prompt event is recorded with `automated: true`.

| Session | Who writes the prompts |
| --- | --- |
| Codex `exec`, a subagent, `codex mcp-server` | A program. Codex says so in the first line of the rollout |
| `claude -p`, Claude Code's MCP server and GitHub action | A program. Claude Code says so in `CLAUDE_CODE_ENTRYPOINT`. In the [Mac App Store edition](mac-app-store.md#agent-connections) the hook passes it on only when its command names `X-Claude-Code-Entrypoint` |
| One that is not saved, such as `codex exec --ephemeral`, `claude -p --no-session-persistence`, or what the Codex app asks by itself | A program, because nobody can come back to it |
| Claude Code that another agent has started, whatever name it carries | A program. Another agent stands above it, with a shell or a script between them, or nobody can type to it: it has no terminal and gets no stream of messages from an app |
| `agy -p`, and an Antigravity that another agent has started | A program. The programs above the hook show it |
| The terminal, VS Code and JetBrains, the desktop apps of Claude and Codex, editors that start `agy acp`, T3 Code | You. T3 Code marks what other agents send, and those messages are left out |
| The app of Antigravity, `agy server`, the Agent SDKs, any other agent or app, an unreadable rollout, everything that an older version saved | Nobody knows |

When nobody knows, a short text counts as yours. One of 2,000 characters or more does
not: it is usually a task that a program wrote or a pasted document. Recall keeps what
it finds there as a report, which does not stand on the
[list at the start of a session](configuration.md#what-stands-on-the-list) until you say
it in a message or confirm it.

An agent hands the sessions that it starts its own environment, and with it the name of
the app in which you type. So for each message in Claude Code and Antigravity the hook also looks at the
processes above it, with `/bin/ps` on a Mac and `/proc` on Linux, in about 30 ms. It keeps
nothing of what it sees there. On Windows, in the Mac App Store edition and when the
processes cannot be read, only the name counts, and such a prompt can look like yours.

Rules captured before this check existed are removed by the daemon's cleanup
tick (`reject_agent_authored`). A rule is rejected only when every piece of its
evidence is a session correction or repetition, and every one of those sessions
is a local Codex rollout with an automated origin. Explicit confirmation,
reactivation, other evidence, and sessions from another machine keep the rule.
Each rejection is audited and reversible with
`recall maintenance cleanup --revert <run-id>` or `reactivate`.

The cleanup tick does not demote rules whose only evidence is agent-written.
They are already excluded from injection, and demoting an active rule exposes
it to the candidate rejection rules, after which the rejected-retention sweep
deletes it. Demotion is therefore an explicit action:
`recall maintenance cleanup --only quarantine_non_durable [--apply]`. It
selects stored user corrections whose every correction context was written by
an agent or generated. Only transport envelopes count for stored evidence; a
stored prompt that merely reads like a delegation brief, and a stored handoff
that still carries a user message, do not. It does not select a confirmed rule,
a rule with one genuine correction, imported or scanned memories, or UMP source
records, and task-limited or fixed-reply wording alone does not select a rule. It demotes a memory to `candidate`, disables
`auto_inject`, caps confidence at `0.35`, and resets its repetition count. Each
change is logged with before and after snapshots and can be restored with
`recall maintenance cleanup --revert <run-id>`. Confirm a rule to add explicit
user evidence and keep it eligible for injection. The older
`recall maintenance quarantine-generated [--apply]` command covers every kind
of non-durable provenance except UMP source records; it records audit
snapshots but no cleanup run.

Exact-duplicate cleanup leaves a group of identical memories alone when its
survivor would have non-durable provenance and another copy has durable
provenance. Merging them would retire a rule the user stated or confirmed in
favour of a copy that is never injected. UMP source records are excluded from
duplicate cleanup altogether, as survivor or loser: exact-text dedupe,
cross-repo globalization, and the semantic merge tasks all skip them, because a
rejected UMP row would read as tombstoned and be deleted by retention.

## Disposable canary

The canary creates a temporary database, teaches one synthetic rule, starts a
new lifecycle session, emits the rule, records assistant and tool evidence,
ends the session, and checks SQLite integrity. It removes the temporary data
afterward.

```bash
recall reliability --canary
recall reliability --canary --real-embeddings
recall reliability --probe --real-embeddings
```

The real-embedding form also generates the configured local embedding, verifies
the derived vector index, and performs native semantic retrieval. It lowers the
score cutoff only inside the disposable test because ranking and the product's
relevance policy are separate checks.

The daemon runs the complete real-embedding probe in a child process once per
day, so SQLite page cache, model memory, and native-extension failures leave
with that process instead of accumulating in the daemon. The probe checks
the live database and the newest backup with SQLite `quick_check`. `/health`
returns the latest probe and exact build information: commit SHA, build time,
and native/embedding dependency versions.

```bash
RECALL_RELIABILITY_PROBE_ENABLED=true
RECALL_RELIABILITY_PROBE_INTERVAL_SECONDS=86400
RECALL_RELIABILITY_PROBE_REAL_EMBEDDINGS=true
```

## Candidate retention

Candidates are provisional evidence. Recall keeps them searchable, but removes
them from automatic prompt injection after 30 days when they have never been
selected and have no second-session repetition. It does not reject or delete
them. Explicit confirmation restores automatic injection.

"Never selected" only counts as evidence when selection was possible. Recall
archives a candidate only when the injection ledger (`memory_injections`)
covers the whole window for the candidate's repository, with no stretch longer
than seven days without an injection. A global candidate counts injections in
any repository. When the daemon was not running, hooks were missing, or the
repository was not used, the candidate was unmeasured: the prune report lists
it under `Unconfirmed skipped (loop inactive)` and leaves it in rotation. The
same guard applies to stale candidates (`Stale skipped (loop inactive)`);
stale active memories are still archived. A candidate the compiler selected
but no agent reported an outcome for is excluded from the never-selected rule.

Standing on the session-start list does not count as use, so the disuse steps
do not archive what the list gives in the current `RECALL_SESSION_LIST` mode:
what you repeated or confirmed stays, even after 90 days without a match. For
what you said once, the 60-day age limit of candidates and the 90 days without
use still apply, unless you said it after a confirmed line about the same thing:
then it stays as long as that line, or the older one would hold again. With the
list off the pruner behaves as before.

Preview or apply the same rule manually:

```bash
recall prune --candidate-days 30 --dry-run
recall prune --candidate-days 30
```

Restore candidates that were archived while the loop could not select them:

```bash
recall prune --restore-unmeasured --dry-run
recall prune --restore-unmeasured [--min-confidence 0.6] [--lookback-days 30]
```

This restores archived candidates at or above the restoration threshold (default
`0.60`) that were never injected and whose repository lacked injection coverage
both at archival time and during the current lookback window. Restoration
requires a matching auto-pruner archival audit whose after-snapshot still
matches the current memory. Foreign-sync quarantine, deliberate opt-outs,
missing archival history, and changes since archival remain untouched and
appear under `No pruner proof`. It skips destructive or trigger-shaped rules and
memories backed only by generated or non-user context; those need
`recall confirm`. Each restore is audited as `policy_applied` by
`auto-pruner`, and a second run restores nothing.

Set `RECALL_CANDIDATE_UNCONFIRMED_DAYS` to change the daemon maintenance limit.

The guards above keep measurement honest, but alone they would let a candidate
stay in automatic injection forever: repositories worked on from another
machine never show loop coverage, and a candidate that keeps being selected is
never "never selected". A hard age limit closes that gap. A candidate still
unconfirmed and seen in fewer than two sessions 60 days after creation leaves
automatic injection regardless of loop coverage or selection. It stays
searchable, `recall confirm` restores it, and `--restore-unmeasured` does not
reverse it. An explicit restore restarts the clock. Set
`RECALL_CANDIDATE_MAX_AGE_DAYS` to change the limit, or `0` to disable it.

## Backup guarantees

The daemon makes a backup when it starts and, while it goes on, one for each
later day. Daily backups use SQLite `VACUUM INTO`, which includes committed WAL
data in a consistent snapshot. Recall runs `quick_check` before placing the snapshot into
rotation. A failed snapshot is deleted and the existing backups remain intact.
Recall keeps two daily snapshots and the newest versioned install snapshot.
The daily reliability probe rechecks the newest retained backup.

## Release evidence

A release is ready for staged rollout when:

- the full test, typecheck, docs, and production-build gates pass;
- Windows x64 and ARM64 native-vector jobs pass;
- the disposable canary passes with real embeddings;
- a real agent process retrieves a newly taught memory from an isolated DB;
- a representative database copy passes pruning, backup, integrity, and soak
  checks;
- the deployed `/health` build SHA matches the release revision.

Roll out to one development machine first, then the second Mac, Linux services,
and Windows. Check the reliability report and daemon logs after each stage.
