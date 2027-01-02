---
summary: "Every runtime environment variable, hook injection, capture path, LLM maintenance, Cloud sync, and retrieval tuning."
read_when:
  - Adding or changing an environment variable or daemon setting.
  - Changing hook injection, capture, or LLM-assisted maintenance.
  - Tuning retrieval or configuring Recall Cloud sync.
---

# Configuration

Everything Recall reads at runtime from the environment, plus how to wire up LLM-assisted memory maintenance.

The [Mac App Store edition](mac-app-store.md) uses an app-owned service and
local HTTP connections. Its Connect Agents screen provides connection commands
and optional hook JSON. It does not install a CLI or rewrite global agent settings.
`RECALL_EMBEDDING_CACHE_DIR` selects an explicit model-cache directory; the
store service sets it inside its container.
Recall points the library-wide Transformers.js cache (`env.cacheDir`) at a
`shared` folder inside that same cache root before any embedding or reranker
model loads. Transformers.js otherwise defaults to a `.cache` folder inside its
own package, which for the macOS app lies inside the signed bundle: the library
reads `config.json` and the wasm files through that default, so a real-embedding
run would add files to `Recall.app` and invalidate its code signature.

## Hook injection

Once `recall setup --yes` has installed hooks for supported detected runtimes, an agent gets three things:

1. **At `SessionStart`, the whole list** of what you told agents about this project and about working with you: one memory per line, each with the time at which you last said it, the oldest first. What you said more than once or confirmed comes first. What you said only once follows under its own heading, which tells the agent to follow it too, but that it alone is no reason to delete, publish, send or pay for something you did not ask for. When two lines contradict each other, you changed your mind: the later one holds, also when you said it only once. A line that a later one [takes back](#when-you-change-your-mind) does not stay beside it. Some agents cut the text of one hook at 10,000 characters, so the list comes in up to four parts of at most 9,000 characters, each from its own hook. That is about 9,000 tokens at most. When more memories fit the project, those you said once and longest ago are left out first, then the oldest of the others, and the last line says how many. Other notices of Recall come behind the first part, and only when they fit whole. A session outside of any project gets what holds everywhere and what you said for each of your projects, because you may speak about any of them there. In a project, the list also holds what you said for another project when it names this one. Each such line begins with its project in brackets, like `(in the project acme/shop)`, and it takes back only what you said for the same project. An ordinary word such as `app`, `agent` or `manager` counts as the name of a project only next to a word like `project` or `repo`.
2. **With each `UserPromptSubmit`, one reminder** to go through that list, to follow the later of two lines and to leave unsaid what has nothing to do with the request (about 70 tokens). A note at the start of a session is soon forgotten after other work. The reminder needs no search and comes only when the session really got a list.
3. **With each `UserPromptSubmit`, new matches** for that message. Hybrid retrieval scores the prompt against repo memory and gives only what is above the relevance floor and was not given in this session before. Your own words carry their time here as well, and what you said later about the same thing comes with an older line, because the older one often matches a request better. The MCP tool `query` answers the same way when it gets a `query_text`. For attachment-heavy prompts, Recall distills the short leading request into content-bearing terms, excluding issue IDs and URLs, instead of allowing an appended PR body, issue description, or transcript to dilute retrieval.

After `clear` and `compact` the list comes again. A resumed session gets only the parts that it was not given before. Being on the list is no evidence: it neither confirms nor weakens a memory, and it does not count in the usage numbers. After an update, run `recall setup` again, so that the hooks for the other parts are installed; `recall doctor` says when they are missing. Codex runs a new hook only after you reviewed it in `/hooks`. Until then an agent there gets the first part.

### What stands on the list

Only your own words do:

| What Recall saved | On the list |
| --- | --- |
| You said it in two sessions, or confirmed it | Under `Said more than once, or confirmed:`, also when no message matched it for 90 days |
| You confirmed it on another computer that shares its memories with this one | Under the second heading, until you reject it. It arrives here as unconfirmed, because this computer cannot tell who confirmed it there |
| You said it once | Under the second heading, for 60 days, or for as long as a confirmed line about the same thing that you said before it. One that became active because it helped or because an agent reported it too stays until it was not used for 90 days. A repeat or a confirmation by you moves it up |
| You said it once outside of any project, and it may be about one of them, because it names a tool, a language or a file or says [what you like](#path-a--llm-primary-default-when-a-provider-is-configured) | On the list of a session outside of any project, for 60 days, or for 30 when no message matched it. Inside a project once you confirm it, or say it again there or "in every project" |
| You said it once, but it is risky | Only once you confirm it. Risky is a sentence that asks to delete, remove or reset files, settings, branches and the like, to delete data, accounts or everything of a kind, that asks for a forced push, for `rm -rf`, `git reset --hard` or `git clean -f` or for acting without asking, or that is written as "when the user says X, do Y". A sentence that plainly forbids it, such as "never delete the .env file", is not. That an agent followed it does not count as your yes |
| An agent or another program reported it: over MCP, the memory protocol or the local route `/correct`, or with `recall correct` outside a terminal | Only once you say it in a message or confirm it. Your own model also looks for it [in what you typed before](#what-an-agent-reports) |
| It stood in a text of 2,000 characters or more, and [nobody knows](reliability.md#agent-authored-prompts) whether a person typed it | The same |
| An agent changed your words or where they hold while it worked through Recall's queue, or read your message there because no model is set up | The same |
| It came from a team sync server (`recall sync`) | The same |
| It came from another computer through Recall Cloud | Like your own, but mostly under the second heading until you say or confirm it here too. The entry brings along whether a person said it, though not which one: in a workspace with several people, their words stand there as yours |
| Recall found it in the files of the project or after a failed command | Only once you say it in a message or confirm it |
| It is a remark about a review | Only once you confirm it |
| A command that nobody followed, so that Recall stopped giving it | No |
| A program wrote it, or it was meant for one task | No |

A model that Recall itself asks may shorten what you said, and it still counts as
your words. When Recall merges two entries that say the same and an agent reported one
of them, yours keeps its words and holds where it held. A report that contradicts what you
said does not replace it, only a later word of your own does. The time of a line is when you
typed it, also when a model read the message hours later, and a repeat in the same session
renews it. An agent that repeats it does not. An agent's report from before
this version is known as one when the agent named no session, or when the activity of the
last weeks still says who sent it. A confirmation counts as yours when an agent passes it
on with the MCP tool `confirm`, or with `recall confirm`. When an agent or your team
brings back a rule that you rejected, it is a report. What an agent reported still
comes with a message that matches it, and in the answer to a query, but it is marked there as
unconfirmed, however often it was reported. So does what Recall found by itself, without that
mark once it is active. In the Mac App
Store edition, what you type into the app counts as confirmed. All this tells your words
from an agent's report. It is no lock: a program that pretends to be you on your own
computer could change the store as well.

### When you change your mind

"The gym opens on Friday now, no longer on Monday" holds every word of "The gym opens on
Monday" and says what of it is over. Then the older line leaves the list:

| The older line | What happens to it |
| --- | --- |
| You said it once, or the later one is confirmed too | It is gone from the list. When you reject the later one, it is back |
| It is confirmed, and you said the later one only once | It stays and says that it no longer holds, and at which time the line stands that holds instead. So nothing that you confirmed disappears because of a single message |
| It was [translated](#when-you-do-not-write-in-english) | The same, because a name may stand only there |
| It says something that the later one does not mention | Both stay as they are, each with its time |
| Only a part of it is over, or the later one says more than what took its place: "In summer, the gym no longer opens on Monday", or "Ship orders with UPS abroad now, no longer with DHL" | Both stay, because the older one can hold in the other cases |
| You said it for some files or for one project, and the later one for more than that | Both stay, because the older one can be an exception |

This goes by the words. When Recall cannot tell from them that the whole older line is over,
both stay, and the list says that the later one holds.

With `RECALL_SESSION_LIST=confirmed` a change counts once it is confirmed, because until then its
line is not on the list. Nothing is deleted. `recall list` still shows both, and the answer to a query gives both
with their times.

A fault is no change of mind. When you report that the gym's website says Sunday, the line
about Monday stays, because it says how it has to be.

### When you do not write in English

Recall keeps each line in English, and a model translates names as well: a fruit shop
called "Molla" becomes "the apple". So when you wrote in another language, your own
sentence stands behind the line, with at most 240 characters:
`The fruit shop takes orders only by SMS. (own words: "te molla porosite veq me sms")`.
One sentence above the list says that your own words hold where the two differ, above all
for names. Of 48 invented sentences in Albanian, half of them with a name that is also an ordinary
word, 18 had lost it in English. A real agent (Claude Haiku 5.5) that was asked for one
job about each of them did 38 as you had said with the English lines alone, and 46 with
your own words behind them. A line in your own language looks as before.

Recall distinguishes live-task constraints from durable rules. Phrases such as
`do not commit/push` normally apply to the current task, while habitual
behavior, standing preferences, defaults, and repo/team conventions can be
durable. The capture judge makes that distinction semantically in the user's
language; words such as `never`, `from now on`, or `for this repo` are useful
evidence, not required syntax. New durable correction memories remain
candidates until repeated in distinct sessions or explicitly confirmed;
feedback on other rules never promotes a new candidate.

### Agent-authored prompt handling

Recall recognizes these agent-written prompt prefixes:

- Delegated results beginning `Delegated task node:delegated-task:`. A title,
  child-thread ID, result, and terminal status line are optional; titles may
  contain brackets, parentheses, or newlines, and results may end mid-prefix.
- Delegated results beginning `Delegated task "Title" [status] in child thread
  <id> (…`, the form T3 has used since December 2026. The title and the child
  thread are optional, and a title may contain quotes. The fixed notices
  `Delegated task finished. Read the result with task_status {` and `Delegated
  tasks finished. Call task_status once per taskId in [` also count. Other sentences that start with
  "Delegated task" are treated as the user's own.
- T3 pull request updates beginning `Update on pull request #N (URL), which T3
  Code is watching for you:`. They quote checks, reviews and other people's
  comments.
- Routed worker prompts beginning `[routed worker]`.
- T3 sender notes beginning `[T3 Code: the agent in T3 thread ...`, including
  the linked-environment form; `[T3 Code: scheduled task ...`; and `[T3 Code:
  this message came through T3 Code's tools, ...`.
- Context handoffs beginning `Context handoff (`. Both the strategy header
  and the compact summary form (`Context handoff (a, b). N handoff records;`)
  are recognized without requiring a following provider-context line.
- Unwrapped delegation briefs with at least two structural markers, such as
  `Worktree:`, `Work only there.`, `Do the work yourself`, `do not start
  agents`, `ROLE:`, `Implement exactly the spec/ticket`, `Owned files:`,
  `Acceptance commands:`, `Acceptance checks:`, and `Forbidden actions:`.

Agent-written prompt text does not resolve pending injection outcomes, record
retrieval misses, or create correction memories. Per-prompt retrieval still
runs, so workers continue to receive relevant memories. A brief-shaped prompt
with two structural markers is not auto-captured, even when a person typed it.
The brief heuristic is exempt when the text explicitly says `remember this`,
`save this`, `make this a rule`, `make it a rule`, `from now on`, or `going
forward`; `always` and `never` alone do not exempt it. Use the explicit
`capture_correction` tool with the rule itself to store a rule.

T3 renders a context handoff's final message after the exact separator
`\n\nUser message:\n`. Recall extracts that portion from the full prompt before
truncation, then redacts and truncates the portion for capture. If that
separator is absent, Recall accepts a portion only when the prompt has exactly
one line equal to `User message:`; missing or repeated markers fail closed.
Outcome resolution, miss detection, and capture run on that portion alone, and
captured evidence contains only that text. A portion that is itself generated
or agent-written is also ignored.

Routine app launch, daemon start, and daemon restart do not restore removed hooks or repo instruction files. Reinstalling agent integrations is explicit: run `recall setup --yes`, `recall doctor --fix`, or use the app's Install + Start action.

Session startup reads repository context and delivers memory through the hook
response. It does not create `.recall/context.md` or change Git's local excludes.
This keeps generated memory exports out of exact-revision delivery worktrees.
Run `recall publish <path>` when you explicitly want a repository-local export;
the normal MCP and hook injection paths do not need that file.

You can tune that with these env vars (read fresh on each hook invocation — no daemon restart needed):

| Variable | Default | Effect |
|---|---|---|
| `RECALL_HOOK_INJECT_CONTEXT` | `true` | Set to `false` to give agents nothing by hook: no list, no reminder, no matches. Hooks still fire for telemetry and correction capture. |
| `RECALL_SESSION_LIST` | `all` | What the agent sees at `SessionStart`: `all` gives the whole list, `confirmed` only the confirmed memories, and `off` the old pack of three lines without a reminder. Any other value counts as `all`. |
| `RECALL_SESSION_LIST_COMPACT` | unset (off) | Set to `true` to [limit the startup list](#compact-startup-list). |
| `RECALL_HOOK_INJECT_PROMPT` | `true` | Per-prompt memory injection on `UserPromptSubmit`. Uses hybrid retrieval with your prompt as the query — if nothing scores above the relevance floor, nothing is injected (no fall-through to a full-repo dump). Per-session dedup also applies: memories already delivered in this session are not re-emitted. Set to `false` to opt out. That switches the reminder off too. |
| `RECALL_HOOK_INJECT_STYLE` | `minimal` | Set to `verbose` to restore the historical format (`Recall memory for this repo:\n# Recall: <slug>\n\n...`). `minimal` strips the prefix and repo header — the section bullets are all that lands in context. |
| `RECALL_SURFACE_PENDING_CONFIRMATIONS` | `false` | Set to `true` to include high-risk pending candidate confirmations at SessionStart. By default they stay out of injected context so stale destructive candidates do not interrupt unrelated work. |
| `RECALL_CODEX_HOOKS_MIN_VERSION` | `0.115.0` | Minimum CLI version eligible for that runtime's `hooks.json` install path. Below this, `recall setup --yes` / `recall doctor --fix` fall back to the legacy `notify` bridge so memory capture still works. Override if you've forked/patched that runtime. |
| `RECALL_FINISHED_WORK` | unset (on) | Set to `off` to not note what an agent finishes at the end of a turn. See [Finished work](#finished-work). |

Where to set them:

- **Per-machine**: edit `~/.zshrc` / `~/.bashrc`.
- **Per-CLI session** (takes effect immediately; no daemon round-trip):
  ```bash
  RECALL_HOOK_INJECT_PROMPT=false claude
  ```
- **At install time**: pass `--no-prompt-injection` to `recall setup` (or `recall setup local`) and the opt-out is written inline into the agent hook command — survives shell rc edits.
- **Daemon-wide** (affects hooks invoked through the daemon transport only): edit `~/Library/LaunchAgents/com.recall.daemon.plist` under `EnvironmentVariables`, then `recall daemon restart`.

### Compact startup list

With `RECALL_SESSION_LIST_COMPACT=true`, Recall gives each session up to 120
memories and 20,000 characters in total. The limit includes headings and
the count of omitted memories. Each part still fits in 9,000 characters.
When there is no room for all, lines of other projects go first, then what
you said once, and of each the oldest first. The last line says how many are
left out. [What agents finished](#finished-work) comes beside it, with at most
3,000 characters more.

Omitted memories stay eligible for search and later prompt matches.
Retention and the full list at `/told` are unchanged.

To enable the cap for a launchd or systemd service, run

```bash
RECALL_SESSION_LIST_COMPACT=true recall daemon install
```

Reinstalling without the variable preserves its value. Only the literal
value `true` enables the cap. Use `false` to disable it or an empty string
to clear the saved setting.

### Finished work

The next agent does not know what the one before it has finished, and reports it as missing or
builds it once more. So with a model of your own, Recall keeps that as well. At the end of a turn
the hook hands the last text of the agent to the background service, in Claude Code, Codex and Antigravity,
and only in a session in which you typed something yourself. Your model writes down what is
different from now on, in at most two lines: what was released, merged, switched on, sent, paid
or measured to the end. Then it checks each line against the text once more. What is only in the
code, in review, started, planned or advised is left out, and so is a line that tells a reader
nothing, such as "PR 401 is merged". Of 86 lines from one week of real work a strong model found 80
done, two still open and four with a wrong detail.

Later sessions see these lines behind the list of your words. A heading of their own says that
agents reported them, and that they are to look there before they call something missing or
broken: the last 12 of the project, also those that an agent finished for it in another folder, or
the last 12 of all outside of a project, each with its time. After 30 days they are deleted. When a
later text of the same session says more about the same thing, the new line takes the place of the
old one.

These lines are never your words. They stand in a table of their own, so nothing that searches,
confirms or merges your memories finds them. `recall finished` lists them, and
`recall finished --remove <id>` throws a wrong one out. Only your own model reads the text of the
agent, and it leaves the database when the job is done or given up.

With [Recall Cloud](#recall-cloud-sync-optional) the lines also reach your other computers, because
the next agent often works on another one. Cloud leaves them out of every list, search and count,
shows them to no model, and deletes them after 45 days. A line that you throw out on one computer
goes on the others, too.

Set `RECALL_FINISHED_WORK=off` to keep none of it. When you choose the kinds of work for your model
with `RECALL_DISPATCHER_KINDS`, name `note_finished_work` there, too. Without it, Recall keeps no
finished work and does not store the text of the agent.

## Delivery and pending preferences

Hook configuration alone does not prove delivery. `recall doctor` reports
recorded invocation age and checks Codex's current trust decision separately
for each account profile. Symlinked hook files still need trust under each
profile's path. Review changed Recall commands in that profile's `/hooks`
screen. Setup never grants hook trust automatically. Codex tool matching covers
all tool names, and startup injection also runs after compaction.

When no relevant Recall context is visible, agents should query before
non-trivial work. Query-based retrieval includes relevant, low-risk candidates
with direct user correction evidence, labelled as unconfirmed preferences.
They remain candidates and never authorize actions. Explicit
`include_candidates: false` disables this path. Startup packs still contain
active rules only.

Generated system messages, subagent envelopes, and agent-written prompts
cannot teach or reinforce user rules. Memories whose correction/review
evidence consists only of generated, agent-written, task-limited, or fixed-
reply contexts are excluded from compilation. Preview their reversible
quarantine with
`recall maintenance quarantine-generated`; add `--apply` to persist it.
That command covers every kind of non-durable provenance except UMP source
records, which are never demoted.

Stored evidence is judged more strictly than a new prompt, because the author
of an old prompt cannot always be established. Only the transport envelopes
listed under "Agent-authored prompt handling" count as agent-written evidence;
a stored prompt that merely reads like a delegation brief does not. A stored
context handoff counts only when no user message survived in it, for example
because it was truncated first, or when its single user message is itself
generated or agent-written. A handoff with a user message, or with several
`User message:` separators, keeps the memory's standing, although the stored
text cannot show which part produced the rule.

Nothing is demoted automatically. To tidy the store after upgrading, run
`recall maintenance cleanup --only quarantine_non_durable` to preview and add
`--apply` to persist. This narrower action selects only stored user corrections
whose every correction context was written by an agent or generated, by the
stored-evidence rule above. A confirmed rule, a rule with one genuine
correction, imported or scanned memories, and UMP source records are left
alone. Task-limited or fixed-reply wording alone does not select a rule; such
a rule is selected only when its evidence also meets that criterion. It demotes a memory to `candidate`, disables `auto_inject`, caps
confidence at `0.35`, and resets repetition count. The run has before and after
snapshots and can be reverted with
`recall maintenance cleanup --revert <run-id>`. A demoted memory follows the
ordinary candidate rules afterwards, which can reject it; that is why the
action never runs in a default cleanup or on the daemon's tick. Explicitly
confirm a memory to add durable evidence and keep it.

Doctor reports resolved and unknown outcomes together. A followed rate among
resolved rows must not be interpreted as compliance across all sessions.
Invocation and selection do not constitute model-receipt acknowledgements.

Codex Stop payloads normally include `session_id`. Recall also accepts known
alternate id fields and a rollout transcript's session id. If all are absent,
it uses a recent open Codex session only when the same working directory has
one unambiguous match; otherwise it skips with a diagnostic rather than
attributing outcomes to the wrong session. This fallback does not infer that
upstream Codex normally omits its session id.

`RECALL_RUNTIME_DIR` pins CLI/MCP/hook setup to an explicitly deployed runtime
directory containing `bin/node` and `dist`. The launcher sets it to its own
runtime so repair installations do not silently rewire to an older app bundle.

## Codex MCP startup

For the stdio transport, `recall setup` ensures `startup_timeout_sec = 60` in
the `[mcp_servers.recall]` block of each Codex home's `config.toml` (`codex mcp
add` has no flag for it and rewrites the block on every registration). Setup
inserts the key when missing and raises a smaller value to 60, but leaves a
larger value you set alone. The HTTP transport is untouched. The stdio MCP
server opens the database lazily on the first tool call, so `initialize` and
`tools/list` answer in milliseconds even while the daemon holds a SQLite write
lock. The raised timeout leaves headroom for slow cold starts, such as the
first launch after an app update.

## Google Antigravity

Antigravity has no hook for a message. It has one before each call of its model, and there Recall does all that it does
elsewhere at the start of a session and with each message:

| Hook | What Recall does in it |
|---|---|
| `PreInvocation` | Reads what you typed since the call before, also what you typed while the agent was working. Gives the agent the list, the reminder and the matches |
| `PostToolUse`, only for `ask_question` | Reads what you picked or wrote on a card of questions |
| `Stop` | Notes [finished work](#finished-work) when the agent came to its end by itself |

- A conversation gets the list once. When Antigravity has shortened the conversation, the agent has lost the list and gets it again. A conversation from before Recall was connected gets it with its next message, and its old messages are not read.
- To know what is new, Recall reads the file of the conversation. In `~/.recall/antigravity` it keeps one small file for each conversation with the time of the last message that it has read, and deletes it after 90 days. A message that the background service could not take is tried again before the next calls of the model, for ten minutes.
- A subagent of Antigravity gets nothing and is not read. A mere command for the program, such as `/compact`, is no message.
- Antigravity waits for the hook before each call of its model. Most calls bring nothing new, and then it has its answer in about 0.04 seconds.
- `recall setup` adds one entry, `recall`, to `~/.gemini/config/hooks.json`, and the MCP server to `~/.gemini/config/mcp_config.json`. With `--scope project` both go into the `.agents` folder of the project. T3 Code gives each of its Antigravity accounts a folder of its own with these two files. Setup connects each of them, and writes a file to which several of them link only once. The entries of other tools stay as they are, and when you switch the hooks off there (`"enabled": false`), they stay off.

Recall was tried with version 1.6.4 in the way in which T3 Code starts it (`agy acp`). The apps of Antigravity read the same two files.

## Runtimes without lifecycle hooks

GitHub Copilot, opencode, Cursor and Windsurf expose no hook API, so nothing can observe their prompts, tool calls, or session lifecycle. `recall setup --yes` still wires them, using the two levers they do offer:

1. **MCP registration** — the Recall server is merged into the runtime's own JSON config. Existing servers and unrelated keys are preserved, and the previous file is copied to `<config>.recall.bak.<timestamp>` before any rewrite.
2. **A managed rules block** — a fenced `<!-- recall:managed:memory -->` block telling the agent to call `capture_correction` when corrected and `query` before non-trivial work. Re-running setup replaces the block in place and leaves the rest of the file alone.

| Runtime | MCP config | Rules file | Rules scope |
|---|---|---|---|
| GitHub Copilot | `~/.copilot/mcp-config.json` (honours `COPILOT_HOME`) | `.github/copilot-instructions.md` | project |
| opencode | `~/.config/opencode/opencode.json` (servers nest under `mcp`) | `~/.config/opencode/AGENTS.md` | global |
| Cursor | `~/.cursor/mcp.json`, or `.cursor/mcp.json` with `--scope project` | `.cursor/rules/recall.mdc` (owned by Recall) | project |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | `~/.codeium/windsurf/memories/global_rules.md` | global |

Consequences worth knowing:

- **Capture is model-driven.** Nothing forces these runtimes to save a correction; they save it if they follow the rules block. Hook-based runtimes (Claude Code, Codex, Antigravity) do not have that gap.
- **`--uninstall-hooks` removes the rules block and leaves MCP registered**, matching the behavior for hook-based runtimes. Use `--mcp-only` to skip the rules block entirely.
- **A config Recall cannot parse is never rewritten.** Comments or trailing commas (e.g. a hand-maintained `opencode.jsonc`) make setup report a failed step and tell you to add the server manually, rather than silently dropping your edits.
- `recall doctor` lists these runtimes only once detected, and reports `rules:` instead of `hooks:`.

## Capture path (LLM-primary)

When a user prompt arrives on `UserPromptSubmit`, Recall has to decide whether anything in it is worth saving: a durable rule, or a fact that still matters weeks from now (who owns something, where it runs, a name, a limit, a deadline, a decision and its reason). There are two paths, and the right one is picked automatically.

### Path A — LLM-primary (default when a provider is configured)

A model judges what lasts. The patterns of path B only decide who is asked:

1. Recall first leaves out what no person typed: system and compaction
   scaffolding, prompts of other programs, delegated results, Codex task-title,
   ambient-suggestion, ambient-safety judge, implementation-worker, and generated
   GitHub workorder prompts, and the notes T3 Code sends after a restart or a Stop.
   When such a note, a context handoff or the text that begins a side chat stands in
   front of a message, the message behind it is read. What T3 Code writes behind a
   message is left out too: a thread that you attached, and sentences of the agent that
   you marked. Your remark on a mark is yours, and your own model learns what you marked.
2. Whose model it is decides which messages it reads:

   | Model | Reads |
   |---|---|
   | Your own (`own`) | Every message with at least 8 characters outside code fences, except one that a [program](reliability.md#agent-authored-prompts) wrote, in any language, also one that asks something. A fact often stands beside a question. A shorter one when the agent had asked something ("yes"), or when it is a mere number or letter that picks one of its ways ("2"). Of any other short one it is only asked whether it holds a secret. |
   | Anthropic, Azure OpenAI, OpenAI | A message in which the patterns of path B find a rule, because each call costs. |

   What an agent reports with `capture_correction` goes to either of them. So a fact in
   plain words ("Drita owns the support queue now") is kept with your own model, or when
   an agent reports it.
   Much of what you type is an answer: "not on elm, keep that one clean" says nothing without the question before it.
   So your own model also gets the end of what the agent wrote before your message, at most 1,500 characters, from the
   file in which Claude Code, Codex or Antigravity keeps the session. It is only told to understand you with it. What the agent says
   or proposes is not your word, also when you say ok to it: a line is saved only when your message holds the words that
   it is based on. One thing is different: when the agent asks plainly whether something shall hold from now on or in
   every case, your "yes", "no" or "2" decides that, and Recall saves what you decided. After "shall I push it?" your yes
   says nothing that lasts. A mere "no" is not read either when the agent went on working after its question or when you
   stopped it, because it may be about that. What you pick or write on a card of questions in Claude Code or Antigravity counts like a
   typed answer to that question, in a session that you have begun or in which you typed last: an agent that hands work to
   another one can answer its cards. The hook for it comes with `recall setup`. A paid model does not get any of this text. Of 60 invented answers with something
   lasting, all came onto the list with it, and 34 without it.
   Codex gives the answers on a card back as a message that holds the questions once more. Recall looks for the card in
   the session file, reads only your answers, each with its question, and saves nothing of the message itself. Before,
   the questions of the agent became your words: of 14 lines from four real cards none was right.
   The text waits in Recall's database together with your message, and leaves it when your model has answered or when
   Recall gives up on the message. A [daily backup](reliability.md#backup-guarantees) that is made in between holds it too, until a
   newer one takes its place.
3. The message becomes an `extract_rules_from_prompt` task (priority 14, top of queue), and the hook calls `POST /dispatch/wake` on the local daemon (debounced 3 s) so the dispatcher fires within seconds instead of waiting for its scheduled tick.
4. Your own model is first asked which words of the message are passwords, PINs, keys or tokens, when the message may hold one. They are blanked before anything else happens with it. See [Passwords, PINs and keys](#passwords-pins-and-keys).
5. The LLM extracts zero or more durable rules and lasting facts from the prompt, in any language, and returns one canonical English sentence for each with confidence and scope. How things are at this moment, guesses and plans that are not decided are left out. Empty list is a valid answer ("nothing worth saving here"). A paid one is asked only this. Your own one is asked more, because it costs nothing. And what people in Kosovo type every day is explained to it ("qita", "send", "krejt shpine"), because a small model knows mostly the Albanian of the books: of 142 everyday sentences it misread 49 without that, and 22 with it. Then it is asked:
   - Whether the message changes one of the lines on the list that are nearest to it. People often do that in passing, beside an order or a question ("the gym: friday now"), and alone such a message holds nothing that lasts. The new line keeps all else that the older one says, and names what is over. Of 100 invented changes it found 98, and it took none of 60 messages for one that only looked like it: a question, an idea, an exception for today, what somebody else wants.
   - Whether the message reports a fault of what a line says ("the door sign says 9, repair that"). Then the line stays as it is, and what the message says about the fault is not saved as a fact. Of 40 invented reports 4 still counted as a change.
   - Whether each line still holds when the work of the message is done. "Fix the failing login and send the orders with the new courier" settles one thing: the courier. Over are also what you say about this one session, how a server or a page is right now, what you only ask, what stands only in a text that you pasted, and what you say for fun. Of 548 right lines it kept 544, and of 33 wrong ones it refused 26.
   - To look once more, when nothing is left of what it found: what you settle in passing, mostly as an order ("use Resend for that instead", "don't write to them again, they never answered"), and what has to stay until a later day ("don't touch the payments until I am back"). Of 21 real messages that settled something, both questions together found 20, and 18 were left after the question above.
   - To think about the message, when neither of both found anything. "Get the long cable, the socket is behind the sofa" orders one cable, and the socket stays where it is. Of 8 invented messages that both questions had passed over it found 6, and of 198 ordinary ones it took a line from one. In 129 real messages for which both had found nothing it found a line in 8, all of them right. What you answer with a mere "ok" is the agent's sentence and no line.
   - Whether each line says what you said. The model goes through your message once more, and here it thinks before it answers. It looks for a line that makes an order of what you do yourself ("the contracts I sign myself"), that holds only for the table in hand where you said "in every table", or for more than you said, that has lost a "not", an "except" or your reason ("no csv, I read on my phone"), and that nobody understands who has not read your message. It writes such a line again, and adds what you said for good and no line says ("I decide on prices, not you"). Then it compares them all once more, because it can also be wrong about what it has written itself. In two exams of 160 invented messages each, which nobody had looked at before, 139 of 160 statements were saved wholly right with all these questions, and 128 without them. Of the 160 ordinary messages one brought a wrong line, and four did without them. A [program of yours](#a-stronger-check) can answer this question with a stronger model. A message of fewer than four words or of more than 1,500 characters is left out. A line that changes an older one stays as it is, because it also holds what you said before.
   - When nothing in the message lasts, whether your taste is behind it. "Looks like a school report, just the numbers please" changes one report, and you want the next one like that, too. The line is about all things of that kind and about their form only: how long, in which order, tone or style, with how much decoration, what you want to be told and what not. It holds in the project in which you say it, and what you say outside of any project holds only in such sessions. A message of fewer than four words says too little for that. What looks like taste at first sight the model thinks about once more, because most such messages change one detail ("make this button bigger"). Of 50 invented messages with a taste behind them it kept 49 rightly, and for 50 that change one detail it saved 9 lines, 2 of them wrong.
   - After an answer of fewer than four words ("yes", "the second one") and after a way that you pick on a card, whether you have decided each line by it. All that such a line says comes from the agent, and "it should always be on top, I think. Shall I print them now?" is no question about the top. Of 110 invented lines that misread such an answer it refused all, and of 46 right ones it kept 45. In place of a line that it refuses, Recall saves what your message says by itself about the same thing, read without the agent's text: after "The gallery branch is rebased. Shall I open the pull request now?" your "never force-push" becomes "Never force-push.", and not a line about that branch. It does so only when you say "never" or "from now on", or something else that the agent did not name at the end of its text or on the card, and never for a way that you pick, because the agent has written it. "english notes" after "Shall I write these notes in English or in German?" picks one of the two for now.
   - After an agent's report, whether [you said it yourself](#what-an-agent-reports).
6. The applier creates one candidate memory per rule, unless a similar one of the same repo already says the same. It counts as said again only when it has the same words. Another name, number, day, place or tool, "may" instead of "must", "need not" instead of "do not", "they" instead of "we", a condition that is gone, or a direction turned round ("A depends on B", "B depends on A") makes a memory of its own. Only a whole part ("before pushing, run the tests") or an adverb such as "directly" may stand at another place. So a sentence that only looks alike never disappears. When two memories say the same after all, a [merge](#merging-near-duplicates) can join them later. If the new rule contradicts the similar one, for example because it endorses a host, account, path or tool that the other one excludes, the contradiction is recorded for `recall contradictions` review. Duplicate hook deliveries for the same prompt share one extraction task, and a high-risk rule that is said again is recognised even when the LLM varies the rule type. Promotion still flows through repetition or explicit confirm — the LLM judges, never auto-activates.
7. History snippets can supplement prompt-time memory only when they have a lexical match or clear vector relevance. Weak semantic matches are dropped so stale summaries do not steer unrelated turns.
8. Strong normalized lexical matches remain eligible when embeddings are
   enabled, including global memories outside the repo-filtered vector slice.
   Exact short tool queries such as `uv`, `pnpm`, and `shotport` count as
   strong lexical matches; Recall keeps a wider retrieval window before
   scope/confidence reranking so an early stale hit cannot starve a useful rule.

### What an agent reports

An agent that talked with you has heard the whole conversation. So what it reports with
`capture_correction` often says better what lasts than any single message of yours: "Never create a
workplace in the time system" after your "no, not those, they carry more settings". But it is not
your word, so it does not stand on your list.

With a model of your own, Recall looks for it in what you typed in the six hours before, those
of the same session first: at most 20 messages and 12,000 characters. When you said it there, and for good, the
line counts as your word. It stands on the list, with your message and its time behind it, and
says no more than you did: a number, a reason or a condition that only the agent wrote is left out.
The words that the model names have to stand in your message one after the other, and not
behind a "never", a "don't" or a "no longer". Otherwise the line stays a
report. So does one that you never said, and one that was only an order for the moment. When your
message has brought the same line already, no second one is made. And no report ends a line of yours:
only your own word does that. Of 119 real reports, 61 had such a message behind them.

### Path B — Regex fallback (no provider configured, or LLM explicitly disabled)

Same regex extractor + `qualityReasons` filter as before. Captures `always|never|must|don't VERB OBJECT` shapes in English only, with a deterministic quality gate. Use this path when:

- You haven't set an LLM credential yet.
- You're running tests (vitest pins this path on automatically).
- You explicitly want the cheap zero-cost path on a particular shell.

### Passwords, PINs and keys

Recall keeps none of them. A message is stored with `[REDACTED]` in their place:

1. **By rules, before anything is stored**, whatever model you use. They know keys and
   tokens by their form, passwords in addresses and commands, private keys, settings such
   as `DB_PASSWORD=…`, and the way people type them: "wifi pass: sommer24", "the door
   code is 4711", "ndrrova passwordin ne …", in English, Albanian and the usual German words.
   A password that was found once is blanked wherever it stands again in that text, unless it
   is an ordinary word. One odd word or one number that is a whole message is taken for a key
   too. What only stands for a password stays: `$TOKEN`, `$(gh auth token)`, `<password>`.
2. **By your own model**, for what no rule can see. "The ipad unlocks with 140592" has no
   word for it. When a message has a number of three digits or more, a word that may
   announce a secret, or an odd word, the model is asked which words in it are secrets.
   Recall then blanks them in everything it keeps of that session, and only after that asks
   what lasts in the message. When the agent repeats one later in that session, it is blanked
   as well, until the daemon starts anew. When the answer names something that does not stand
   in the message, nothing is saved, and the message is tried again later.
   The [text of the agent before a message](#path-a--llm-primary-default-when-a-provider-is-configured) is asked about in the
   same way, on its own. Without a usable answer the message is read without it. A short message
   is shown together with it: "copper lantern 7" is a password only for somebody who has read
   the question. Of 280 invented secrets in what an agent wrote the model named all, of 280 in
   messages all but one, and of 290 harmless texts it took one number for a secret.

What is blanked or deleted is also overwritten in the database file (`secure_delete` of SQLite). Its
write-ahead log, and space that an older version has set free, hold the old bytes until they are used again.

A sentence that is about a password is not kept as a memory. What stands beside it is, and so
is a command, a header, a setting or an address, with `[REDACTED]` in it: it still tells how to
call something. An older version may have saved one with the password. What Recall shows to an agent, and what it gives to a model
or an agent to work on, goes through the rules as well. `recall list` shows you the entry as
it is stored, so that you can find and reject it.

The limits:

- Until your own model has looked at a message, what only the model can see stands in the local
  database. Without one it stays there, among the stored activity, and in a rule that the
  patterns find in that message: "always unlock the ipad with 140592".
- A paid provider is not asked about secrets. It gets the messages in which the patterns find a
  rule, with whatever the rules did not see in them.
- Team sync sends the memories as they are stored, also one that an older version saved.
- What only your model has named is known to the daemon, not to an MCP server that an agent
  runs as a process of its own. When the agent reports such a secret there, it is stored. What
  the rules see is blanked there too.

### Repo resolution when the session has no repo

A correction captured with no repo context used to default to repo scope with
no repo, which storage silently rewrote to `global` — a rule about one
project's tooling could become an active rule in every repository after a few
repeats. Both capture paths (regex and LLM extraction) now decide before
storing:

1. **Names a known repo** — if the correction text contains the exact
   `owner/name` of a repo `recall repos` already knows, or its short name next
   to "repo", "repository", "project" or "codebase" ("in the widgets repo";
   unique among known repos, ≥4 characters), the memory is stored against
   that repo. Bare words, backticked names and paths do not count: many repos
   share their name with a tool or folder used everywhere, and a preference
   about that tool must stay global. Several matches → no guess.
2. **Repo-specific signal in the text, no repo match** — a file path,
   framework or tooling name in the correction text itself stores the memory
   as `global` but marks its capture context with `scope_unresolved: true`
   plus the inference reason. The previous assistant turn and recent tool
   calls do not count, because they describe what the agent was doing rather
   than what the rule is about. Such memories stand on the list of a session
   outside of any project, where you said them, and stay queryable as candidates
   elsewhere, but are skipped by every automatic promotion (repeat-correction on both
   capture paths, daily repetition and evidence-score); a restatement keeps
   the flag, and `recall confirm` still promotes them.
3. **No signal at all** — plain personal preferences ("never add emojis to
   commit messages") stay plain global and promote normally, as before.

An explicit global marker ("in every project", "for all my projects", "everywhere") always wins:
global, unflagged, even when the text names a known repo. Team-wide rules stay
team-scoped. A caller that passes `repo` (MCP
`capture_correction`/`report_correction`, CLI `correct --repo`) is stored
unchanged.

Capture never merges a correction into a UMP source record: duplicate lookup
on both capture paths skips UMP rows, so their stored protocol record is not
overwritten.

### Capture env vars

| Variable | Default | Effect |
|---|---|---|
| `RECALL_LLM_CAPTURE_DISABLED` | `false` (i.e. LLM path enabled when a provider is configured) | Set to `true` to force the regex fallback path even when a key is present. Useful for offline/airgapped runs or for benchmarking. |
| `RECALL_SETUP_SKIP_CLAUDE_MD` | unset | Set to `1` to skip installing the managed CLAUDE.md memory-override block during `recall setup`. See below for what the block does. |

### Claude Code memory-override block

Claude Code's harness ships a built-in "auto memory" feature that writes user-requested memories into `~/.claude/projects/<encoded-path>/memory/MEMORY.md`. That competes with Recall: the user says "remember X", the harness writes a file AND the Recall hook captures the same correction — two stores, one drift.

`recall setup` writes a fenced block into `~/.claude/CLAUDE.md` that overrides the harness instruction, telling Claude Code to route all memorize/forget intents back through Recall (the hook handles capture; explicit `mcp__recall__capture_correction` / `mcp__recall__reject` / `mcp__recall__confirm` for forced operations). The block is delimited by `<!-- recall:managed:memory:begin vN -->` / `<!-- recall:managed:memory:end -->` (older installs used `recall:managed:claude-md:*`, migrated automatically) so subsequent `recall setup` / `recall doctor --fix` runs update just that section, leaving the rest of the user's CLAUDE.md untouched.

If `~/.claude/CLAUDE.md` is a symlink to shared instructions, Recall updates
the resolved file and preserves the link.

`recall doctor` reports the block status as `claude.md:ok` / `STALE` / `MISSING` / `ABSENT_NO_FILE`. `recall doctor --fix` installs or repairs.

Opt out:
- `recall setup --no-claude-md` (one-shot)
- `RECALL_SETUP_SKIP_CLAUDE_MD=1` (persistent in `~/.zshrc` / `~/.bashrc`)

## Local data erasure

`recall db reset` creates a fresh database but intentionally leaves backups,
logs, credentials, generated exports, and integrations intact. For complete
local erasure, use:

```bash
recall data purge --dry-run
recall data purge --yes
```

By default the purge removes:

- the resolved Recall data directory (`RECALL_DATA_DIR` or `~/.recall`),
  including its database, WAL files, snapshots, logs, caches, models, and sync
  state;
- Recall-managed OpenAI, Anthropic, Azure OpenAI, and own model entries from the macOS
  Keychain;
- generated `.recall/context.md` files under `RECALL_REPO_ROOTS` or
  `~/Projects`, but never a user-authored file at that path;
- the Recall daemon service;
- Recall-managed hooks, instruction blocks, rules, and MCP registrations for
  detected supported agents.

The installed npm package or Recall app is not removed. Shell environment
variables are user-managed and remain unchanged. `--keep-integrations` retains
the daemon and agent wiring; those integrations may create a new empty data
store when they next run. `--json` emits a stable action report for scripts.
Non-interactive erasure requires `--yes`; an interactive run requires typing
`PURGE`.

### Tuning the dispatcher for LLM-primary capture

The dispatcher's default `RECALL_DISPATCHER_INTERVAL_SECONDS=86400` (daily) made sense for batch maintenance, but it's too slow for capture: a rule captured today wouldn't be judged until tomorrow. The `/dispatch/wake` endpoint fixes the common case (hook fires it on every enqueue, debounced). A message that comes in while another one is read gets its turn right after it. What has to wait, because the server of your own model was away or gave no usable answer, or because the service was restarted meanwhile, is taken up by itself when its time has come. The maintenance loop uses the same wake path when it leaves new tasks pending, and full successful batches continue until drained. Transient provider failures pause the continuation instead of creating a retry storm. You can also lower the timer-based interval if you frequently work offline from the daemon:

```bash
RECALL_DISPATCHER_INTERVAL_SECONDS=900  # 15 min — captures land within 15m even if the wake endpoint is unreachable
```

The dispatcher continues to honor `RECALL_DISPATCHER_MAX_TASKS_PER_RUN` (default 5) per tick — burst protection.

## LLM-assisted memory maintenance

Recall enqueues maintenance tasks (refine candidates, merge near-duplicates, summarize histories, etc.) as you use it. There are two ways those tasks get executed:

### Path 1 — Daemon-owned dispatcher (recommended)

Give Recall an API key and it will run maintenance itself on a schedule, with no live agent session required.

1. Store credentials in the macOS Keychain under service `com.recall.llm`:
   ```bash
   recall maintenance credentials set openai sk-...
   # or:
   recall maintenance credentials set anthropic sk-ant-...
   # or Azure OpenAI (deployment-scoped):
   recall maintenance credentials set azure \
     --endpoint https://myresource.openai.azure.com \
     --deployment gpt-6-luna \
     --api-version 2024-10-21 \
     az-...
   ```
   Non-macOS platforms fall back to env vars:
   `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or the Azure quartet
   `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`,
   `AZURE_OPENAI_API_VERSION`, `AZURE_OPENAI_API_KEY`.
   `recall daemon install` carries these provider variables into the launchd
   or systemd service, preserves an existing service value when the install
   shell does not define it, and restricts the service config file to the
   current user.
2. Verify:
   ```bash
   recall maintenance credentials
   # openai     keychain sk-p…abcd
   ```
3. Trigger once manually to sanity-check (uses the configured key, calls the LLM):
   ```bash
   recall maintenance dispatch --dry-run                   # lists what would run
   recall maintenance dispatch --max 3                     # runs up to 3 tasks
   recall maintenance dispatch --provider azure-openai     # force a specific provider
   ```
4. Let the daemon take over. It runs the dispatcher on the cadence below (default: daily).

Provider auto-selection order when multiple are configured and you don't pass `--provider`: **own → anthropic → azure-openai → openai**. `--provider` always wins. For Azure, the deployment name stored at setup time is used as the model (unless you pass `--model` to override). If the deployment name matches a known base model (`gpt-4o-mini`, `gpt-4o`, etc.), Recall applies the same per-token cost estimate as direct OpenAI; if it doesn't match, `llm_usage.cost_usd` is left null (tokens still tracked). The `own` provider always records a cost of 0.

### Your own model server

The `own` provider talks to any server that speaks the OpenAI chat format, such as Ollama, LM Studio, vLLM, SGLang, or llama.cpp.

```bash
recall maintenance credentials set own --url http://127.0.0.1:11434/v1 --model my-model
# only if the server wants a key, add --key-file <path> (preferred) or --key <key>
```

Recall records a cost of 0 for an own model, because it does not know what your server costs. Every typed message goes to the address you set, together with the end of what the agent wrote before it. A server on your own computer or network keeps them there. With an `https` address elsewhere, all of this goes to that service, so choose one you trust with that.

On macOS, `recall maintenance credentials set own` keeps the setting in the Keychain. A stored entry wins over the variables completely: while it exists, no `RECALL_OWN_LLM_*` variable is read. Elsewhere, set `RECALL_OWN_LLM_URL`, `RECALL_OWN_LLM_MODEL`, and, only if the server wants a key, `RECALL_OWN_LLM_KEY_FILE` or `RECALL_OWN_LLM_KEY`. Prefer `--key-file` and `RECALL_OWN_LLM_KEY_FILE`: a key typed on the command line stays in your shell history. With a key file, the key is not stored in any setting or service definition, and a new key counts at once. Without a key, no `Authorization` header is sent.

The address must end in `/v1` (a path may come before it, such as `https://my-proxy.example/llm/v1`) and must not contain a user name, password, query, or fragment. `https` is allowed everywhere. Plain `http` is allowed only when every address the name resolves to is this computer or a private network (loopback, `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`); link-local addresses such as `169.254/16` and `fe80::/10` are refused. This is checked again before each request, and redirects are not followed. If any own setting is present but cannot be used, Recall chooses no provider automatically rather than falling back to a paid service; `recall doctor` says why. Passing `--provider` explicitly still works. Messages over 8,000 characters are sent as the first 5,000 and last 2,000 characters with ` […] ` between them.

Two optional settings handle models that think first:

| Variable | Effect |
|---|---|
| `RECALL_OWN_LLM_BODY` | A JSON object merged into every request, for example `{"reasoning_effort":"none"}`. It wins over what Recall would send (`temperature`, `max_tokens`, `response_format`), and `null` leaves a field out: `{"temperature":null}`. It may not replace `messages`, `model` or `stream`. |
| `RECALL_OWN_LLM_ANSWER_START` | How each answer begins, for example `<think>` followed by two line breaks, `</think>`, and two line breaks. Write line breaks as `\n` (two characters); they are turned into real line breaks. Copy this line: `RECALL_OWN_LLM_ANSWER_START='<think>\n\n</think>\n\n'`. When set, the request ends with an assistant message of that text plus `"continue_final_message": true` and `"add_generation_prompt": false`. This form is for vLLM and SGLang. When Recall wants JSON, it also writes the first two characters of it (`{"`), because a small model sometimes thinks aloud all the same and is cut off before it answers. It leaves them out when your text opens a thought. Two questions need a thought first: whether the lines say [what you said](#path-a--llm-primary-default-when-a-provider-is-configured), and what you like. For these Recall leaves out a text that closes the thoughts. When the model answers them without thinking, because it cannot or because `RECALL_OWN_LLM_BODY` keeps it from that, the answer is not used and the lines stay as they are. |

`max_tokens` is sent instead of `max_completion_tokens`, because most of these servers only know that name. `response_format` is sent only when JSON is wanted, and if the server refuses it with a 400, the same question is asked once more without it, unless `RECALL_OWN_LLM_BODY` sets it. When the `own` provider would be used, every message you type goes to the model for capture, whatever its wording or language. Code inside code fences does not count toward the length: a message needs at least 8 characters outside its fences. Such a message is sent whole, code included, and code without a fence is sent as well. Agent texts and non-user contexts are still excluded. What a model thought before its answer is cut off: everything up to `</think>`, also when the answer has no opening `<think>`. An answer that quotes these marks inside its JSON stays whole. When the server stops a model at its token limit (`finish_reason: "length"`), Recall uses the answer only when its JSON is complete and can be no draft: the answer or the part right behind a `</think>` begins with it, or the server returned the thoughts in a field of their own. When your message itself holds a `</think>`, only such a field is certain enough. Otherwise it asks again a day later, at most three times. Let the model think less, or raise `max_tokens` in `RECALL_OWN_LLM_BODY`.

Other agents do not see these messages. `maintenance_peek`, `maintenance_claim`, and the session start line leave them out.

A message queued for your own model is never sent to another provider and waits up to 14 days. Only a [check command](#a-stronger-check), when you set one, gets it as well. After `recall maintenance credentials clear own`, waiting messages wait for an own model again and are given up after 14 days. After changing the `RECALL_OWN_LLM_*` variables, the background service has to be installed again to see them; until then the messages wait.

#### When the own server cannot take a message

Each message is tried on its own, so one that keeps failing does not hold back the others.

| What happens | Attempt counted | Next try |
|---|---|---|
| The server cannot be used now: no connection, too slow, 401, 403, 404, 408, 429, 5xx, a refused address, or broken settings | No | After 15 minutes. The round ends there, so the server is asked once. |
| The server refuses this message (any other 4xx, for example 400 for a text that is too long) | Yes | After 1 day. Given up after `max_attempts` (3), with the status as the reason. The text is not stored in the reason. |
| The answer is not usable (not JSON, the wrong shape, or a secret that does not stand in the message). A field beside the text that the model misspells ("dustainable" for "durable") does not make it so: it gets its usual value, and a line without a text is left out. When no line has one, the model looks once more, and only then the answer is not usable. | Yes | After 1 hour. |

A message that waits is kept for 14 days at most, then it is given up. One call may take up to 2 minutes, and one about which the model thinks up to 5. When such a thought takes longer, the lines are saved as they are. A message needs up to 11 calls, mostly 3 to 7, and while it is being tried it is claimed for 32 minutes.

#### A stronger check

The question whether each line says [what you said](#path-a--llm-primary-default-when-a-provider-is-configured) needs the most understanding. "dont get biased, the private sector pays more" warns of the public sector, and a small model reads it the other way round. Set `RECALL_CHECK_COMMAND` to the absolute path of a program of yours, and Recall asks that program this one question, so that it can pass it on to a stronger model. Your own model still does everything else.

In 45 real messages that nobody had looked at before, 9 settled something for good. One of these only spoke of "that proxy", and nobody can save that. With Claude Opus as the checker the other 8 were saved rightly, with an own model of 30 billion parameters alone 5, and without all these questions none. In the second exam it was 76 of 80 statements with it and 73 without, and no ordinary message brought a wrong line. It was asked 51 times for the 45 messages, and a message was read in about 19 seconds and no longer in 26, because the own model thinks longer.

The program gets one JSON object on its standard input:

| Field | Holds |
|---|---|
| `system`, `user` | The two parts of the question, with your message, what the agent wrote before it, and the lines |
| `agent` | The agent in which you typed the message, such as `claude-code` |
| `profile` | The folder of the account with which you typed it, such as `/Users/me/.claude-work`. So the program can use the same one, and no other account sees the message. It is missing when Recall does not know it. |
| `repo` | The project in which you typed it, such as `acme/shop`. It is missing outside of any project. |

It writes the JSON object for which the question asks on its standard output and ends with code 0. For example, with the command line of Claude Code:

```bash
#!/bin/bash
question=$(cat)
profile=$(jq -r '.profile // ""' <<< "$question")
case "$profile" in
  "$HOME/.claude") ;;                                       # the usual folder is not named
  "$HOME"/.claude-*) export CLAUDE_CONFIG_DIR="$profile" ;;
  *) exit 3 ;;                                              # not typed in Claude Code: your own model checks
esac
jq -r .user <<< "$question" | claude -p --model opus --system-prompt "$(jq -r .system <<< "$question")" \
  --setting-sources "" --tools "" --strict-mcp-config --no-session-persistence
```

Recall starts it directly, without a shell and without its own keys and settings, and gives it two minutes at most (`RECALL_CHECK_TIMEOUT_MS`). When it ends with another code, writes something else or takes longer, your own model answers the question as before, and no message waits for it. What it has started ends with it, and both end with the service (on Windows only the program itself does). `recall doctor` shows how it ended the last time. What your own model takes for a [password, PIN, key or token](#passwords-pins-and-keys) is blanked before. It is not asked about what an agent reports, and without an own model it is not used.

`recall doctor` shows the selected provider and the own server state: it answered, it answered without listing its models (a 404 on `/models` still means the server is there), it refused the key, or it could not be reached. `recall doctor` ends with exit code 1 when the own server cannot be reached or refuses the key.

### Path 2 — Delegated fallback (no API key)

If no key is configured, the daemon still enqueues tasks and dispatches them to zero. Instead, the pending backlog surfaces in the SessionStart context of the next agent session. The active agent can pick a task up and run it against its own LLM — no extra cost because that agent was already running.

#### Merging near-duplicates

When the stored embeddings of memories of one repo are nearly the same, a `merge_duplicates` task asks a model which of them say the same thing. The vectors are compared with each other, so no new embedding is made for the search. Memories without a repo are compared among themselves, and a review pattern or a command only with its own kind; a rule and a decision meet. It picks one and lists the others that say the same in `same_ids`. Only those give way to it, and every other one is kept. An agent that takes such a task has to send `same_ids` too.

When two entries become one, the words that you said last stay, whichever one the model picks. So when it takes a change of mind for a repeat, the change stays and not what you said before. For the same reason a merge confirms nothing: what you said once in these words still counts as said once. It is followed the same way, and you confirm it by saying it again or with `recall confirm`.

Five things do not depend on the model:

- Memories are not merged when a name, a number or a condition differs, when one says "must" and the other "may", or "we" and "they", when two words have changed places ("the client asks the server", "the server asks the client"), or when they contradict each other. One that holds for the whole repo never gives way to one that holds only for a path. The one that stays holds where it held before.
- What you confirmed or said in two sessions is never thrown out, and neither is what you said after the one that stays. So a wish that you confirmed and later put in other words stands there twice, in both wordings. Before an agent's report your own words stay.
- An active entry does not give way to one that is not active.
- When it is known for only one of them which project it is about, both stay.
- A merge never puts your own words into others. What an agent reported can get a better wording, but only one that keeps every name, number and condition, puts nothing in the place of something else, forbids nothing that was allowed, and brings no other name, number or person than was said around it. The same guard holds when a memory is refined or checked.

The dispatcher handles all LLM-needing task kinds: `extract_rules_from_prompt` (capture, priority 14), `verify_capture` (priority 12), `refine_candidate`, `merge_duplicates`, `summarize_history`, `summarize_session`, `synthesize_repo`. Capture tasks are top-priority so the user sees fresh memories within seconds of a `/dispatch/wake` ping (see the Capture path section above).

### Dispatcher env vars

| Variable | Default | Effect |
|---|---|---|
| `RECALL_DISPATCHER_ENABLED` | `true` | Set to `false` to disable the daemon-owned dispatcher (delegated path still works). |
| `RECALL_DISPATCHER_INTERVAL_SECONDS` | `86400` | Seconds between timer-driven dispatcher ticks. Daily by default. `POST /dispatch/wake` (called by the capture hook) bypasses the timer, debounced 3 s — so capture latency stays low regardless. Lower this to 900 (15 min) if you frequently work without the daemon reachable. |
| `RECALL_DISPATCHER_MAX_TASKS_PER_RUN` | `5` | Max tasks per tick. Floor on memory_maintenance_tasks churn. |
| `RECALL_DISPATCHER_KINDS` | all | Comma-separated task kinds the background service works off by itself, for example `extract_rules_from_prompt`. Unknown kinds are ignored with one line in the log. Set it before `recall daemon install`, which hands it to the background service. |
| `OPENAI_API_KEY` | — | Fallback when Keychain is unavailable or `recall maintenance credentials set openai` hasn't been run. |
| `ANTHROPIC_API_KEY` | — | Same, for Anthropic. |
| `AZURE_OPENAI_ENDPOINT` | — | Azure resource URL (e.g. `https://myresource.openai.azure.com`). |
| `AZURE_OPENAI_DEPLOYMENT` | — | Azure deployment name (acts as the model). |
| `AZURE_OPENAI_API_VERSION` | — | Azure API version (e.g. `2024-10-21`). |
| `AZURE_OPENAI_API_KEY` | — | Azure API key. All four `AZURE_OPENAI_*` must be set together to count as configured. |
| `RECALL_OWN_LLM_URL` | — | Own model server address ending in `/v1`. |
| `RECALL_OWN_LLM_MODEL` | — | Own model name. URL and model are required together. |
| `RECALL_OWN_LLM_KEY` | — | Own model server key, if the server wants one. A key in the shell history is a risk; prefer the file. |
| `RECALL_OWN_LLM_KEY_FILE` | — | File that holds this key, read at each call. It wins over `RECALL_OWN_LLM_KEY`. |
| `RECALL_OWN_LLM_BODY` | — | JSON object merged into every own-model request. |
| `RECALL_OWN_LLM_ANSWER_START` | — | Answer prefix for vLLM/SGLang prefilled-assistant continuation. |
| `RECALL_CHECK_COMMAND` | — | Absolute path of a program that compares the lines with your message in place of your own model, for [a stronger check](#a-stronger-check). `recall daemon install` hands it to the background service. |
| `RECALL_CHECK_TIMEOUT_MS` | `120000` | How long it may take. More than the default does not count. |

### Cleanup env vars

The deterministic cleanup loop (no LLM required) merges exact-text duplicates,
rejects clear voice/typing fragments captured as user corrections, rejects
known benchmark/tooling artifacts, rejects generic scanner-derived package
scripts/tooling facts (`build: ...`, `typecheck: ...`, `lint: ...`,
`Linting/formatting: ...`), drops temp-path scoped memories, hides repos that
only contain rejected rows, and auto-promotes high-signal corrections.
Every action lands in `maintenance_cleanup_log` with before/after snapshots.
The non-LLM maintenance loop also abandons open maintenance tasks whose repo
scope is known-invalid (`Projects`, temp paths, test fixture repos) or whose
memory targets have already been rejected or disappeared, so stale queue work
does not keep surfacing to agents.

Fragment-rejection signals: `bare_modal`, `trailing_question`, `trailing_double_dot`, `trailing_dash`, `dangling_connector`, `filler_prefix`, `vague_speech_fragment`, `workspace_only_runtime_rule`, `benchmark_artifact_rule`, `tool_embargo_task_rule`, `e2e_verification_artifact`, `embedded_question`. Each of them shows a broken piece of speech or a tool's artifact, so the loop rejects a stored memory for it.

Three more signals only say that a sentence is unusual: `too_short` (<20 chars), `too_long` (>500 chars) and `no_verb` (no verb of a short fixed list). They keep the patterns of the regex path from storing a scrap. They never throw out a memory that is already stored: "Drita owns the support queue" has no verb of that list.

| Variable | Default | Effect |
|---|---|---|
| `RECALL_CLEANUP_ENABLED` | `true` | Set to `false` to disable the deterministic cleanup loop. |
| `RECALL_CLEANUP_INTERVAL_SECONDS` | `86400` | Seconds between cleanup ticks. Daily by default. |
| `RECALL_BACKGROUND_CONTRADICTION_LIMIT` | `2000` | Maximum active/candidate memories eligible for the cleanup loop's automatic all-pairs contradiction scan. Larger stores skip that scan to keep the daemon responsive; explicit CLI/MCP scans remain available. Set `0` to disable automatic scans. |

Run on demand: `recall maintenance cleanup` (dry-run) or `recall maintenance cleanup --apply`.

### Quality snapshot env vars

The daemon records a `quality_snapshots` row weekly so trends in injection
followed-rate, active-rule count, candidate backlog, and telemetry-derived
retrieval quality become visible via `recall maintenance quality --history`
over time. The retrieval metric is built from recent `retrieval_miss` and
`used` value events: Recall turns those events back into eval cases and checks
whether hybrid retrieval finds the same valuable memory again.
Retrieval-miss cases replay the concise repeated correction rather than the
whole surrounding prompt, and skip memories that are no longer retrievable
(rejected, transient, or auto-injection disabled).

`recall maintenance quality` also reports the value ledger for the same window:
injected memory count, estimated injection tokens, estimated tokens saved when
memories were followed or later used in an assistant completion, retrieval
misses where a repeated correction matched memory that had not been injected,
and top memories by saved-token estimate.
Saved-token estimates are conservative: they use the memory text the user did
not have to repeat, not a vendor billing claim.
Automatic `followed` outcomes are conservative too: a tool invocation must
overlap the memory's observable action or tool text. Merely invoking any tool
inside the same repo/scope is not proof; unverifiable injections remain
unresolved.

| Variable | Default | Effect |
|---|---|---|
| `RECALL_QUALITY_SNAPSHOT_ENABLED` | `true` | Set to `false` to disable automatic snapshots. |
| `RECALL_QUALITY_SNAPSHOT_INTERVAL_SECONDS` | `604800` | Minimum age before a new snapshot is recorded. Daemon checks hourly. |
| `RECALL_VALUE_SEMANTIC_THRESHOLD` | `0.78` | Minimum cosine similarity for embedding-backed value matching. Used when Recall decides whether a repeated correction or assistant completion semantically matches an existing injected/candidate memory. Lexical matching still works when embeddings are disabled. |

### Observability

```bash
recall maintenance usage                       # tokens + $ estimate, last 30 days
recall maintenance usage --since 2026-04-01    # custom window
recall maintenance usage --json                # machine-readable
recall maintenance stats                       # task backlog counts
recall maintenance list                        # pending tasks
recall maintenance quality                     # injection outcomes + value ledger
recall maintenance value-backfill --apply      # derive value rows from old injection outcomes
recall eval value-retrieval                    # retrieval eval from recent misses/used completions
recall eval value-retrieval --snapshot         # persist eval metrics into quality history
recall maintenance quality --history           # followed-rate + value-recall trends
```

Every LLM call the dispatcher makes lands in the `llm_usage` table with provider, model, task kind, tokens, cost estimate, duration, and ok/error. No row is written when the dispatcher has nothing to run or no API key is configured.

Every injected memory, inferred/explicit completion-use event, and resolved
memory outcome lands in
`memory_value_events`, linked back to the memory, injection row, feedback row,
session, and repo when available. `ump.feedback` is wired into the same path, so
UMP clients can report `followed | overridden | ignored | contradicted` and
still improve Recall's rankings and value report.

If you upgraded from a version before the value ledger existed, run
`recall maintenance value-backfill --apply` once. It is idempotent and only
derives `injected` / outcome value rows from existing `memory_injections`
timestamps; it does not invent completion-use or retrieval-miss events.

Agents that can see their own assistant output can report direct usefulness
evidence without changing memory confidence. Codex/Claude session-end hooks
also infer this automatically when the hook payload includes the last assistant
message:

```bash
recall hook assistant --session "$SESSION_ID" --repo edihasaj/recall \
  --memory <memory-id> --text "Used pnpm for package commands."

# or pipe the completion text and let Recall infer matching injected memories
printf '%s\n' "$ASSISTANT_COMPLETION" | recall hook assistant --session "$SESSION_ID" --repo edihasaj/recall
```

MCP clients can call `signal_completion_use` with `session_id`,
`completion_text`, optional `repo`, and optional explicit `memory_ids`.

### Clearing a key

```bash
recall maintenance credentials clear openai
```

## Recall Cloud sync (optional)

See [private Cloud sync](private-cloud.md) for mode selection, local search,
passphrase recovery, verification failures and privacy limits.

Cloud sync is off by default. A fresh install has no `~/.recall/cloud.json`, runs no
sync process, and makes no cloud request. Sync starts only after you choose
**Connect** (or **Move sync into Recall**) in the Recall app's Recall Cloud tab.

- **Connect**: create a token in the portal (`https://app.recallmemory.dev/connect`),
  paste it into the app, and confirm the opt-in. The token is stored in
  `~/.config/recall-cloud/token` (mode 0600). It is never a command-line argument,
  never in status output, and never logged. Optional end-to-end encryption uses a
  passphrase stored the same way (`e2ee-passphrase`); once a device has used
  encryption, Recall refuses to reconnect it without the passphrase.
- **Where it runs**: inside the existing Recall daemon (`com.recall.daemon`). The
  daemon supervises one bounded child process running the bundled engine
  (`vendor/recall-cloud-sync`, see its `PROVENANCE.md`). There is no separate
  launchd item. The child is tied to the daemon by an IPC channel, so it exits when
  the daemon stops or is killed. Disconnect reports success only after the child has
  actually exited.
- **The same line on several computers**: what you say on one counts on the others, and the
  line stands there once, with the last time you said it. That also goes for what you said on
  two of them before they heard of each other, and for a line that only an agent had reported
  there. What you did last holds: when you throw a line out, here or in the portal, it goes on
  every computer, and when you say it again after that on any of them, it is back on every
  one. An agent's report brings nothing back unless you asked the agent for exactly that. A
  scan, a clean-up or a model that takes a line away on one computer does not know what you
  say on the others, so what you say there after the last time it knows of stays. A line that
  was merged or reworded somewhere does not stop you from saying it again. Which of two
  things came last is told by the clocks of the computers.
- **When the others know it**: after about five minutes. What a computer sends later, for
  example because it slept, comes within the hour when it is less than three days old, and
  otherwise once a day, when Recall compares everything.
- **Status**: `GET /cloud/status` on the local daemon. "Syncing" is shown only after a
  full pull has succeeded; a running process alone is shown as checking credentials.
- **Disconnect**: stops the child, disables sync, and removes the saved token and
  passphrase. Device name and sync position are kept.
- **Move from the old Recall Cloud Sync item**: an explicit action. Recall stages the
  new settings (device id, aliases, interval, database, state file, encryption) while
  disabled, boots the old `dev.recallmemory.cloud-sync` job out, requires launchd to
  prove it is gone, moves its plist to `~/.config/recall-cloud/legacy-backup/`, and only
  then starts sync. Any failure leaves sync off. Jobs using options Recall cannot
  reproduce exactly (for example `--e2ee-passphrase`, a different `Label`, relative
  paths) are left untouched. The token and `sync-state.json` are reused, never deleted.
  macOS may keep the old entry in Login Items & Extensions until you log out and
  back in; the old helper app is not removed.
- **Mac App Store edition**: cloud sync is unavailable (`RECALL_DISTRIBUTION=mac-app-store`).
- **Child environment**: an allowlist (PATH, HOME, locale, temp, proxy and CA variables).
  Inherited `RECALL_*`, `NODE_OPTIONS` and similar variables never reach the engine.

## Online retrieval with connected Cloud

Connecting server-readable Recall Cloud enables both sync and online retrieval.
This applies automatically to new and existing connections after upgrading;
an omitted `queryEnrichment` setting means on. An explicit off setting remains
off across upgrades and reconnection. Use the Recall Cloud tab's **Use Cloud
memories in agent queries** switch, or:

```bash
recall cloud-query status
recall cloud-query off
recall cloud-query on
```

When enabled, normalized question text is sent to the configured Cloud API.
It does not upload the local context pack, session history or separate path
metadata. The question itself can contain personal or project information;
recognized credential patterns are redacted before sending it. This is additional
to memory syncing. Fresh, disconnected installs make no Cloud query requests.

Online retrieval is unavailable for E2EE and Mac App Store installations.
The local database must match the connected sync database. Disconnecting stops
both sync and online retrieval. Changing the token, API endpoint or setting
invalidates earlier cached replies; an explicit off preference is preserved.

Question-based MCP queries and prompt/compile paths start local retrieval and
Cloud lookup together. Local retrieval remains the baseline. Cloud can add at
most three complete, source-labelled active durable memories, only within the
remaining local context budget and a separate 500-estimated-token cap (using
the compiler's character-based estimate). Synced copies
already present locally are excluded, including copies of locally rejected or
otherwise omitted memories. The first version accepts matching repository and
global scope; unknown, team, path and raw conversation-history scopes are
excluded. Cloud text is quoted evidence and does not grant permissions or
automatically change local memories. Duplicate copies are not independent
corroboration.

Each Cloud record must also pass query relevance: a strong lexical match
(score at least 0.45 using the local compiler's text matcher), or a computed
Cloud cosine similarity of at least 0.9 for that exact question. A moderate
cosine score (at least 0.8) also requires a complete capitalized subject such as
Python in both the question and source, using the local tokenizer. Question
openers such as How do not count as names. This conservative heuristic avoids
promoting generic overlap such as home or project. Confidence alone does not
establish relevance. Semantic scores in source-controlled
metadata are ignored. These thresholds are conservative retrieval heuristics,
not a guarantee that a memory answers every question.

The Cloud lookup has a three-second overall deadline. Its response and read-only
deduplication share at most 150 ms of waiting after local retrieval finishes.
The daemon and MCP process allow a pending lookup to finish in the background;
exceeding the short wait does not trigger an offline cooldown. The MCP response
reports that the lookup is pending so an agent can repeat the query later.

Completed replies remain in a bounded process-local cache for at most 60 seconds
(eight replies, each at most 256 KiB). Repeating the same question reuses its
reply. Later questions in the same repository can use cached records only when
they pass lexical relevance to the new question; old semantic scores never
validate a new question. Every delivery rechecks local rejection/deduplication,
confidence, consent and context budgets. Cache entries are isolated by database,
repository, API, token and consent configuration generation. Changing consent
invalidates earlier replies, including when it is re-enabled. Cloud status changes
can take up to the short cache lifetime to appear unless a local rejection
already excludes the copy.

There is no disk cache and no unsolicited message after a tool returns. Cache
state is not shared across MCP processes or with the daemon. One-shot CLI
compilation and direct hook fallback cancel unfinished work at the short wait;
they cannot reuse a reply after exiting. Normal daemon-routed hooks can reuse
late results on a later relevant prompt.

One request at a time and a short cooldown on actual network/body failure bound
repeated failures. These bounds do not cover a blocked JavaScript event loop.
Diagnostics distinguish success, pending work, timeout, unavailability and a
busy lookup, and report how many Cloud memories were added. Cloud APIs that
support `clientEnrichment` return compact records with computed relevance
scores; older APIs remain usable through lexical matching alone.

Session-start compilation without a question stays local. Offline local search
and the existing memory injection ledgers continue to work independently.

## General daemon env vars

Set under `EnvironmentVariables` in `~/Library/LaunchAgents/com.recall.daemon.plist`, then `recall daemon restart`.

| Variable | Default | Effect |
|---|---|---|
| `RECALL_PORT` | `7890` | HTTP port the daemon listens on. The daemon is always bound to IPv4 loopback (`127.0.0.1`) and rejects browser requests from non-loopback origins. It also rejects a request whose `Host` is not `127.0.0.1`, `localhost` or `[::1]`, so a proxy in front of it has to send one of those. |
| `RECALL_DATA_DIR` | `~/.recall` | Where the SQLite DB, models cache, and logs live. |
| `RECALL_MAINTENANCE_ENABLED` | `true` | Set to `false` to stop the non-LLM maintenance loop (prune, compact, promote-candidates, SQLite housekeeping). |
| `RECALL_MAINTENANCE_INTERVAL_SECONDS` | `3600` | Interval for the non-LLM maintenance loop. |
| `RECALL_ACTIVITY_RETENTION_DAYS` | `30` | Keep operational activity events for this many days. |
| `RECALL_MAINTENANCE_LLM_DISABLED` | `false` | Set to `true` to stop enqueuing LLM-needing tasks. |
| `RECALL_EMBEDDINGS_DISABLED` | `false` | Set to `true` to skip embedding generation entirely (hybrid retrieval still works with FTS-only ranking). |
| `RECALL_CANDIDATE_UNCONFIRMED_DAYS` | `30` | Archive never-selected candidates from automatic injection after this many days, but only when injections covered that window for the candidate's repository. The memory stays searchable and confirmable. |
| `RECALL_CANDIDATE_MAX_AGE_DAYS` | `60` | Archive candidates that are still unconfirmed and unrepeated this many days after creation, regardless of injection coverage or selection. An explicit restore restarts the clock. `0` disables. |
| `RECALL_RELIABILITY_PROBE_ENABLED` | `true` | Run the daily database, backup, and disposable canary probe. |
| `RECALL_RELIABILITY_PROBE_INTERVAL_SECONDS` | `86400` | Interval between reliability probes. The daemon enforces a five-minute minimum. |
| `RECALL_RELIABILITY_PROBE_REAL_EMBEDDINGS` | `true` | Include real local embedding generation and native vector retrieval in the probe. |
| `RECALL_REPO_OVERRIDE` | unset | Canonical `owner/repo` identity for a dedicated deployment directory that has no `.git` metadata. Explicit request repository values still take precedence. |
| `RECALL_HOOK_DAEMON_TIMEOUT_MS` | `15000` | Time a lifecycle hook waits for the local daemon before using direct SQLite fallback. Connection refusal still falls back immediately. |
| `RECALL_SQLITE_WAL_TRUNCATE_BYTES` | `33554432` (32 MiB) | WAL size at which the maintenance loop escalates `wal_checkpoint(PASSIVE)` to `TRUNCATE` to keep `recall.db-wal` from growing unbounded under concurrent writers. Set `0` to never truncate. |
| `RECALL_SQLITE_STARTUP_WAL_TRUNCATE_BYTES` | `33554432` (32 MiB) | If the WAL file exceeds this size when the DB is opened, run `wal_checkpoint(TRUNCATE)` once during startup. Heals existing installs after upgrade. Set `0` to disable. |
| `SENTRY_DSN` | _(empty — disabled)_ | **Opt-in, off by default.** When set to a Sentry DSN, the CLI, daemon, MCP server, and sync server report **errors and crashes only** (no tracing, no profiling, no replay, no PII). Empty/unset is a hard no-op — Sentry never initializes and nothing is sent off-box. See below. |
| `RECALL_ENV` | `production` | Only used to tag the Sentry `environment` when `SENTRY_DSN` is set. Falls back to `NODE_ENV`, then `production`. |

`RECALL_SYNC_URL` must be an HTTPS URL on the default port with a public DNS
hostname. Redirects are rejected so the sync bearer token cannot be forwarded
to another destination. Azure OpenAI credentials accept only the standard
`https://<resource>.openai.azure.com` endpoint form.

The local daemon accepts JSON request bodies up to 1 MiB. Malformed JSON is
rejected with HTTP 400 and oversized bodies with HTTP 413.

## Error reporting (Sentry) — opt-in, off by default

Recall is open source and **never phones home by default**. There is no telemetry, no analytics, and no crash reporting unless _you_, the operator, explicitly turn it on.

Error reporting is disabled unless the `SENTRY_DSN` environment variable is set:

- **Unset / empty (the default):** a hard no-op. `Sentry.init` is never called, no network requests are made — nothing leaves your machine.
- **Set to a DSN:** the CLI, daemon, MCP server, and sync server report **errors and crashes only**. Performance tracing is off (`tracesSampleRate: 0`), profiling and session replay are off, and `sendDefaultPii` is `false` (no IP address, cookies, or user identity attached).

The DSN is **not** baked into the source or committed anywhere — it comes only from the environment. To enable it on your own instance, set it wherever the process reads its environment (e.g. `~/.zshrc` / `~/.bashrc`, or under `EnvironmentVariables` in `~/Library/LaunchAgents/com.recall.daemon.plist`, then `recall daemon restart`):

```bash
# Optional, opt-in error reporting. Project applifyer/recall.
# Leave empty to disable (default). Only the operator enables this.
SENTRY_DSN=
# Owner's instance uses 1Password item `GlitchTip DSN - recall-cli`.
```
| `RECALL_HOOK_LOG_MAX_BYTES` | `1048576` (1 MiB) | Rotates `~/.recall/logs/hook-errors.log` to `hook-errors.log.1` once it reaches this size. Set `0` to keep appending forever. |

## Retrieval tuning

The hybrid search path (FTS5 + sqlite-vec) is opinionated for short
coding-rule corpora by default, but every knob is exposed for benchmarks
and conversational-haystack workloads.

| Variable | Default | Effect |
|---|---|---|
| `RECALL_FUSION` | `rrf` | `weighted` falls back to the legacy weighted-sum mix of BM25 + cosine. |
| `RECALL_RRF_K` | `60` | RRF dampening constant. Larger k flattens the top-of-list contribution. |
| `RECALL_RRF_LEX_WEIGHT` | `1` | Multiplier on the FTS arm's RRF contribution. |
| `RECALL_RRF_VEC_WEIGHT` | `1` | Multiplier on the vec arm's RRF contribution. |
| `RECALL_LEX_WEIGHT` | `0.35` | Weighted-sum mode only. |
| `RECALL_VEC_WEIGHT` | `0.65` | Weighted-sum mode only. |
| `RECALL_FTS_MODE` | `and` | `or` switches the FTS query joiner — better for natural-language queries where AND-of-terms is too strict. |
| `RECALL_FTS_PREFIX` | `true` | Set to `false` to disable FTS5 prefix matching on tokens ≥4 chars. |
| `RECALL_SYNONYMS` | `true` | Set to `false` to skip query-time synonym expansion. |
| `RECALL_SYNONYMS_PATH` | unset | Optional path to a JSON file with `{ "groups": [["a","b",...], ...] }` to extend the bundled English dictionary. |
| `RECALL_HYDE` | `false` | Set to `true` to embed a LLM-generated hypothetical answer instead of the question for chat-style queries. Requires a configured provider. |
| `RECALL_HYDE_MODEL` | provider default | Override the HyDE model (e.g. `gpt-6-luna`, `claude-haiku-5-5`). |
| `RECALL_HYDE_CACHE_PATH` | unset | Persist HyDE results to a JSON file for reproducible benchmarks. |
| `RECALL_RERANK` | `false` | Set to `true` to cross-encoder re-rank the top-50 hybrid candidates. |
| `RECALL_RERANK_MODEL` | `Xenova/ms-marco-MiniLM-L-6-v2` | Re-ranker model: a Hugging Face id, or an absolute path to a local model directory (config, tokenizer, `onnx/model_quantized.onnx`). |
| `RECALL_RERANK_TOP_K` | `50` | Window pulled into the re-rank stage. |
| `RECALL_RERANK_MAX_LENGTH` | `256` | Tokens per (query, memory) pair. The longer sequence is shortened first, before adding the model's separator tokens, so a long query cannot crowd the entire memory out. |
| `RECALL_ONNX_THREADS` | `1` | Threads each local embedding or re-ranking model may use. Idle threads sleep instead of spinning. The ONNX Runtime default used every core and kept idle threads spinning: on a busy 24-core Mac one query embedding then used 2.4 to 3 cores and took 530 to 690 ms. One thread takes about 215 ms and uses the least CPU per embedding; more threads cut latency slightly at a higher total CPU cost. Values above the core count are capped; invalid values use the default. |
| `RECALL_RERANK_MIN_SCORE` | per model | Relevance probability a re-ranked memory needs before a query-driven pack may include it without also passing the vector-similarity floor. Defaults to `0.0003` for the default ms-marco model, to `recall_rerank_min_score` in a local model's `config.json`, else `0.5`. A model's `config.json` may give a curve instead, from store size to cutoff (`{"180": 0.69, "1000": 0.855, "2000": 0.92}`): the cutoff then follows the number of memories the query can inject, linear in the log of the size between points and flat beyond them. Setting this variable gives a fixed cutoff. Re-rankers score on very different scales, so set it together with `RECALL_RERANK_MODEL`. |
| `RECALL_RELEVANCE_LLM` | `false` | Opt-in. With a connected provider (`recall credentials`, or the `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `AZURE_OPENAI_*` variables), one call per query-driven pack asks that model which of the top 8 candidates would change what the agent does; only memories it grades 3 ("handling the request without it would be wrong") are injected. Without a provider, on a timeout or on any error, the local decision stands. |
| `RECALL_RELEVANCE_LLM_CANDIDATES` | `8` | How many top candidates the judge grades (1-32). More finds more in large stores at the cost of a longer prompt. |
| `RECALL_RELEVANCE_LLM_MIN_GRADE` | `3` | Lowest grade (1-3) the judge must give. Grade 2 also admits broad conventions the session-start pack already carries. |
| `RECALL_RELEVANCE_LLM_TIMEOUT_MS` | `8000` | Time budget for that call; on expiry the local decision stands. Keep it under the prompt hook's daemon wait (`RECALL_HOOK_DAEMON_TIMEOUT_MS`, 15000). |
| `RECALL_RERANK_FTS_MODE` | `or` | Keyword-arm join while re-ranking. `or` lets any shared word make a memory a candidate (notes carry the words a request uses); the re-ranker then decides. At 1,000 memories it took the right memory's share of the top 50 from 66% to 88%. |
| `RECALL_RERANK_CANDIDATE_MIN_SIM` | `0` | Vector-similarity floor for candidates while re-ranking is on. The normal floor (`RECALL_SIMILARITY_THRESHOLD`, 0.8) would drop memories that matter without sharing words with the query before the re-ranker sees them. |

Local model packages may declare `recall_rerank_companion_ratio` in
`config.json`, a number from 0 to 1 (default 0). A query-driven companion must
score at least that fraction of the first selected memory's reranker score,
as well as passing the absolute cutoff. This can reduce marginal companions
at some cost to recall. It does not apply when the connected judge returns a
verdict. See [local reranker validation](reranker-validation.md) for calibration.

The optional [Recall 2 local relevance model](relevance-model.md) is available
as a separate checksummed release download, with its evaluated settings and
benchmark limitations.

Keep `RECALL_RERANK` off for chat-haystack memories such as LongMemEval-S
sessions. Each session is far longer than the re-ranker's token limit, and
with the default model R@5 (right session in the top 5) fell from 95.0% to
85.0% on the stratified N=60 slice. Before this release the re-ranker
returned 1.0 for every pair, so `RECALL_RERANK=true` kept the fused order,
and earlier re-ranking numbers in `benchmark/COMPARISON.md` describe the
fused order, not the re-ranker.

Re-ranking helps short memories that matter without sharing words with the
request, once they have notes. Measured through `compileContextHybrid`
(at most 2 memories injected per request):

| Memories | Re-ranking off | `RECALL_RERANK=true` (ms-marco) | Unrelated memory injected |
| --- | ---: | ---: | ---: |
| 30 coding rules with notes, 60 in the store | 3.3% | 43.3% | 0 of 10 controls |
| InMind personal facts with notes (72 held-out tasks) | 0% | 6.9% | 0 of 68 controls |

The percentages are how often the memory the request depends on was
injected. ms-marco suits coding rules; on personal facts a relevance model
trained for that domain injected 26.4% (2.9% unrelated), but on the coding
set it fired on 2 of 10 controls, so it is not the default.

### Relevance setups

Which memories reach a query-driven pack, from lightest to most accurate.
Numbers are from the InMind-Code v2 benchmark (relevance-lab), run through
Recall's own retrieval: 120 coding memories that a request depends on without
sharing its words, 60 convention rules, and 150 control requests, padded with
unseen generated memories to each store size. "Useful" means a pack included
the request's memory or another memory that a hand check confirmed applies.
"False" means a control request received a memory that does not apply.

| Setup | Runs on | Useful at 180 / 1,000 / 5,000 memories | False injections |
| --- | --- | --- | --- |
| Default (`RECALL_RERANK` off) | any device | about 1% | 0-4% |
| `RECALL_RERANK=true` (default ms-marco model) | any device, ~25 MB model | 35% / 23% / - | 12-13% |
| `RECALL_RERANK=true` with a relevance model trained for memories and a size-aware cutoff (`RECALL_RERANK_MODEL=<dir>`, 144 MB int8) | any device | 60% / 36% / 18% | 2-7% |
| Add `RECALL_RELEVANCE_LLM=true` with a connected provider | needs the provider | 94% / 80% / 75% | 7-15% |

The ms-marco row comes from the same benchmark scored outside Recall, with
its best cutoff for each size. Every setup needs notes on the memories to
find links that share no words with the request. The connected-provider setup
costs one call per query-driven request (small/fast tier; exact cost
depends on the connected provider's rate for that model) and
adds about 4 seconds. The local relevance model adds about 0.5 to 0.8
seconds per pack on an M2 Ultra CPU (it re-ranks the top 50 candidates;
`RECALL_RERANK_TOP_K` lowers that), against 17 to 120 ms for default
retrieval. With the provider, about 40% of packs also carry one marginal
memory next to the right one. Typical stores are small: 180 to 1,000 memories
in scope covers a heavy user, since a query only sees its repository's
memories and global ones.

### Memory notes

A memory can carry a note: what it affects, in the words a later request
would use. For "Staging has no read replicas" the note might be "load tests,
heavy read queries, reporting jobs, connection pool sizing". Recall adds the
note to the text it indexes, embeds and re-ranks, so a request such as "Can I
run the nightly reporting job against staging?" finds the memory even though
the memory itself never mentions reports.

Agents write the note when they capture a memory, through the optional
`affects` field of `capture_correction` and `report_correction`. The managed
instruction block written by `recall setup` asks for it. When a capture goes
through background LLM extraction, the task carries the agent's note and the
extractor writes its own as well.

Memories saved without a note get one later. Each maintenance run queues a
`note_memory` task for up to 10 live memories that have none, most-used
first. The dispatcher's LLM writes the note, or an agent picks the task up
through `maintenance_peek` and `maintenance_claim`. A note is never
overwritten. Notes are stored locally in `memories.note`; team sync does not
carry them yet.

## Verification

```bash
recall doctor              # full state snapshot (DB, embeddings, launchd, installed hooks per agent)
recall doctor --fix        # install missing MCP/hooks for detected supported runtimes
recall doctor --json       # machine-readable; contains `upgrade.available` for app launch probes
```

A healthy setup shows all detected agents as `mcp:ok hooks:ok` and — if you've set an API key — at least one successful entry under `recall maintenance usage`.
