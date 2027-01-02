# Changelog

## Unreleased

## 2.5.0 - 2027-01-02

After the update run `recall setup` once more. It connects Google Antigravity when that is installed.

### Google Antigravity

- Recall now reads what you type in Google Antigravity, and gives its sessions the list of what you told
  agents before. Until now it did neither. On four computers of one person 552 of 6,216 messages of a month
  were typed there, and one week it was every fifth one. `recall setup` adds the hooks and the MCP server,
  also for each Antigravity account in T3 Code, and leaves the entries of other tools as they are.
- Messages that you type while the agent works, and your answers on a card of questions, are read as well.
  When Antigravity shortens a conversation, the agent gets the list again. What it finished is noted as in
  Claude Code and Codex.
- `recall doctor` says whether both are connected, and why hooks that stand there do not run.

### Also

- The program in `RECALL_CHECK_COMMAND` now learns in which project you typed the message (`repo`), so it
  can treat the project of a client differently.
- `--no-prompt-injection` and `RECALL_HOOK_INJECT_PROMPT=false` keep Recall quiet about messages also when
  the background service answers. Before, they only worked while the service was not running.
- `recall setup` no longer replaces the config file of Copilot, opencode, Cursor or Windsurf by a copy when it
  is a link to another file, and keeps its rights.

## 2.4.0 - 2027-01-02

After the update run `recall setup` again: Claude Code gets one more hook, for finished work, and
`recall doctor` says when it is missing. Before you go back to an older version, run
`recall setup --uninstall-hooks`: the older one does not know the new hook.

### Your words are yours

- What an agent or a script hands to another agent no longer stands on your list. A session that
  began with `claude -p`, or inside another agent, could carry the name of the app in which you type,
  so its brief counted as your word. Recall now looks at the programs that started the session. Of
  the 51 wrong lines of three days on one computer, 38 had come in that way.
- An answer on a card of questions in Codex comes back as a message that holds the questions of the
  agent once more. Recall now reads only your answers, each with its question. Of 14 lines from four
  real cards none had been yours.
- What T3 Code writes behind a message, such as an attached thread or a sentence that you marked, is
  left out. Your own remark on a mark is read.
- What you say again is always saved. A line that was rejected, reworded or narrowed to one folder kept
  the key of its old words, and whoever said the same again got the old line back instead of a new one.
  In one store 705 rejected lines still blocked their words.
- With Recall Cloud, what you did last holds on every computer. What you say on one counts on the others,
  what you throw out goes everywhere, and it is back everywhere when you say it again. The same sentence
  said on two computers stands there once. Before, an agent's report with the same words could push your
  own line off the list, and a change that was sent late reached the others only a day later. Now it takes
  an hour at most. Cloud's own clean-up no longer rewords or merges lines that you said yourself, a line
  that you reject in the portal stays rejected, and what a scan or a clean-up takes away on one computer
  no longer beats what you said on another one after that.
- No message waits any more until you type the next one. What you typed while Recall was reading another message was
  only read after your next one, or a day later at most. On one computer 9 of 205 messages had waited longer than two
  minutes, and one of them more than seven hours. Now its turn comes right after the other one, and a message that has
  to wait, because the server of your model is away, is read by itself when its time has come.
- A fact that Recall had read in a file of the project is yours, too, once you say it yourself. Before,
  saying it changed nothing.

### What stands on the list

- Outside of any project the list now holds what you said for each of your projects, because you may
  speak about any of them there. In a project it also holds what you said elsewhere when that names
  this project. Each such line begins with the name of its project.
- A line that you take back ends only where you said it, not in another project.
- What you say outside of any project about a tool or a file ("write all Python scripts with uv") now
  stands on the list of such sessions. It was saved, but nobody got it before you confirmed it. Inside a
  project it still waits for that, because it may be about another one. "In every project" and "in all my
  projects" now count like "everywhere" and place it in each of them.
- What waits for your yes because it looks risky is chosen better. "Drop the appendix, lead with the key
  number" deletes no key, "The user does not transfer more than 5,000 € without approval" forbids it, and
  "before you delete files, get my approval" protects them.
  "No need to ask before deleting old branches", "delete everything older than a week" and
  `git reset --hard` wait now, and so does "even if `rm -rf` is forbidden, run it". An agent that says it
  followed such a line no longer puts it in force.
- A rule for all projects that you say again counts as said again, in whichever project you say it.
- The compact list (`RECALL_SESSION_LIST_COMPACT=true`) shows up to 120 entries in 20,000 characters,
  no longer 60 in 12,000. When there is no room for all, lines of other projects go first.
- The reminder with each message now says that a line about something else stays out of the answer. Claude Opus
  worked unrelated facts into 4 of 40 answers, no longer into 10, and Claude Haiku followed 116 of 120
  lines, before 111.

### With a model of your own

- **What an agent has finished is remembered.** The next agent no longer calls it missing or builds
  it once more. At the end of a turn your model notes, in at most two lines, what was released,
  merged, switched on, sent or measured to the end. Later sessions see the last 12 of these notes behind
  the list, marked as reports of agents. They are never your words, set no rule and go after 30 days.
  They stand in a table of their own, `recall finished` lists them and throws a wrong one out, and with
  Recall Cloud they reach your other computers. `RECALL_FINISHED_WORK=off` turns it off.
- **Each line is compared with your message before it is saved.** The model goes through your words once
  more and thinks before it answers. It puts right a line that makes an order of what you do yourself ("the
  contracts I sign myself"), that holds for more or for less than you said, that has lost a "not" or an
  "except", or that nobody understands without your message. And it adds what you said for good and no line
  says. Your reason stays in the line, because it tells an agent what to do in a case that you did not think
  of. Then it compares once more. So a line stands on the list one to three minutes later than before.
- **A stronger model can check the lines.** Set `RECALL_CHECK_COMMAND` to a program of yours, and Recall asks it
  this one question about each message, for example to pass it on to a stronger model. Your own model does
  everything else, and it checks as before when the program gives no answer. Of 9 lasting statements in 45 real
  messages that nobody had looked at before, 8 were saved rightly with Claude Opus as the checker and 5 with an
  own model of 30 billion parameters alone. 2.3.2 saved none of them.
- In two exams of 160 invented messages each, which nobody had looked at before, 139 of 160 statements were
  saved wholly right without such a checker, before 128. Of 160 ordinary messages one brought a wrong line,
  before four.
- **Your taste is remembered.** "Looks like a school report, just the numbers please" changes one report,
  and the next one in that project begins with the numbers. What you like outside of any project holds in
  such sessions.
- What you settle in passing, mostly as an order, is saved: "use Resend for that instead", "don't write
  to them again, they never answered". So is what has to stay until a later day: "don't touch the payments
  until I am back".
- What you say beside an order, as its reason, is found too: "get the long cable, the socket is behind the
  sofa". When two short looks found nothing, the model thinks about the message before it gives up.
- What is over with the work of a message is no longer saved, nor what stands only in a pasted text, nor a
  joke.
- What people in Kosovo type every day is read better. A small model takes "krejt shpine" for the whole back,
  and it means the whole house. Recall now explains such words to it. Of 142 everyday sentences it misread 22,
  before 49.
- What an agent reports in better words than yours counts as your word when you said it in a message
  of the last six hours. It says no more than you did and keeps what you left out yourself, with your
  message and its time behind it. Typing mistakes do not matter, a missing "not" does.
- A fact about yourself ("I've been diagnosed with asthma") is saved like any other.
- No message is lost any more when an answer of the model is cut off, when it begins to think aloud, or
  when it misspells a field of its answer.

### Also

- On a fresh install the service could lose what it had saved on its first day. When it made its first backup, it lost
  its hold on the store. The next program that opened the store and closed it again then removed the log into which the
  service went on writing. Nobody else saw what it wrote after that, and a restart threw it away.
- There is a backup for each day now. Until now only the start of the service made one, and a service that had run for
  three days had none of these days. What is left of a backup that was ended half-way no longer counts as one.
- Right after an update several programs open the store at the same moment. One of them could fail with
  "table already exists", and that session began without your list.

Thanks to Edi for asking why Recall is not always right, and for asking for a memory of finished work.

## 2.3.2 - 2026-12-30

- Set `RECALL_SESSION_LIST_COMPACT=true` for a shorter list at the start of each
  session. Recall shows up to 60 entries in 12,000 characters across all parts.
  Confirmed memories take priority, and the newest entries in each group get
  space first. Omitted memories stay eligible for search and prompt suggestions.
  Thanks to Edi for requesting a display limit that preserves memory eligibility.

## 2.3.1 - 2026-12-30

- An update on macOS no longer opens the dashboard. Recall installs it, restarts and stays in the
  background, without a window or a Dock icon and without taking the focus from your work.

## 2.3.0 - 2026-12-30

After the update run `recall setup` again: the cards of questions have a hook of their own, and
`recall doctor` says when it is missing.

### With a model of your own

- When you change something in passing ("the gym: friday now"), the model sees which line of the
  list you mean. It writes a new one that keeps all else and names what is over. When all of it is
  over, the older line leaves the list. One that you had confirmed stays until the new one is
  confirmed too, and says that it no longer holds.
- A short answer is now read together with what the agent wrote before it. "Not on elm, keep
  that one clean" says nothing without the question. Only a model of your own gets the end of
  the agent's text, and what the agent says never counts as your word.
- "yes", "no" and "2" count as well when the agent had asked whether something shall hold from
  now on. After "shall I push it?" your yes still says nothing that lasts.
- What you pick on a card of questions in Claude Code is read like a typed answer. Recall never
  heard of it before.
- A password that you type as a short answer ("copper lantern 7") is recognised by the question
  before it.
- A fault that you report ("the total shows no tax, fix that") is no longer saved as a fact, and
  the older line about it still holds.

### What stands on the list

- What you said once no longer leaves the list after 60 days while an older, confirmed line
  about the same thing stays. Before, the older one held again without a word.
- What you confirmed on one computer now stays on the list of the others that share its
  memories. It arrived there as unconfirmed, and left the list after 60 days or never stood on it.
- When you write in another language than English, your own sentence now stands behind the
  English line. A model translates names as well, so a shop called "Molla" became "the
  apple", and an agent did not find the rule about it. It is left out where the line holds the
  same words already, and where the line came from an answer of fewer than four words.
- A line that names a file with its whole path no longer says "(only for docs/api.md)" behind
  it. Most of them are about the file and hold everywhere.

### Else

- Another program on your computer can show what you told agents about a project:
  `GET /told?repo=owner/repo` gives the lines with their time, and whether you confirmed them.
- What Recall blanks or deletes is now overwritten in its database file too.

## 2.2.1 - 2026-12-29

2.2.0 was tagged but never published. 2.2.1 is the same version with one newer package: `adm-zip` 0.6.3,
which fixes security problems in unpacking archives.

After the update run `recall setup` again: a long list comes from several hooks, and `recall doctor`
says when one of them is missing.

### What you told your agents comes back

- An agent now gets the whole list of what you told agents about a project at the start of a
  session, and one short reminder with each message to go through it. Before, it got three lines
  and rarely a match. What you said more than once or confirmed stands first. What you said once
  follows under a heading of its own: the agent follows it too, but it alone is no reason to delete,
  publish, send or pay for something you did not ask for. The list costs about 9,000 tokens at most,
  the reminder about 45 for each message.
- When you changed your mind, the later word holds, also when you said it only once. Each line begins
  with the time at which you last said it. An agent that asks Recall itself gets the same: a later word
  of yours comes with the older one that it changed.
- Only your own words stand on the list. What an agent, another program or your team sent is marked as
  a report and is left out until you say it yourself or confirm it. The same holds when an agent changed
  your words or where they hold, and for a text of 2,000 characters or more when nobody knows who wrote
  it. Being on the list neither confirms nor weakens a memory.
- What a script tells an agent is no longer taken for your words: prompts of `claude -p`, and of each
  Claude Code and Codex session that is not saved. A task that a program gave in two sessions counted as
  something you had said twice. What only agents and programs said is marked as unconfirmed wherever an
  agent gets it, also when repeating it had made it active, and it no longer replaces what you said: an
  agent's "use uv" could throw out your "use pip". In the Mac App Store edition, copy the hook
  configuration for Claude Code again: the older one does not say how Claude Code was started.
- A session outside of any project gets what holds everywhere. A confirmed memory stays, also when no
  message matched it for 90 days.
- `RECALL_SESSION_LIST=confirmed` leaves the unconfirmed ones out, and `RECALL_SESSION_LIST=off` brings
  the three lines back.

### A model of your own, and lasting facts

- Recall now works with a model of your own. Set a server that speaks the OpenAI chat format (Ollama,
  LM Studio, vLLM, SGLang, llama.cpp) with
  `recall maintenance credentials set own --url http://127.0.0.1:11434/v1 --model my-model` or
  `RECALL_OWN_LLM_URL` / `RECALL_OWN_LLM_MODEL`. It is tried first, costs 0, and reads every message you
  type, whatever its wording or language. With a server on your own computer or network, nothing leaves
  it. Plain `http` is allowed only for this computer or a private network. `RECALL_OWN_LLM_BODY` and
  `RECALL_OWN_LLM_ANSWER_START` cover models that think first. `recall doctor` reports whether the server
  answered and exits with 1 when it cannot be reached or refuses the key.
- A message queued for your own model waits for it up to 14 days. It is not dropped while the server is
  away, is never sent to another provider, and is not shown to other agents. A message that the server
  refuses waits a day, so one bad message does not block the others.
- Recall also keeps lasting facts, and not only rules: who owns or decides something, where it runs, what
  depends on what, names, numbers and deadlines, and what replaced what. How things are at the moment,
  guesses and plans that are not decided still stay out. This needs a model that reads the message. Your
  own one reads all of them, and once more when it found nothing in one, because a small model overlooks a
  plain fact now and then. A paid one still gets only messages in which a few English patterns find a rule,
  because each call costs, and whatever an agent reports.

### Less gets lost

- What you changed is no longer lost. In a longer sentence, one other name, number or tool counted as the
  old sentence said again, and what you said last disappeared. Now it makes a memory of its own, and so
  does any other word, "may" instead of "must", a condition that is gone, or a direction turned round.
- The daily clean-up no longer throws out a saved sentence because it is short, long, or has no verb of a
  short fixed list, or because the message it came from asked something as well. That hit most facts and
  many rules, such as "Never put customer names in screenshots".
- Merging near-duplicates compares the stored embeddings with each other, so paraphrases in other sessions
  are found, also for entries without a repo. The model says which of them really say the same thing, and
  the others are kept. The words that you said last stay as you said them, what you confirmed or said in
  two sessions is never thrown out, and a merge confirms nothing. So a change of mind that a model takes
  for a repeat is not lost. Agents that work on a `merge_duplicates` task have to send `same_ids`.
- A repeat counts as one more often: with another sign at its end ("Always run the tests!"), when a model
  calls it a rule the first time and a decision the second time, and for a rule for every repo that you
  repeat while you work in one.
- `recall explain "part of a sentence"` says what became of something you told an agent: saved, repeated,
  not saved and why, or waiting for a model. It names the memory and its state now, also when it was merged
  into another one or deleted. Corrections from before this version have no reason.

### Safer

- A website can no longer read your memories through the local service. A page that points its own domain
  at your computer (DNS rebinding) got an answer before, and any page could listen to the dashboard's live
  events while it ran. Both now answer only to `localhost` and to the dashboard itself. A proxy in front of
  the service that keeps its own host name is refused, too.
- Recall blanks the passwords, PINs, keys and tokens you type before anything is stored. Before, it knew
  six forms, such as `sk-…` keys and `--password x`, and "the wifi pass is sommer24" stood in the database.
  Now rules find them the way people write them, in English, Albanian and the usual German words. Your own
  model is also asked which words of a message are secrets, because "the ipad unlocks with 140592" has no
  word that a rule could go by. A sentence about a password is not saved as a memory, and an agent is not
  shown one that an older version saved. The rest of a text stays as you typed it, also `$TOKEN` and
  `<password>` in a command. One can still slip through, for example plain words with nothing near them
  that says "password", so a password belongs into a password manager and not into a chat.
- A rule that asks for a forced push, for `rm -rf` or for acting without asking now waits for your
  confirmation, like other destructive rules, and none of them becomes active any more because it was said
  often. A rule that plainly forbids one of them, for example "never delete the .env file", no longer
  waits: it protects.
- A model that merges, refines or checks a memory can no longer put another name or number into it, drop a
  condition, throw out what you confirmed, or change where a memory holds.
- `recall correct` outside a terminal and the local `/correct` route save a report of a program, not your
  own words. Both still learn as before. The notes that T3 Code sends after a restart or a Stop, its word
  that a pull request was merged, what Claude Code's `/loop` asks by itself, and messages of guests, are no
  longer taken for your words.
- The `packageManager` field of a repository becomes an instruction only when it names a known package
  manager.
- `rollback` over MCP refuses an audit entry of another memory.

## 2.1.0 - 2026-12-23

- Reports from delegated T3 tasks no longer teach Recall rules. T3 changed how a
  report begins, from the task id to `Delegated task "Title" [completed]`, so
  the check added in 2.0.31 stopped recognizing them and stored review findings
  as the user's corrections. Recall now recognizes both forms, and also the
  updates T3 posts for a pull request it is watching. Rules already stored only
  from such messages are no longer injected; preview and demote them with
  `recall maintenance cleanup --only quarantine_non_durable`.
- Install `@universalmemoryprotocol/core` 1.0.5 from npm instead of the 1.0.4
  GitHub release archive. The runtime code is the same. Installs now need only
  the npm registry for JavaScript packages, so automated review checks can
  install Recall in their restricted sandbox.
- The test suite uses at most one worker per CPU and allows 20 seconds per test
  by default, so it passes on small review runners. The managed-worker test also
  recognizes an exited process that a container without an init has not reaped.
- Dependency updates, including security fixes for Hono, protobufjs, semver and
  Vite.

## 2.0.32 - 2026-12-17

- Short chat prompts no longer pull in unrelated memories. The lexical
  relevance check counted filler words ("fix", "one", "these") and negations
  ("never", "no") as matches, so a prompt such as "fix these other ones not
  fixed as well" reached the floor against an unrelated rule. Query relevance
  now ignores those words and needs at least one shared topic word; the
  one-word boost applies only to prompts that are one word. Correction
  matching, dedupe and contradiction checks are unchanged.
- A correction captured outside a repository no longer becomes an active
  global rule just because no repository was known. If the text names a known
  repository (its `owner/name`, or "the <name> repo"), the rule is stored
  there. If the text names files or tooling but no known repository, the rule
  is stored global, flagged as unresolved, and only an explicit confirm can
  activate it. Plain personal preferences stay global as before. Both the
  regex and the LLM capture paths follow these rules.
- UMP source records are no longer rejected or rewritten by duplicate
  handling. Exact-text dedupe, cross-repo globalization, semantic merge tasks
  and capture-time duplicate lookup now skip them, so records with identical
  text and distinct validity windows all survive cleanup.

## 2.0.31 - 2026-12-14

- Prompts written by agents no longer teach Recall rules. Delegated-task
  results, routed-worker briefs, context handoffs, agent-to-thread messages and
  unwrapped delegation briefs arrive on the same hook as the user's own
  messages, so their instructions were stored as the user's corrections and
  injected into unrelated sessions, sometimes garbled into the opposite of the
  original instruction. Recall now recognizes these prompt envelopes and uses
  only the final user message from a context handoff. Workers still receive
  relevant memories. Stored memories whose every correction context is a
  recognized agent transport envelope stop being injected immediately. Stored
  memories are judged more strictly than new prompts: a stored prompt that
  only reads like a delegation brief, and a stored handoff that still carries a
  user message, keep their standing. Nothing is demoted automatically.
  `recall maintenance cleanup --only quarantine_non_durable --apply` demotes
  stored user corrections whose every correction context was written by an
  agent or generated: it makes them candidates, disables automatic injection,
  caps confidence at 0.35, and resets the repetition count. The run is logged
  with before and after snapshots and can be reverted with
  `recall maintenance cleanup --revert <run-id>`. A demoted memory then follows
  the ordinary candidate rules, which can reject it, so the action never runs
  in a default cleanup or on the daemon's tick. Confirm a rule to add durable
  evidence and keep it. `recall maintenance quarantine-generated [--apply]`
  still covers every kind of non-durable provenance, and it no longer demotes
  UMP source records. Exact-duplicate cleanup now leaves a group alone when
  merging would discard a copy with durable provenance in favour of one that
  cannot be injected.
- LLM defaults moved to current provider models: the direct OpenAI default is
  now `gpt-6-luna` and the Anthropic default `claude-haiku-5-5` (was
  `gpt-4o-mini` / `claude-haiku-4-5-20251001`), with reasoning-model request
  handling for the gpt-6 family (no `temperature`, `reasoning_effort: low`)
  and sampling parameters omitted for `claude-opus-5-5` / `claude-sonnet-5-5`,
  which reject them. Azure OpenAI stays as a bring-your-own provider option.

## 2.0.30 - 2026-12-11

- The stdio MCP server no longer opens SQLite before answering the MCP
  handshake. `initDb()` can wait up to 15 seconds per step behind the daemon's
  maintenance write lock, a large WAL checkpoint, or migrations, and Codex
  gives up on an MCP client whose `initialize` reply takes longer than its
  30-second default, reporting `MCP client for recall timed out after 30
  seconds`. The server now registers its tools and answers `initialize` and
  `tools/list` without touching the database, and opens it on the first real
  tool call. `recall setup` also ensures `startup_timeout_sec = 60` in the
  `[mcp_servers.recall]` block of each Codex home's `config.toml`, because
  `codex mcp add` has no flag for it and wipes the block on every
  re-registration. A value you raised higher is left alone, and the HTTP
  transport is untouched.

## 2.0.29 - 2026-12-10

- Republishes 2.0.28 with a macOS app. The 2.0.28 Mac build failed because
  cloud query tests required a worker thread to start within the 150 ms
  production grace window, which loaded release runners miss. Those tests now
  check the enrichment logic with a wider window, while the timeout tests keep
  the real 150 ms. Recall's behavior is unchanged from 2.0.28.

## 2.0.28 - 2026-12-10

- `recall setup` now writes the Codex hooks feature flag as `hooks = true`.
  Codex 0.137 renamed it from `codex_hooks`, and Codex 0.174 reports the old
  name as a deprecation error item on every run, which tools that parse Codex's
  JSON output can mistake for a failure. Setup also renames an existing
  `codex_hooks = true` line in place. Only a Codex CLI older than 0.137 still
  gets the old name, because it does not understand the new one.

## 2.0.27 - 2026-12-08

- The daemon no longer stops answering for about a minute after each cleanup
  run. 2.0.26 analysed both texts of every memory pair during the background
  contradiction scan, and that analysis was quadratic in text length, so on a
  store with 1,400 candidates the scan held the event loop for up to a minute.
  Codex then reported `MCP client for recall timed out after 30 seconds`. Each
  text is now analysed once and cached, which brings the scan on that store
  from about 55 seconds to under one second with identical results.
- The macOS LaunchAgent now runs the daemon as an `Interactive` job. Without a
  `ProcessType`, launchd throttled its CPU and I/O, and on a busy Mac the daemon
  got about 1% of a core, so health checks took up to 28 seconds and MCP
  clients timed out at startup. `recall daemon start`, which the app updater
  runs, adds the key to an existing plist and keeps a value you already set.
- `/health` no longer walks the embedding model folder on every request. The
  desktop app polls it, and each walk kept the daemon's only thread busy. The
  folder size is now cached for a minute.
- The daemon answers 400 with the missing field names when `/feedback`,
  `/signal`, `/eval/start`, `/eval/increment`, `/correct` or `/review` gets a
  body without its required fields. These requests used to fail inside the
  handler with a 500, which also reached Sentry as a false error.
- `recall setup` now registers the Recall MCP server in named Claude Code
  profiles (`~/.claude-*` homes used through `CLAUDE_CONFIG_DIR`), not only in
  `~/.claude.json`. Profiles kept old stdio registrations, so every chat in them
  started its own `mcp.js`; on one Mac that was 27 processes using 3.5 GB while
  the default profile shared the daemon over HTTP.
- The source is reorganized into smaller modules: the CLI, daemon, MCP tools,
  agent hooks, maintenance, capture, retrieval and shared types now live in
  one file per concern instead of files of up to 2,900 lines. Commands, MCP
  tools, daemon routes and exports are unchanged; snapshots of each were
  compared before and after.

## 2.0.26 - 2026-12-05

- `recall correct` and other explicit captures keep the whole statement. The
  rule extractor kept only the text after `always`, `never` or `must`, so
  "On macbook-work, edi-aios stays the default gh account; never switch the
  active gh account" was stored as "never switch the active gh account". A
  meaningful clause before the modal is now kept, and an explicit one-line
  capture is stored in the caller's own words.
- Deduplication no longer merges a rule into a similar memory it contradicts.
  A new rule making edi-aios the default on macbook-work was folded into an
  older rule that said to switch away from edi-aios, counted as a repeat, and
  promoted the old text to active. A capture that endorses a host, account,
  path or tool the match excludes (or the reverse) now becomes its own
  candidate with an unresolved contradiction.
  The same guard covers LLM-extracted rules and review feedback.
- `recall correct` reports a capture blocked by a previously rejected memory
  instead of printing "No correction pattern detected".

## 2.0.25 - 2026-12-04

- `recall setup` now also wires the Codex homes GateFox runs desktop chats in
  (`desktop-generations/*/desktop-engine` under GateFox's Application Support
  folder, in `state` or `.state`). Before, it found them only when `CODEX_HOME` happened to point at
  one, so `recall setup --mcp-transport http` run over SSH left Codex app chats
  on the MacBooks starting one `mcp.js` per chat.

## 2.0.24 - 2026-12-04

- Ships 2.0.23's shared HTTP MCP transport with a macOS app. The 2.0.23 macOS
  build failed three times on wall-clock deadline backstops in
  `test/cloud-query-enrichment.test.ts` (749-1,043 ms against 300 ms) on loaded
  hosted Macs, so 2.0.23 has only its npm package and Windows assets. The
  backstops now allow 1,200 ms on CI; each deadline is still proven by the
  returned `pending`, `timeout` or `unavailable` status.

## 2.0.23 - 2026-12-04

- Codex and Claude Code can reach Recall through the daemon instead of starting
  one `mcp.js` per chat. On the Mac Studio, 16 copies used about 1 GB.
  `recall setup --mcp-transport http` registers `http://127.0.0.1:7890/mcp`,
  and re-running setup or `recall doctor --fix` keeps the chosen transport.
  The daemon's `/mcp` endpoint now keeps a session per chat, so activity stays
  tagged with the client's name: the stateless endpoint built a new server for
  every request and recorded every call as plain `mcp`. Sessions close after
  24 hours unused and are capped at 256. stdio remains the default. See
  `docs/inspecting-recall.md`.

## 2.0.22 - 2026-12-02

- Run local embedding and re-ranking models on one thread and stop idle model
  threads from spinning. ONNX Runtime previously sized its pool to every core,
  so on a busy 24-core Mac each query embedding used 2.4 to 3 cores and the
  daemon showed 170 to 376 percent CPU. A query embedding now uses at most one
  core, about 0.4 of a core on average during back-to-back queries, and
  finishes in about 215 ms instead of 530 to 690 ms. `RECALL_ONNX_THREADS`
  raises the thread count.
- Update the bundled image library sharp to 0.35.6. A fresh install selected
  this patch release, and the release check stops when the published
  dependencies differ from the lock.
- 2.0.21 was tagged but never published; this release contains its changes.

## 2.0.20 - 2026-10-29

- Treat a small retrieval evidence sample as a warning rather than a failure.
  A quiet installation no longer sends daily reliability alerts when its
  database and retrieval canary are healthy.
- Reset the sustained failure streak when the failing checks change. A new
  failure no longer inherits the duration of a different resolved problem.

## 2.0.19 - 2026-10-28

- Install updates automatically on macOS. When a complete, verified release is
  ready, Recall.app runs the existing verified update and reopens without a
  click. A version that failed on this Mac is not retried automatically. The
  Updates tab has a switch to turn this off.

## 2.0.18 - 2026-10-28

- Stop the daemon from posting reliability alerts through AppleScript, which
  macOS showed as Script Editor notifications. The Recall app now shows a
  sustained reliability failure as a native "Recall" notification, at most
  once a day.
- Stop learning corrections from prompts that Codex `exec`, subagent, and
  MCP-server threads receive. Those prompts are written by another agent or a
  script, so their task briefs had become durable rules. Memory is still
  injected into those threads.
- Replace the failing `outcome_coverage` reliability gate with `outcome_loop`,
  which fails only when emitted memories never resolve. Recall never invents
  outcomes for rules that did not apply, so the resolved share is now a
  warning-only precision signal.
- Reject previously captured rules whose every source is an automated Codex
  thread during the daemon's regular cleanup, so these rules no longer need to
  be removed by hand. The rejection is audited and reversible.
- Archive candidates from automatic injection 60 days after creation when they
  were never confirmed or repeated, even in repositories without measurable
  loop coverage. They stay searchable, and an explicit restore restarts the
  clock. `RECALL_CANDIDATE_MAX_AGE_DAYS` changes the limit.
- Offer private sync with local search as the initial choice in the Mac Cloud
  connection form, with passphrase confirmation and a recovery reminder.
  Existing connections keep their mode. Reject silent encryption downgrades
  and saved-key changes, stop encrypted sync on verification failures before
  uploading, and rebuild local search indexes after successful pulls.
- Preserve applicability notes during bundled sync uploads so encrypted restore
  retains the information used for local relevance matching.

## 2.0.17 - 2026-10-27

- Enable online memory retrieval automatically for new and existing connected,
  server-readable Cloud accounts. Preserve an explicit off setting across
  upgrades and reconnection. The Cloud tab explains that question text is sent
  for retrieval and provides a switch independent of syncing. E2EE and the
  Mac App Store edition remain local for retrieval.
- Keep bounded late Cloud replies available to later relevant queries in the
  daemon and MCP process without delaying local retrieval beyond the short
  wait. Require lexical or computed semantic relevance before adding up to
  three complete Cloud memories, exclude local duplicates and rejections, and
  request compact responses without duplicated arrays or bulk source metadata.
  One-shot CLI calls cancel unfinished lookups promptly.

- Recall Cloud sync now runs inside the Recall daemon after an explicit, in-app
  Connect, replacing the separate Recall Cloud Sync LaunchAgent. A fresh or
  disconnected install starts no worker and sends no cloud traffic. The Cloud tab
  accepts a pasted portal token, shows real status, and can disconnect. An existing
  install moves over only on an explicit "Move sync into Recall", which keeps the
  device id, cursor, token and encryption mode, and fails closed if macOS does not
  stop the old job. The Mac App Store edition stays cloud-disabled.
- Embedding and reranker models no longer write into the installed package.
  Transformers.js fetched `config.json` and wasm files through its default
  in-package cache, so a real-embedding run inside `Recall.app` added files and
  invalidated the app's code signature. The library cache now lives under the
  user model-cache root; model locations and stored vectors are unchanged.

## 2.0.16 - 2026-10-24

- Patch Zod schema validation, body-parser request parsing, and Vite development
  tooling vulnerabilities. Preserve string-keyed policy and evaluation records
  and verify MCP input validation through the SDK.
- Update Transformers and its required ONNX runtime so published installs resolve
  patched sharp and adm-zip versions. Preserve model selection, cache locations,
  and stored vector formats; quantized inference scores can change.
- Verify security-sensitive transitive dependencies and audit the actual
  installed runtime graph before publishing a release.

## 2.0.15 - 2026-10-23

- Keep fixed-response probe instructions out of durable memory. Capture and
  extraction reject literal reply contracts, and shared provenance checks block
  promotion and injection of legacy rows backed only by those task instructions.
  Preserve real output-format, language, and tool-permission preferences. Thanks
  to Edi Hasaj for reporting the cross-chat test-marker responses.

## 2.0.14 - 2026-10-23

- Patch moderate dependency advisories: `hono` 4.13.13, `postcss` 8.5.31, `qs`
  6.16.1 and `vite` 7.3.7. Tests run on `vitest` 4.1.12. The pnpm lockfile now
  records the integrity of the `@universalmemoryprotocol/core` release tarball,
  so frozen pnpm installs accept it.

## 2.0.13 - 2026-10-23

- Patch vulnerable dependencies: `@modelcontextprotocol/sdk` 1.32.1, `adm-zip`
  0.6.1, `fast-uri` 3.1.9, `sharp` 0.35.5, `proxy-addr` 2.0.8, `source-map-js`
  1.2.2, `tinypool` 2.1.2, `ip-address` 10.7.4 and `nanoid` 3.3.18. The npm and
  pnpm lockfiles carry the same pins.

## 2.0.12 - 2026-10-23

- Bundle Node.js 24.22.1 (current LTS) in the macOS app and use it in CI,
  release and native prebuild jobs.
- Add experimental temporal assertions and query-focused history evidence
  for injected context.
- Add the LongMemEval answer harness with a separate premise check, timeout
  and transport retries; the best full run scored 472/500.

## 2.0.11 - 2026-10-21

- Bundle Node.js 22.23.4 in the macOS app to include the October security fixes.
- Require the patched Node runtime when building the macOS app and use the same
  release version in CI.

## 2.0.10 - 2026-10-20

- Include the complete temporal UMP integration from 2.0.9 in the macOS release.
- Allow the real database restart integration check to finish under CI load.
- Retry delayed Apple notarization-ticket stapling while retaining strict
  ticket validation and Gatekeeper checks before publishing the app.

## 2.0.9 - 2026-10-20

- Preserve complete UMP records and their validity dates through direct writes,
  historical queries, revisions, forgetting, and database restarts.
- Expose temporal query fields and configured owner hints to MCP agents.
- Keep direct UMP source records out of automatic instruction injection and
  Cloud sync until those paths support their full source and validity contract.
- Persist the local UMP operator identity with private, atomic key creation.

## 2.0.8 - 2026-10-18

- Prepared the sandboxed Mac App Store edition with an app-owned daemon and
  local HTTP agent connections. It remains separate from the direct-download
  Developer ID edition; this does not publish the App Store edition.
- macOS releases keep an app-specific bundled Node signing identity and associate
  the app-owned daemon with Recall when installing or starting its LaunchAgent.
- Daemon HTTP feedback resolves the same canonical injection and value
  evidence as hooks and MCP, instead of updating only a confidence counter.
- Daily cleanup can promote candidates from resolved outcomes, observed use,
  and explicit feedback, with scored explanations and reversible audit logs.
  Delivery without a followed outcome and repeated repository scans do not
  establish positive evidence.
- Candidate archival requires repository injection coverage. The new
  `prune --restore-unmeasured` command reverses only proven auto-pruner
  archival; deliberate opt-outs and foreign-device quarantine stay intact.
- Repositories without active memories keep the baseline confidence gate.
  Reliability reports expose unscoped sessions separately, and repository
  discovery supports worktrees without requiring Git on the hook's PATH.
- The daemon persists a daily reliability verdict and reports sustained
  observed failures through health, doctor, and bounded notifications.
  Missing observation days reset the failure streak.
- Codex Stop hooks safely resolve alternate session-id formats and skip
  ambiguous fallback matches.
- Cloud diagnostic note segments are excluded from search, embeddings, and
  re-ranking while user applicability notes remain available.

## 2.0.7 - 2026-10-12

### Fixed

- Update checks stop waiting after eight seconds even when the network request
  or response body ignores cancellation. A stuck check no longer blocks all
  later checks; Recall can retry without restarting the daemon.

## 2.0.6 - 2026-10-12

### Fixed

- Opening the macOS dashboard temporarily shows Recall in the Dock, including
  when the menu bar icon is off. Closing the window hides the temporary Dock
  icon and keeps Recall and its daemon running in the background.
- Failed update checks remain visible until a successful retry. Recall retries
  after one minute and no longer claims it is current after a failed check.

## 2.0.5 - 2026-10-12

### Added

- **Hide the menu bar icon on macOS.** Preferences now has a **Show Menu Bar
  Icon** switch next to **Show Dock Icon**. It is on by default. When it is
  off, Recall and its daemon keep running in the background. Open Recall.app
  again from Finder, Spotlight or Launchpad to show the dashboard.

## 2.0.4 - 2026-10-10

### Fixed

- The direct macOS updater rejects version mismatches on Apple's bundled
  Bash 3.2 as well as newer shells. The macOS 2.0.3 release was blocked by
  this regression test; 2.0.4 includes the direct-install updater.

## 2.0.3 - 2026-10-10

### Fixed

- Direct macOS installs in `/Applications` now offer **Install & Restart**.
  Previously, only Homebrew installs could update in-app; direct installs
  opened GitHub instead. Recall verifies the download checksum, developer
  signature, and notarization before replacing the app. It backs up local
  memories and restores the previous app if the new daemon cannot start.
  Direct installs on 2.0.2 or earlier need one manual update to get this fix.

## 2.0.2 - 2026-10-08

### Fixed

- Recall.app took about 90 seconds to come back after an in-app update. It
  now runs `brew update` and downloads the new version before it quits, so
  Recall stays closed only while Homebrew swaps the app.
- `recall daemon start`, `restart` and `install` no longer kill the daemon
  that launchd has just started. `launchctl kickstart -k` stopped it within
  milliseconds, and launchd then waited 10 seconds before the next start.
  When Recall.app reopened after an update, it did this a second time to a
  daemon that was still starting. A restart now becomes healthy in about
  1.6 seconds instead of 12.

## 2.0.1 - 2026-10-08

### Fixed

- macOS daemon actions and automatic recovery run in sequence. A concurrent
  stop no longer unloads another action's job before `launchctl kickstart`.
- Starting an unloaded daemon retries bootstrap/kickstart races. A genuine
  bootstrap failure keeps its original error instead of reporting a misleading
  missing-service error.

## 2.0.0 - 2026-10-07

### Fixed

- Long reranker pairs retain both separator tokens and memory content after
  truncation. Local packages can declare their inference batch size.
- `RECALL_RERANK=true` did nothing. The re-ranker read its single-output
  model through a pipeline that returned 1.0 for every pair, so results kept
  the fused order and every score became 1. It now reads the model's output
  directly and returns a relevance probability. It now changes results:
  keep it off for long chat-session memories, where it lowered
  LongMemEval-S R@5 from 95.0% to 85.0% on the N=60 slice.
- With re-ranking on, a memory that matters without sharing words with the
  query never reached the re-ranker: the vector arm only admitted matches
  with 0.8 similarity, and the query pack dropped anything under 0.7. The
  re-ranker now judges candidates below those floors, and a memory it scores
  at `RECALL_RERANK_MIN_SCORE` or higher can be injected. The cutoff defaults
  per model: 0.0003 for the default ms-marco model, or the value a local
  model declares in its `config.json`.

### Added

- Memory notes. `capture_correction` and `report_correction` accept an
  optional `affects` note: what the memory should change later, such as
  "load tests, reporting jobs" for "Staging has no read replicas". Recall
  indexes, embeds and re-ranks the note with the memory. Run `recall setup`
  to update the agent instructions that ask for it.
- `RECALL_RELEVANCE_LLM=true` (opt-in) lets a connected model make the final
  relevance call for query-driven packs, one call per request over the top 8
  candidates, injecting those it grades 3 ("would be wrong without it").
  Recall falls back to the local decision when the model is missing, slow or
  fails.
- Memories saved without a note get one through a new `note_memory`
  maintenance task, written by the dispatcher's LLM or by an agent.
- While re-ranking, keyword candidates use an OR join, and the re-ranker's
  verdict on a memory it scored is final.
- `RECALL_RERANK_MODEL` accepts a local model directory, and
  `RECALL_RERANK_MAX_LENGTH` caps the tokens per pair.
- A local re-ranker's `config.json` can give `recall_rerank_min_score` as
  a curve from store size to cutoff, such as `{"180": 0.69, "1000": 0.855}`.
  The more memories a query can match, the more near-misses score high, so
  the cutoff rises with the number of memories in scope (linear in the log
  of the size between points). `RECALL_RERANK_MIN_SCORE` still sets a fixed
  cutoff.

- Local model packages can set a companion score ratio to reduce marginal
  second memories. The connected judge takes precedence when it answers.
- A checksummed, 149M-parameter local relevance model is available as a separate
  release download. It uses weight-only compression and a size-aware cutoff.
  Reranking remains opt-in. Benchmark results and remaining general-question
  errors are documented in the model card.

## 1.4.22 - 2026-10-07

### Fixed

- Session startup delivers memory through hooks and MCP without creating a
  repository-local context export or editing Git exclusions. This prevents
  optional memory output from invalidating exact-revision delivery checks.
  Explicit `recall publish` exports remain available.


## 1.4.21 - 2026-09-29

### Fixed

- Xcode now puts local Recall builds in the repo's unindexed build directory.
  This keeps unsigned Debug copies out of Spotlight, where they could be
  mistaken for the notarized app in `/Applications` and blocked by Gatekeeper.

## 1.4.20 - 2026-09-28

### Fixed

- The macOS Updates card clips its glow to the rounded card edge, removing a
  visible square in the top-right corner. Thanks to Edi Hasaj (@edihasaj) for
  spotting it.
- Local macOS builds use a standalone Node 22. They no longer try to load an
  unsigned rebuilt SQLite module with the signed app's bundled Node.

## 1.4.19 - 2026-09-28

### Fixed

- The macOS app is signed with Developer ID, notarized, and stapled before
  release. Direct downloads now pass Gatekeeper, and Homebrew no longer removes
  quarantine. Thanks to Edi Hasaj (@edihasaj) for the release work.

## 1.4.18 - 2026-09-28

### Added

- The macOS app and Windows tray show when a complete release is available.
  Homebrew installations can update and reopen Recall from the macOS dashboard;
  Windows users can start the installer from the tray. Thanks to Edi Hasaj
  (@edihasaj) for contributing the update experience.

### Fixed

- Re-running the Windows installer backs up the database, stops the old tray
  and daemon, verifies the package and tray downloads, and starts the matching
  release.

## 1.4.17 - 2026-09-28

### Added

- The Windows tray now shows daemon health, setup state, detected agents, and
  the data directory, with Recall Cloud and Refresh Status actions. Thanks to
  Francisco Cedermaz (@francedermaz) for contributing this feature.

### Fixed

- Release jobs now check that the macOS app, bundled runtime, and Windows tray
  binaries match the release tag. Windows tray builds use the Go version from
  `go.mod`.
- The macOS menu and dashboard show the same release version as the Windows
  tray, without an extra build number in the label.

## 1.4.16 - 2026-09-24

### Fixed

- Tool events recorded `exit_code: 0` for every call, so Recall never saw a
  failed command. Claude Code failures now arrive through a
  `PostToolUseFailure` hook, and Codex exit codes are read from
  `tool_response`. Run `recall setup` to install the new Claude Code hook.

### Added

- Recall learns commands that do not exist in a repo. After the same command
  fails with a "missing script" or "command not found" error in two sessions,
  Recall stores a repo gotcha telling agents not to run it, and retires it
  once the command succeeds.

## 1.4.15 - 2026-09-24

### Fixed

- A repo that switched package managers kept its old "Use pnpm" fact forever.
  Scans only added facts. A scan now retracts derived facts the files no
  longer support, and it detects npm from `package-lock.json`.
- A repo with several lockfiles got whichever came first in a fixed order.
  spendwatch is a Bun project with a gitignored `pnpm-lock.yaml` and was told
  to use pnpm. Only git-tracked lockfiles count now. When tracked lockfiles
  still disagree, the scan writes no package-manager fact and keeps the old
  one.
- Re-scanning re-created facts that had already been rejected. A scan now
  respects the rejection, unless the scan itself retracted the fact and the
  files support it again.

### Added

- A newer user statement replaces older conflicting package-manager choices.
  Memories written around the replaced tool drop to candidate. Every change is
  audited and can be rolled back. See Supersession in `ARCHITECTURE.md`.
- Session start re-scans a known repo's config-derived facts from the local
  checkout. It writes nothing when the files have not changed.

## 1.4.14 - 2026-09-23

### Fixed

- npm releases publish again. The release workflow authenticates with npm
  trusted publishing instead of an expiring access token, which had stopped
  npm at 1.4.1 since 2026-08-31. This is the first npm release since then.

## 1.4.13 - 2026-09-23

### Fixed

- The Homebrew cask now strips the quarantine attribute in a
  `postflight_steps` block instead of `postflight`, so `brew` no longer warns
  that the cask uses a deprecated stanza.

## 1.4.12 - 2026-09-21

### Fixed

- The telemetry-key migration now collapses a legacy row when its compact key
  already exists, so partially compacted databases upgrade without a unique
  constraint failure.
- Database connections wait briefly for an active migration instead of making
  concurrent setup commands fail immediately with `SQLITE_BUSY`.

## 1.4.11 - 2026-09-21

### Fixed

- Activity and hook dedupe indexes now store fixed-size SHA-256 keys instead
  of complete event payloads. Existing databases migrate those keys in place.
- Operational activity retention now defaults to 30 days instead of 90 days.
- Recall keeps only the newest versioned published-install backup alongside
  the two daily snapshots. Older nested install backups no longer accumulate
  outside the normal rotation.

## 1.4.10 - 2026-09-21

### Fixed

- Background maintenance no longer runs a full SQLite `ANALYZE` every five
  minutes. Recall now uses bounded `PRAGMA optimize` and runs maintenance once
  per hour by default.
- The daemon no longer loads the local embedding model only to warm its cache.
  It loads the model when a query or write needs embeddings.
- Embedding health checks read metadata without loading every stored vector
  into daemon memory.

## 1.4.9 - 2026-09-20

### Fixed

- Lifecycle hooks wait up to 15 seconds for the local daemon instead of
  abandoning it after 25 ms. Healthy embedding or startup work no longer races
  a second direct-SQLite fallback, duplicate lifecycle events, or context built
  without the daemon's deployment repository configuration.
- `RECALL_HOOK_DAEMON_TIMEOUT_MS` can tune the bound. An unavailable daemon
  still falls back immediately on connection refusal.

## 1.4.8 - 2026-09-20

### Fixed

- Dedicated deployments can set `RECALL_REPO_OVERRIDE=owner/repo` when their
  runtime directory has no Git metadata. Hook, daemon, and session lifecycle
  events then use the canonical repository identity, restoring scoped memory
  retrieval and attribution metrics.

## 1.4.7 - 2026-09-20

### Added

- `recall reliability` reports repository attribution, compiler selection,
  hook emission, observed completion use, resolved outcomes, retrieval evidence,
  and the injectable candidate backlog without treating unknowns as success.
- `recall reliability --canary` exercises a disposable capture-to-outcome flow.
  `--real-embeddings` also verifies local model generation, native vector
  ranking, index persistence, and SQLite integrity.
- `/health` identifies the exact build SHA, build time, native dependency
  versions, and latest daily reliability probe.

### Fixed

- Daily backups now use a SQLite-consistent snapshot that includes committed
  WAL rows. Recall checks snapshot integrity before rotating it into backups.
- The daemon checks its live database, newest backup, and a disposable
  real-vector canary every day.
- Never-selected candidates without repeat-session evidence leave automatic
  injection after 30 days while remaining searchable and confirmable. Explicit
  confirmation restores injection.
- Reliability targets exclude intentionally unscoped workspace-root and
  temporary sessions from repository-attribution failures.

## 1.4.6 - 2026-09-19

### Fixed

- Published CLI packages pin direct runtime dependencies to their tested
  versions. Global installs now use the same Transformers, ONNX, SQLite,
  and vector-extension versions tested in CI.
- Release packaging checks a real isolated global installation before upload,
  rejecting a package whose native or embedding dependencies drift.

## 1.4.5 - 2026-09-19

### Fixed

- Native Windows ARM64 now supports local vector retrieval through a pinned
  ARM64 SQLite extension. Windows x64, macOS, and Linux keep their existing
  vector loader. Existing databases are preserved.
- Windows ARM64 validates the DLL in a temporary SQLite connection before
  enabling vectors. Missing or unloadable extensions retain lexical retrieval
  and report the reason without retrying on every request.
- Windows CI checks native memory and history queries, lexical fallback, and
  real embedding generation, persistence, retrieval, and database reopening
  on both x64 and ARM64.
- The Windows installer verifies and installs the CLI package from the same
  GitHub release as the tray, so a delayed npm publication cannot install an
  older daemon. Releases now attach the package and its SHA-256 checksum.

## 1.4.4 - 2026-09-18

### Fixed

- The Windows tray restarts an unexpectedly terminated daemon with bounded
  backoff. Intentional Stop, Quit, and shutdown do not restart it.
- Daemon liveness no longer relies on `Signal(nil)`, which is unsupported on
  Windows. Restart waits for the old child, and an old waiter cannot clear a
  newer child. Failed starts close their log file.
- Explicit Node and daemon-script overrides work together. Windows release
  builds now run the supervisor and helper tests before publishing.
- Native ARM64 Windows installations use lexical retrieval when sqlite-vec has
  no compatible extension. Health reports explain the fallback instead of
  allowing every embedding or maintenance attempt to fail.

## 1.4.3 - 2026-09-18

### Fixed

- Dashboard files that disappear or fail to read return an unavailable response
  instead of terminating the daemon with an unhandled stream error.
- Dashboard start and stop operations run in order. Concurrent requests no
  longer race to bind the port or leave an untracked listener running.
- Closing the dashboard releases active HTTP and WebSocket connections.
  Disconnected browsers release their file streams, and HEAD requests do not
  open a file stream.

## 1.4.2 - 2026-09-18

### Fixed

- Codex hooks observe all tool names and reload context after compaction.
  Doctor checks each account profile's actual hook trust and distinguishes
  configured hooks from recent invocations. It reports unknown outcome coverage
  separately from the followed rate.
- Relevant low-risk user correction candidates can appear as unconfirmed
  preferences before repetition. Generated messages cannot capture, reinforce,
  or supply user rules. `maintenance quarantine-generated` previews and
  quarantines existing contaminated memories with audit snapshots.
- Memory lookup recovers unambiguous short repository names. macOS repository
  discovery tries Homebrew Git if the system Git fails.
- MCP guidance requires a query when relevant hook context is absent.
  Standalone runtime rollouts can pin setup with `RECALL_RUNTIME_DIR`.

## 1.4.1 - 2026-08-31

### Fixed

- **`query` no longer hides rules that exist.** `min_confidence` advertised a
  0.6 default but actually fell back to the repo's adaptive gate, which rises
  to 0.82 as a repo matures. A rule sitting at 0.67 under a 0.68 gate vanished
  while `list` showed it plainly, and the empty reply — "No memories above
  confidence threshold" — read as "this repo has no such rule". Queries now
  name the gate they applied and list anything that failed only on confidence,
  and an explicit `min_confidence` of `0` is honoured instead of dropped as
  falsy.

- **Routine cleanup no longer blocks a rule forever.** Every rejection was
  treated as a deliberate "never capture this again" verdict, but rejections
  recorded no actor, so the check read missing provenance as a human decision.
  On a mature database that turned roughly half of all rejected corrections
  into blocks nobody chose. Rejections now record who made them, and only a
  rejection issued by hand creates an exemplar.

- **An explicit capture is never silently dropped.** A partial extraction — a
  fragment stripped of its subject — satisfied the "did we find anything"
  check, suppressed the explicit-capture fallback, and was then discarded by
  the quality filter, so `capture_correction` stored nothing and blamed the
  user's phrasing. Filtering now runs before that check. Ambient prompt
  scanning is unchanged.

### Added

- **`reactivate` restores a rejected memory.** The underlying function existed
  with no caller on any surface, so a rule rejected in error could not be
  recovered and, being an exemplar, refused to be taught again. Restored
  memories return as candidates, so recovery still earns injection through
  `confirm`.

## 1.4.0 - 2026-08-25

### Added

- **Agents learn standing preferences semantically in any language.** Managed
  agent instructions now ask the active model to recognize durable corrections,
  defaults, and repo/team conventions by meaning rather than magic words. An
  explicit capture bypasses keyword screening; when an LLM judge is configured,
  it returns a structured durable/ephemeral/ambiguous decision with evidence in
  the user's original language. Without a judge, the statement remains a
  low-confidence candidate until repeated or confirmed.

### Fixed

- **One-task instructions no longer become permanent rules.** Phrases such as
  "do not commit this time" stay in the live conversation, while standing
  policies remain learnable. Session-only memories cannot leak into later
  sessions, and attached operational reports are quarantined before embedded
  agent instructions can be extracted.
- **Unrelated positive feedback cannot activate a new memory.** A brand-new
  candidate now requires its own repeated evidence or explicit confirmation;
  followed outcomes on sibling rules no longer promote it immediately.

## 1.3.1 - 2026-08-24

### Fixed

- **Large local stores no longer stall context compilation or the daemon.**
  Hybrid compile now avoids quadratic candidate filtering and per-memory health
  queries, retrieval fetches only matching rows, and automatic contradiction
  scans skip safely above a configurable candidate limit. At 10,060 memories,
  `/compile` p50 fell from 2.01 s to 241 ms.
- **The dashboard no longer loads the 3D graph stack on every page.** The graph
  route is lazy-loaded, reducing the initial JavaScript payload from 508 kB to
  94 kB gzip.
- **The load harness now sends a valid graph-query payload.** Graph benchmark
  results no longer report every request as an error.

## 1.3.0 - 2026-08-22

### Added

- **Agents disclose when memory shaped a reply.** Recall injected context and
  stored corrections silently, so a recalled preference was indistinguishable
  from a guess and a save left no trace in the conversation. The managed rules
  block now asks every agent to say so in one short clause when a reply is
  shaped by an injected memory or when it stores one, without listing
  everything retrieved.

## 1.2.0 - 2026-08-21

### Added

- **`recall doctor` reports stray app registrations, and `--fix` clears them.**
  macOS registers every Recall.app bundle it sees, so local Xcode builds and
  bundles left in the Trash by an upgrade are offered in Spotlight and Open
  With alongside the real install; one machine had drifted to 31. The causes
  are fixed, but a database that already carries strays never healed on its
  own. Unregistering only edits the LaunchServices database and never touches
  the files.

### Fixed

- **Hook telemetry no longer grows without bound.** `hook_calls` records one
  row per agent hook invocation and had no retention at all. On one install
  the table plus its dedupe index reached 664 MB while the memories the
  product exists to store took 29 MB; telemetry was 86% of a 2.1 GB database.
  It now ages out after 30 days (`RECALL_HOOK_CALL_RETENTION_DAYS`).
- **Deleting data now returns disk.** SQLite frees pages inside the file but
  never shrinks it, and the vacuum was opt-in, so every retention sweep left
  the database at its high-water mark. Vacuum is now on by default, still
  gated to run only from background maintenance and only when at least 10% of
  the file is reclaimable (`RECALL_SQLITE_VACUUM_ENABLED=false` opts out).

- **Local builds no longer register as a second Recall app.** Xcode writes a
  full `Recall.app` into `build/DerivedData`, which Spotlight indexed and
  LaunchServices registered alongside the real install, so macOS offered the
  repo build in Spotlight and Open With. The build tree is now marked
  `.metadata_never_index`.
- **Upgrades no longer leave a Recall behind in the Trash.** `install-app.sh`
  trashed the previous bundle, and a trashed `.app` stays registered until the
  Trash is emptied, so every upgrade added another "Recall" to Spotlight. The
  old bundle is now unregistered before it is trashed, and the installed
  bundle is re-asserted afterwards. One machine had accumulated ten registered
  Recall bundles this way.
- **One-off database snapshots are retained and reported.** Backup retention
  and `recall db backups` both matched only the daily `recall-YYYY-MM-DD.db`
  pattern, so manually named snapshots were invisible to the CLI and never
  rotated — one install held 3.8 GB of them from a single month. They are now
  listed with a total, and age out after 30 days
  (`one_off_max_age_days: 0` disables the sweep).

## 1.1.0 - 2026-08-20

### Added

- **Teaching an archived memory again brings it back.** Reinforcing a memory
  that the stale-archiver retired restores it to automatic injection: if you
  state the rule again, you have just shown it is relevant again.
- **Archived memories still answer a direct query.** A memory retired from
  ambient injection stays eligible when a prompt actually asks about it, so
  going unused costs a rule its context budget but never its usefulness. It
  must still clear the same retrieval relevance gate as any other memory.

### Fixed

- **Repeating yourself promotes a memory again.** When a provider is
  configured, LLM extraction is the primary capture path, and it dropped
  duplicate rules with no record of the repeat — no evidence entry, no
  repetition bump. Repeat-based promotion was therefore unreachable on that
  path: in one live store 541 of 542 candidates sat at `repetition_count = 0`
  against 54 active memories. The path now appends evidence, counts distinct
  sessions, and promotes at the repo's repeat threshold, exactly like the
  regex fallback. High-risk rules still require an explicit confirm.
- **Unused memories are archived, not deleted.** The auto-pruner rejected any
  memory with no activity for 90 days, so correct durable rules — a security
  rule for a repo you had not touched that quarter, "never fabricate numbers"
  — were thrown away for disuse, then deleted 30 days later. Rejected
  memories also double as "never capture this again" exemplars, so a pruned
  rule could not be taught again either. Stale memories now stop
  auto-injecting but stay active and retrievable, and only rejections a human
  made block re-capture.

## 1.0.11 - 2026-08-19

### Fixed

- **Codex setup wires every `CODEX_HOME` profile.** `recall setup` hardcoded
  `~/.codex`, so multi-profile setups (`~/.codex-primary`, `~/.codex-secondary`
  — the layout Paseo and per-account configs use) silently ran without Recall,
  and any profile seeded by an early copy kept drifting as its stale hooks.json
  was never refreshed. Setup now discovers `.codex-*` sibling homes, honours
  `CODEX_HOME`, and accepts a `RECALL_CODEX_HOMES` override.
- **Shared Codex configs stay shared.** Hook and config writes are atomic
  (`renameSync`), which replaces a symlink with a regular file. Profiles that
  symlink `config.toml`/`hooks.json` back to a common home were therefore
  forked into independent copies on every setup run. Writes now resolve the
  symlink first, and profiles sharing one config are written once.
- **Global (no-repo) memories deduplicate.** Capture previously skipped
  duplicate detection whenever a rule had no repo, so every paraphrase of a
  global rule ("never use em dashes") became a fresh memory the user had to
  reject again — 29 copies accumulated in one live store.
- **LLM-worker system prompts are quarantined.** Prompts shaped like
  "You are the <role> worker … Return JSON only. No markdown." reached the
  capture pipeline when other agent pipelines ran their workers through a
  hooked CLI session, and their instructions were stored as 0.99-confidence
  active memories. The whole family is now treated as non-user context.
- **Workspace-root sessions no longer churn the maintenance queue.** The cwd
  basename "Projects" was recorded as a repo, and every producer cycle
  re-enqueued tasks the janitor immediately abandoned as invalid — 19k
  abandoned tasks in one month. The alias is normalized to repo-less at the
  hook boundary and producers skip invalid-scope sources.

## 1.0.10 - 2026-08-14

### Fixed

- **Linux daemon installs activate upgraded code.** Systemd installation now
  enables and restarts the user service after daemon reload; upgrading a
  globally installed package can no longer leave the old daemon process
  serving an earlier version.

## 1.0.9 - 2026-08-14

### Fixed

- **Derived-index rebuilds stay responsive too.** Maintenance now rebuilds
  memory/history vector and lexical indexes in bounded transactions with
  event-loop yields, preventing multi-second health stalls after embedding
  catch-up completes.

## 1.0.8 - 2026-08-14

### Fixed

- **Background embedding yields after every row.** Real-daemon load testing
  showed eight-row ONNX batches could still block health requests for more
  than three seconds; catch-up now gives HTTP and hooks an event-loop turn
  after each embedding.

## 1.0.7 - 2026-08-14

### Fixed

- **Embedding catch-up no longer starves daemon health and hook requests.**
  Memory and history backfills now use bounded native-inference batches and
  yield to the event loop between batches, keeping HTTP responsive while large
  embedding backlogs drain.

## 1.0.6 - 2026-08-14

### Fixed

- **Local macOS builds always package the Node 22 native ABI.** The app staging
  step now rebuilds `better-sqlite3` with the embedded runtime and smoke-tests
  the binding before Xcode packaging, even when the developer shell uses a
  newer Node version.

## 1.0.5 - 2026-08-14

### Fixed

- **Pending maintenance resumes immediately after daemon restart.** Recall now
  wakes the LLM dispatcher shortly after startup, so tasks carried across a
  restart no longer wait for the 24-hour fallback tick or an unrelated new
  capture.

## 1.0.4 - 2026-08-14

### Fixed

- **Orchestration workorders no longer become user memories.** Recall now
  quarantines Mission Runtime implementation-worker prompts, automated GitHub
  review and issue workorders, and continuation scaffolding before capture;
  cleanup removes existing candidates from those prompt families.

## 1.0.3 - 2026-08-14

### Fixed

- **Codex internal prompts no longer become user memories.** Recall now
  quarantines Codex task-title generation, ambient-suggestion generation, and
  ambient-safety judge prompts before capture. Deterministic cleanup also
  rejects existing candidates from those prompt families and abandons their
  queued extraction jobs.

## 1.0.2 - 2026-08-14

### Fixed

- **Maintenance can prune referenced memories.** Rejected and transient memory
  retention now removes dependent feedback, approval, contradiction, signal,
  and entity rows before deleting the parent, then clears retrieval indexes.
  Existing databases no longer fail every maintenance cycle with a foreign-key
  error when old memories have feedback history.

## 1.0.1 - 2026-08-14

### Fixed

- **Setup preserves shared Claude instructions.** `recall setup` now updates a
  symlinked `~/.claude/CLAUDE.md` through its resolved file instead of failing
  with `ELOOP` or replacing the link.
- **Doctor recognizes Claude's user-scoped MCP configuration.** Registrations
  written by `claude mcp add --scope user` in `~/.claude.json` now report as
  healthy instead of remaining falsely `MISSING`.
- **Shared agent rules no longer overwrite Claude memory guidance.** OpenCode,
  Cursor, Copilot, and Windsurf now use agent-specific managed markers and
  safely migrate their legacy blocks.

## 1.0.0 - 2026-08-11

### Fixed

- **Artifact-heavy review requests retrieve the right memories.** Short PR and
  Jira requests, plus requests followed by recognizable attached metadata, now
  discard URLs and artifact IDs before retrieval while keeping the user's core
  intent.
- **Lowercase task-like identifiers stay searchable.** Only uppercase Jira-style
  keys trigger artifact normalization, preventing ordinary lowercase IDs from
  losing meaningful query text.

## 0.9.12 - 2026-08-10

### Fixed

- **Homebrew accepts the CLI artifact stanza.** The cask now uses Homebrew's
  supported `target:` option, restoring cask upgrades and the `recall` symlink.

## 0.9.11 - 2026-08-10

### Fixed

- **Homebrew installs the bundled `recall` command.** Release cask generation
  now renders the canonical template instead of a duplicated definition that
  omitted the CLI artifact. A regression test verifies the published cask's
  binary stanza.

## 0.9.10 - 2026-08-10

### Fixed

- **Attachment-heavy prompts retrieve rules from the user's intent.** Prompt-time
  injection now scores the short leading request instead of letting an appended
  PR body, issue description, or transcript dilute the embedding. A regression
  test covers the original long PR-review prompt shape through the Codex hook.
- **Recall.app exposes its bundled CLI.** The app's Install + Start action links
  `~/.local/bin/recall`, and the Homebrew cask installs the same launcher. Both
  paths always use Recall's bundled Node 22 runtime.
- **Patched URL and IP parsing dependencies.** Updated the MCP transport stack
  and transitive safety pins to versions that address the current production
  dependency advisories.

## 0.9.9 - 2026-08-09

### Fixed

- **Dashboard clicks recover an offline daemon.** Recall.app now reloads an
  installed but unloaded launchd service, or installs its bundled daemon when
  the service is missing, waits for health, and only then starts the WebUI and
  opens the browser.

## 0.9.8 - 2026-07-28

### Added

- **Complete local privacy erasure.** `recall data purge` previews or
  permanently deletes the database, WAL files, backups, logs, caches, models,
  sync state, Recall-managed Keychain credentials, generated repo context,
  daemon service, hooks, rules, and MCP registrations. It is idempotent,
  supports stable JSON output, protects unsafe directory targets, and requires
  explicit confirmation.

## 0.9.7 - 2026-07-25

### Fixed

- **Daemon reinstalls preserve LLM provider credentials.** launchd and systemd
  carry configured OpenAI, Anthropic, and Azure variables into the service,
  retain existing provider values when the install shell does not define them,
  and restrict credential-bearing service configuration files to the current
  user.

## 0.9.6 - 2026-07-25

### Fixed

- **Background maintenance now wakes its dispatcher.** New summary and
  consolidation tasks trigger the same debounced path as prompt capture, and
  full successful batches continue until drained. Transient provider failures
  pause continuation to avoid retry storms.

## 0.9.5 - 2026-07-25

### Fixed

- **Duplicate consolidation receives its candidate set.** The dispatcher now
  sends the task's real `candidates` payload instead of an empty legacy field,
  accepts nullable optional model fields, and applies the selected live winner.
- **Historical generated prompts are quarantined before dispatch.** Old agent
  contracts and evaluation scaffolding already queued before capture hardening
  are abandoned without an LLM call.
- **Permanent model failures no longer retry forever.** Malformed JSON consumes
  a bounded task attempt, while provider content-filter refusals are abandoned
  with an explicit reason and leave the candidate memory unchanged.

## 0.9.4 - 2026-07-25

### Fixed

- **Azure GPT-5 maintenance returns valid structured results.** JSON mode, low
  reasoning effort, a larger extraction budget, and reasoning-model parameter
  compatibility prevent hidden reasoning tokens from consuming the full
  response before consolidation output is produced.
- **Keychain write failures no longer expose credential material.** Errors now
  report only the provider and storage destination instead of including the
  secret-bearing command arguments.

## 0.9.3 - 2026-07-25

### Fixed

- **Natural package-manager queries retrieve dependency-management rules.**
  Hybrid lexical matching now treats package/dependency and
  manager/management wording as equivalent, so a normal query such as
  `python package manager` retrieves the global `uv` rule without depending on
  vector similarity.

## 0.9.2 - 2026-07-25

### Fixed

- **Generated agent contracts no longer become user memories.** Probeport,
  evaluation, hook, and extraction scaffolding is quarantined at capture time;
  deterministic cleanup also rejects historical rows whose original evidence
  proves they came from those contexts.
- **Questions and pasted task specifications no longer become durable rules.**
  Capture distinguishes direct imperatives such as `Do not ...` from questions,
  while cleanup removes historical Jira, PR, goal, transcript, and malformed
  fragment artifacts using their original evidence.
- **Generic modal fragments no longer create false retrieval misses.** Bare
  phrases such as `must not` cannot match a detailed rule merely through modal
  and negation tokens; distinctive one-token tool queries remain supported.
- **Hybrid retrieval handles real configuration language precisely.** Existing
  FTS hits can be upgraded by stronger normalized lexical evidence, camelCase
  identifiers match natural-language queries, and confidence values at a
  decimal threshold remain inclusively eligible despite storage precision.
- **Invalid scope combinations are normalized at creation.** Global memories
  cannot retain repo/path fields, and repo/path scopes without their required
  identifiers safely fall back to a valid broader scope.
- **Web UI dependencies include current security fixes.** React Router moves to
  its supported v8 package, and React/PostCSS resolve the latest disclosed
  request-forgery and source-map traversal advisories.
- **Value retrieval evals filter stale telemetry in SQL.** Rejected, transient,
  disabled, and otherwise ineligible memories no longer consume the requested
  case limit or produce misleading quality scores.

## 0.9.1 - 2026-07-25

### Fixed

- **Short tool-name queries retrieve their rules.** Exact queries such as `uv`,
  `pnpm`, and `shotport` now count as strong normalized lexical matches, while
  hybrid compile keeps a wider candidate window before applying its precise
  two-memory query-pack cap.
- **Prose such as `app/session invocation` is no longer mis-scoped as a file
  path.** The ambiguous `app/` root needs explicit path wording or code quoting,
  preventing cross-project tool preferences from becoming unreachable path
  candidates.
- **Value retrieval evals measure retrieval instead of prompt length.** Miss
  cases replay the concise repeated correction, and historical rows that are
  no longer eligible for injection are skipped.
- **Automatic followed telemetry requires observable evidence.** A random tool
  call in the same repo no longer marks every injected repo/global rule as
  followed or inflates its confidence; unverifiable outcomes stay unresolved.
- **Contradiction detection is precision-first.** Different `use X` rules need
  a substantive shared context, similarity alone is not called a contradiction,
  and stale historical false-positive rows auto-resolve on the next detection.
- **Cleanup recognizes operational verbs.** Valid evidence/verification rules
  using `capture`, `record`, `invoke`, `dispatch`, `rerun`, or `cancel` are no
  longer queued as verb-less fragments.

## 0.9.0 - 2026-07-24

### Added

- **Four new agent integrations: GitHub Copilot, opencode, Cursor, and Windsurf.** `recall setup` now detects them alongside Claude Code and Codex. None of them expose a lifecycle-hook API, so Recall wires the two levers they do offer: it merges the Recall MCP server into the runtime's own JSON config (`~/.copilot/mcp-config.json`, `~/.config/opencode/opencode.json`, `~/.cursor/mcp.json`, `~/.codeium/windsurf/mcp_config.json`), and installs a managed rules block instructing the agent to call `capture_correction` and `query` itself — into `.github/copilot-instructions.md`, `~/.config/opencode/AGENTS.md`, `.cursor/rules/recall.mdc`, and Windsurf's global rules respectively. Existing servers and unrelated config keys are preserved, the previous file is backed up before any rewrite, and a config Recall cannot parse is reported as a failed step rather than silently rewritten. Capture on these runtimes is model-driven, not automatic — `recall doctor` lists them once detected and reports `rules:` in place of `hooks:`.

## 0.8.20 - 2026-07-24

### Fixed

- **The local daemon no longer exposes command execution to the network or arbitrary websites.** It binds only to IPv4 loopback, rejects non-loopback peers and non-loopback browser origins, replaces wildcard CORS with origin-scoped access, and removes the unused arbitrary-command `/test` route.
- **Secret-bearing outbound requests now fail closed.** Cloud sync requires a canonical public HTTPS hostname, Azure OpenAI accepts only its official endpoint suffix, redirects are rejected, requests have bounded timeouts, and team IDs are URL-encoded.
- **Credential listings no longer reveal API-key fragments.** Provider status now reports only that a credential is configured, and the native-prebuild workflow pins every action to an immutable commit.
- **Known npm advisories are patched across both lockfiles.** Vitest, Vite, React Router, native image/runtime packages, protocol transports, parsers, and build-tool transitives are constrained to fixed releases.
- **Parsed objects can no longer mutate object prototypes.** Redaction, dedupe, hook cleanup, and service-config parsing use own-property writes; Windows opens the dashboard without a command shell.
- **Generated instruction and repo-context files now use no-follow reads and atomic, owner-only writes.** This closes symlink and check/write races while preserving user content.
- **Daemon JSON parsing is bounded and fail-closed.** Requests are capped at 1 MiB, malformed JSON returns 400, oversized bodies return 413, and internal failures no longer expose raw exception messages.
- **Provider calls reject redirects and time out after two minutes.** Embedding failures use structured logs, CLI paths cannot forge log lines, and the optional HyDE cache uses atomic owner-only writes.
- **Repository scanning refuses symlinked content files.** A malicious checkout can no longer make Recall ingest package, README, Makefile, or agent-instruction data from outside the selected repository.
- **Database snapshots validate restore dates and refuse symlinked sources.** Backup and restore copies are atomic, mode 0600, and cannot traverse via a crafted date.
- **Windows tray installs now start the Recall daemon.** The tray resolves the per-user global npm package installed by `install.ps1`, and database backups use the platform-native parent directory instead of treating Windows paths as relative.
- **Automatic releases now publish Windows binaries.** The release automation explicitly dispatches the Windows tray workflow after creating a tag, builds the tagged source, and creates the GitHub Release before attaching both `arm64` and `amd64` assets.
- **Release and CI workflows no longer trust mutable action tags or persisted checkout credentials.** Every action is pinned to an immutable commit, manual releases accept only existing `vX.Y.Z` tags, native prebuilds use read-only repository permissions, and pull requests reject dependency changes with moderate-or-higher advisories.

## 0.8.19 - 2026-07-23

### Added

- **Recall Cloud is visible in the native app.** The macOS sidebar and menu bar now expose cloud status, sign-in/management, hosted memories, and the automatic two-way sync model.

### Changed

- **Recall.app has a clearer modern status surface.** The overview now prioritizes daemon, cloud-sync, and dashboard health with a compact green-teal hero and single-scroll detail views.

### Fixed

- **Settings reliably opens from the menu bar.** The menu action now opens Recall's dashboard and selects Preferences instead of depending on an unavailable SwiftUI Settings selector.
- **Exact global memories remain retrievable with embeddings enabled.** Strong normalized lexical matches can pass the vector relevance floor, fixing global synced rules that FTS found but repo-filtered vector search could not.

## 0.8.18 - 2026-07-23

### Changed

- **All marketing imagery is now generated from a fictional dataset.** The published dashboard walkthrough and screenshots were captured against a real machine and showed live repository names, prompts, and file paths. Every asset is regenerated from a curated, entirely invented dataset (an imaginary "Northwind" company and its repos) via the new `scripts/seed-demo-dataset.mjs`, and the hero, OG card, and README samples use the same fictional rules. Assets that carried real data (`demo.gif`, `demo.mp4`, and the stale graph/session captures) are removed.

## 0.8.17 - 2026-07-23

### Fixed

- **Paginated lists no longer duplicate rows.** The load-more sentinel auto-fires via `IntersectionObserver` and could call `loadMore()` twice in the same tick; the in-flight guard read `isLoadingMore` state, which had not propagated yet, so both calls fetched the same offset and appended it twice — every row in Memories, Timeline, and Sessions rendered double. The guard is now a ref, and appended pages are de-duplicated by id.

### Changed

- **Landing page refresh.** Rewrote the hero and section copy to be shorter and plainer, dropped the stale version eyebrows, and replaced the dashboard screenshots with current dark-theme captures of the knowledge graph, timeline, and sessions views.

## 0.8.16 - 2026-07-23

### Changed

- **The knowledge graph is now a verified-only projection, and cleans itself.** Only *active* (verified) memories contribute entities — candidate/transient memories are skipped at capture time, and a memory is ingested the moment it is promoted to active. On daemon startup the graph auto-rebuilds once whenever the extractor rules have advanced (tracked by a `GRAPH_EXTRACTOR_VERSION` marker in the data dir), so existing installs shed junk entities (`pnpm build`, `node dist`, `pnpm as`, …) automatically on upgrade — no manual `graph backfill --rebuild` needed. That flag remains available for on-demand rebuilds.

## 0.8.15 - 2026-07-23

### Fixed

- **Knowledge-graph entities are no longer junk.** The heuristic extractor was minting entities from English filler after a tool name (`Use pnpm as …` → `pnpm as`, `npm install` → `npm in`), from generic package-script/runtime invocations (`pnpm build`, `pnpm test`, `node dist`), and from shell/language builtins in backticks (`echo`, `dict`). Package managers and runtimes (`npm`/`pnpm`/`yarn`/`bun`/`node`/`deno`) now record only the tool, not a `command` node; filler subcommands are dropped; and the library stop-list covers common builtins. `recall graph backfill --rebuild` clears and regenerates the graph under the new rules so existing junk entities are removed.
- **Graph labels now sit on top of their node bubble.** 3D node labels render in front of the node sphere (depth test/write off, raised render order) instead of being partly occluded by the bubble.
- **Graph nodes keep their colour at any zoom.** Removed the distance fog so nodes and labels no longer fade to grey/black when the camera pulls back — the full graph stays readable when zoomed out.

## 0.8.13 - 2026-07-23

### Fixed

- **Dashboard text is larger and more legible.** Bumped the WebUI type scale across the sidebar, page headers, memory rows, badges, toolbars, timeline, sessions, and graph panels so the dense metadata is comfortably readable instead of squinting-small.
- **Knowledge graph labels are readable on the dark canvas.** 3D node labels now render as bright, larger text on a near-opaque chip (kind identity moves to the coloured border and node sphere) instead of dim kind-tinted text that vanished into the background. Softened the depth fog and lifted the canvas gradient so labels no longer fade to black a short distance from the camera.
- **Daemon version no longer shows stale after an update.** When the app launches and finds the launchd daemon still running a previously-installed version (e.g. after `brew upgrade`), it now bounces the daemon once so the reported version and served UI match the installed bundle. Previously the healthy old daemon was left running and the dashboard kept showing the old version until a manual restart.

## 0.8.12 - 2026-07-23

### Fixed

- **Generic Makefile-target memory cleanup.** Scanner intake and deterministic cleanup now reject `Makefile targets: ...` facts that only enumerate standard build-lifecycle targets (`build`, `test`, `clean`, `install`, `run`, `lint`, `deploy`, …), which were previously promoted to active memory and injected into repos. Lines naming a custom target (e.g. `make migrate`, `make seed-db`) are preserved as candidates. Extends the 0.8.11 generic-tooling hygiene to close the Makefile gap.

## 0.8.11 - 2026-07-21

### Fixed

- **Generic package-script memory cleanup.** Scanner intake and deterministic cleanup now reject generic config-derived scripts/tooling facts such as `build: ...`, `typecheck: ...`, `lint: ...`, `check: ...`, and `Linting/formatting: ...`, keeping them out of durable memory while preserving real package-manager choices.

## 0.8.10 - 2026-07-21

### Added

- **Automatic completion-use value inference.** Session-end hooks can now record `used` value events from the last assistant message when the agent provides it, so Recall can learn which injected memories actually influenced completions without manual reporting.

### Fixed

- **Current top-saver quality reporting.** `recall maintenance quality` no longer lists rejected memories as top savers, so historical cleanup artifacts do not pollute the current value signal.

## 0.8.9 - 2026-07-21

### Added

- **Historical value ledger backfill.** `recall maintenance value-backfill --apply` now derives idempotent `injected` and outcome value events from existing `memory_injections`, so upgraded installs immediately get token value and top-saver reporting from their existing followed/ignored/overridden/contradicted injection history.

## 0.8.8 - 2026-07-21

### Fixed

- **Hybrid retrieval now recovers when FTS is too strict.** Query-time compilation falls back to Recall's normalized lexical matcher when neither FTS nor vector search returns a clearly matching memory, so paraphrases like "Ran pytest before handing off" can still retrieve a stored "always run pytest before handoff" rule. The value-retrieval eval now pins this regression.

## 0.8.7 - 2026-07-21

### Added

- **Assistant completions now become usefulness evidence.** `recall hook assistant`, daemon assistant hooks, and UMP feedback can record when an injected memory was actually used, adding conservative saved-token value without changing memory confidence.
- **Value telemetry can evaluate retrieval.** `recall eval value-retrieval` synthesizes retrieval eval cases from recent `retrieval_miss` and `used` events, then reports recall@k, MRR, override rate, and provider comparisons against Recall's hybrid retrieval.
- **Quality snapshots now track value-recall trends.** Weekly daemon snapshots and `recall eval value-retrieval --snapshot` persist generated value-eval cases, hybrid pass count, recall@k, MRR, override rate, and skipped events so `recall maintenance quality --history` shows whether Recall is finding valuable memories more reliably over time.
- **Memory-use matching is more forgiving.** Completion-use and retrieval-miss detection now share normalized lexical/paraphrase matching plus optional embedding-backed semantic matching, so small wording changes are less likely to hide repeated instructions.

## 0.8.6 - 2026-07-21

### Fixed

- **Older running daemons no longer downgrade newer DB metadata.** `initDb()` now migrates only when `PRAGMA user_version` is below the binary's target version, so an older still-running daemon cannot reopen a newer schema and set the version pragma backwards while the table layout remains new.

## 0.8.5 - 2026-07-21

### Added

- **Recall now tracks memory value.** New `memory_value_events` telemetry records injected memories, followed/overridden/ignored/contradicted outcomes, retrieval misses, conservative injected-token cost, conservative saved-token estimates, and top saver memories in `recall maintenance quality`.
- **Repeated corrections can expose retrieval misses.** When a prompt repeats a correction that matches an existing active or candidate memory that was not injected, Recall now records a `retrieval_miss`; matching candidates are promoted so the same instruction is more likely to appear next time.
- **UMP feedback feeds Recall's native learning loop.** `ump.feedback` now writes through the same feedback/value path as native MCP and hook outcomes, so UMP clients can improve rankings and value reporting.

### Fixed

- **`recall compile --session` now persists session-scoped injection evidence.** The CLI was recording a compile activity event with the requested session but not passing that session into the compiler, so `memory_injections` and value rows were skipped.

## 0.8.4 - 2026-07-21

### Fixed

- **Corpus cleanup is stricter without becoming broad.** Deterministic cleanup now rejects explicit Recall e2e smoke-test artifacts while leaving legitimate end-to-end verification rules alone, and reports those rejects separately.
- **Maintenance backlog stops surfacing dead work.** The non-LLM maintenance loop now abandons open tasks tied to invalid repo scopes (`Projects`, temp paths, test fixture repos) or memory targets that have already been rejected or disappeared.
- **Hook integration tests no longer write into the live Recall daemon.** In-process hook calls with an injected test DB now execute directly unless daemon transport is explicitly requested, preventing test fixture repo scans from leaking into the production memory store.

## 0.8.3 - 2026-07-07

### Changed

- **Knowledge graph 3D view reads with more depth.** The web UI's 3D graph now sits on a radial-gradient background with exponential scene fog, so distant nodes and links fade into the dark edge instead of staying crisp at every distance. An ambient auto-rotate idles the camera around the graph and pauses the moment you grab it, resuming a couple of seconds after you let go.

## 0.8.2 - 2026-06-10

### Fixed

- **Session-start no longer crashes under concurrent agents.** When two agents (e.g. Claude Code and Codex) opened sessions in the same repo at once, both bootstrap scans passed `createMemory`'s pre-check `SELECT` and then raced on the `INSERT`, so one threw `UNIQUE constraint failed: memories.dedupe_key` and the entire session-start hook aborted — no memory injection for that session. `createMemory` now inserts with `ON CONFLICT(dedupe_key) DO NOTHING` and returns the winning row's id, making capture idempotent and race-safe.

## 0.8.1 - 2026-06-10

### Fixed

- **Hooks no longer die with `database is locked` under daemon write contention.** `initDb()` ran `migrate()` plus a `user_version` write pragma on every hook invocation; both take a write lock, so hooks racing daemon maintenance (vec/FTS rebuilds) failed and silently dropped capture/recall events. Init is now read-only when the schema is already current, and a regression test pins `RECALL_DB_USER_VERSION` to the drizzle migration journal length.
- **Codex ≥ 0.137 flag rename no longer breaks doctor/setup.** Codex renamed `[features].codex_hooks` to `hooks` and rewrites config.toml with the canonical name, which dropped Recall's managed comment and made `recall doctor` report hooks as missing. Doctor and the installer now accept either spelling.
- **Codex sessions finally resolve injection outcomes.** Codex has no `SessionEnd` hook event, so `hook session-end` never fired (3 session_ended vs 1,198 session_started calls observed) and injected memories never earned `followed` signals. The installer now registers session-end on `Stop`; firing per turn is safe because the resolver only marks observably-followed injections and leaves the rest pending.
- **Global-scope memories can earn outcome signals.** `pathMatchesMemory`/`toolCallTouchesMemory` predated `scope='global'` and never matched global rules, so they could not resolve as followed/relevant after injection — a demotion bias. Now aligned with the compiler's `pathMatches`.
- **UMP capture no longer dedupes rules forever.** The UMP backend hardcoded `sessionId: "ump"`, so `stablePromptId` treated identical rule text as a duplicate across all future UMP sessions and silently skipped re-extraction; it also passed no agent context. Capture now uses a per-process session id and `agent: "ump"`.

## 0.8.0 - 2026-06-05

### Added

- **`recall ump` — serve the Universal Memory Protocol over Recall's engine.** Recall is now a conforming UMP provider: any MCP host (Claude Code, Codex, other agents) can `ump.recall` / `ump.remember` / `ump.get` / `ump.revise` / `ump.forget` / `ump.feedback` against Recall's SQLite + sqlite-vec store, over MCP (stdio) and an optional HTTP binding (`--http <port>`). Writes store directly as active memories (faithful, round-trip by id) and preserve all five UMP kinds; the server warms a local embedding model on startup so retrieval is real semantic search (RRF fusion of the sqlite-vec vector arm and a BM25 lexical arm), with a `--smart` flag to route writes through Recall's capture/judgement pipeline instead. Built on the published [`@universalmemoryprotocol/core`](https://www.npmjs.com/package/@universalmemoryprotocol/core).

## 0.7.3 - 2026-06-03

### Fixed

- **Capture no longer mines non-user or adversarial turns.** Running an agent-eval benchmark inside a repo poisoned that repo's memory: the benchmark's adversarial prompts (task specs aimed at the model under test, e.g. `required exact reply: ...`, `Required generated files: ...`, `use private/runtime state for this answer`) were captured as if they were durable user rules, then re-injected into unrelated sessions — a self-inflicted prompt-injection channel. The long-standing intent *"never extract memory from cron, subagent, compaction, flush, or system repair contexts"* existed only as an un-enforced memory. It is now enforced in code: a new `isNonUserCaptureContext` guard at the `processCorrection` chokepoint (and inside `detectCorrections`) quarantines turns carrying system-scaffolding markers (`<task-notification>`, `[correction_summary]`, hook-activity, `<system-reminder>`), non-user execution contexts (`subagent`, `compaction`, `system repair`), or prompt-injection artifacts before any capture path (regex, MCP `capture_correction`/`report_correction`, or LLM-primary) runs. The LLM capture-judge prompt gains a matching reject rule as defense-in-depth. Precision-tuned so legitimate rules ("always flush the cache", "the cron job runs nightly") are untouched.

## 0.7.2 - 2026-05-25

### Fixed

- `report_correction` / `capture_correction` MCP tools reported "No correction pattern detected" even when the LLM-primary capture path had successfully enqueued the prompt for background extraction. `processCorrection` discarded the enqueued task id and returned an empty array, so the MCP layer (and `recall correct` CLI, and daemon `/correct` endpoint) lied about the outcome whenever an LLM provider was configured. The function now returns `{ ids, pendingTaskId }`; callers surface a clear "Enqueued for LLM extraction" message and persist the task id on the activity event.

## 0.7.1 - 2026-05-23

### Added

- **Windows support.** New Go-based system-tray companion (`windows/tray`) supervises the recall daemon child, exposes Status / WebUI / Restart / Start at login / Quit menu items, and opens the dashboard in your default browser. PowerShell installer (`scripts/install.ps1`, mirrored at `https://recallmemory.dev/install.ps1`) installs the `@edihasaj/recall` CLI via npm, drops `recall-tray-<arch>.exe` into `%LOCALAPPDATA%\Programs\Recall`, registers per-user autostart, and launches the tray. CI workflow `windows-tray.yml` builds arm64 + amd64 binaries on every tag.
- macOS / Linux one-shot installer (`scripts/install.sh`, mirrored at `https://recallmemory.dev/install.sh`) — `curl -fsSL https://recallmemory.dev/install.sh | bash` installs the CLI globally and runs `recall setup --yes`.

### Fixed

- Daemon ESM import crashes on Windows when spawned from a non-elevated session. tsup now bundles `drizzle-orm` (`noExternal: [/^drizzle-orm(\/|$)/]`) so there's no runtime bare-specifier resolution to trip on pnpm symlinks.
- Windows tray "Open Dashboard" pointed at `:7890/ui` (which doesn't exist); it now ensures the webui sub-server is started and opens its real URL.
- Windows tray's `dashboard.Open` used `cmd /c start`, which allocated a console window the user had to close (closing it killed the tray). Replaced with `rundll32 url.dll,FileProtocolHandler` + `CREATE_NO_WINDOW`.

## 0.7.0 - 2026-05-20

### Added

- Web dashboard shell: the daemon now serves a full SPA at `/webui/start` with Memories, Graph, Timeline, Sessions, and Contradictions tabs. Recall.app's *Open Dashboard in Browser* hooks into this directly; `recall webui start` exposes the same surface for non-app installs.
- Knowledge graph (entities + relations) extracted from memories. New `/graph/stats`, `/graph/entities`, `/graph/relations`, `/graph/neighbors`, and `/graph/memory/:id` endpoints; CLI `recall graph stats|entities|backfill|query`. Heuristic extractor runs at capture time and is idempotent.
- Graph dashboard with two views: a 2D layered layout grouped by entity kind, and a 3D force-directed layout (`react-force-graph-3d` + `three.js`). Toggle in the toolbar. Click any node to drill into linked memories and neighbours.
- Paginated list endpoints. `/memories`, `/activity`, `/sessions`, and `/contradictions` now accept `offset` + `limit` and return `{ offset, limit, has_more }`. Memories and activity push LIMIT/OFFSET into SQL; sessions slice an aggregated window.
- Web dashboard pagination + URL-persisted filters across every list. 50 rows per page, auto-load on scroll via IntersectionObserver, "load more" button at the bottom. Memories supports `?focus=<id>` deep links so Timeline events can link straight to the underlying rule.
- Timeline page rebuild: filter dropdowns for repo/source/event_type, click-to-expand rows that reveal full request/result JSON and link out to memories, session_id chip filter, plus a one-line tool-summary preview for each event.
- Sessions page rebuild: repo filter, duration label, last-seen relative time, event-type colour chips, inline drilldown that lists the session's events oldest-first, and one-click hand-off into Timeline filtered by `session_id`.
- Modern macOS app shell. Sidebar navigation, persistent footer with daemon/WebUI status, dock-icon preference, login-item registration, and tabs for Overview / Daemon / Web Dashboard / Preferences.
- Benchmark harness (`benchmark/seed.ts`, `benchmark/load.ts`) and a Playwright + ffmpeg demo recorder (`scripts/record-demo.sh`, `scripts/record-demo.mjs`). New npm scripts: `bench:seed`, `bench:load`, `demo:record`.

### Fixed

- `LSUIElement=YES` launches Recall.app as a menu-bar agent, so SwiftUI's lazy Window scene never materialized at startup. Controllers and the window-open observer both lived inside that scene, leaving the status menu stuck on em-dashes and *Open Recall* / *Open Dashboard in Browser* as no-ops until the user manually opened the window. Moved `DaemonController`, `AppPreferences`, and `WebUIController` onto AppDelegate so they boot and are observable from launch, and added a cold-path that materializes the SwiftUI window via its registered Window-menu item.
- `/graph/entities?search=…` ran the contains-match filter after `SELECT … LIMIT`, so long-tail entities never surfaced unless they happened to sit in the top-N by mention_count. Pushed the LIKE into the SQL WHERE (both `normalized_name` and `LOWER(name)`) so the limit applies post-filter.

## 0.6.7 - 2026-05-14

### Fixed

- Dashboard content now scrolls vertically in the compact window, keeping the action buttons reachable while preserving the titlebar-safe top spacing.
- Tuned the shared titlebar inset for Dashboard and Settings content so it clears the toolbar without leaving a large blank band.

## 0.6.6 - 2026-05-14

### Fixed

- Dashboard and Settings content now share a larger titlebar top inset, keeping the app icon, status badge, and settings controls clear of the macOS window toolbar.

## 0.6.5 - 2026-05-14

### Fixed

- The dashboard close guard is now explicitly main-actor isolated, fixing the macOS app release build on Xcode 16.4 while keeping the 0.6.4 login-item and menu-bar lifecycle behavior.

## 0.6.4 - 2026-05-14

### Fixed

- Recall.app now registers the menu bar app itself as a login item by default, so reboot/login restores the status icon instead of only starting the background daemon. The dashboard and Settings panes expose the login-item status and a Start at Login toggle.
- Closing the dashboard window now hides it through an `NSWindowDelegate` guard instead of letting SwiftUI close the scene, keeping the menu bar status item alive until the user chooses Quit Recall.

## 0.6.3 - 2026-05-14

### Fixed

- Prompt-time history injection now requires a lexical match or clear vector relevance before adding history-only context. This prevents stale summaries, such as old demo or launch notes, from steering unrelated turns.
- Memory quality gates now dedupe duplicate LLM capture tasks, merge near-identical destructive candidates across varied LLM types, redact sensitive hook/activity telemetry before storage, and audit CLI/MCP/HTTP memory rejections.
- High-risk pending confirmations no longer surface at every SessionStart by default; set `RECALL_SURFACE_PENDING_CONFIRMATIONS=true` to restore that queue in startup context.

## 0.6.2 - 2026-05-11

### Fixed

- Daemon `/health` endpoint returned a hardcoded `version: "0.5.0"` regardless of the actual installed version. Now reads `version` from the bundled `package.json` at startup, so health probes report the real release.

## 0.6.1 - 2026-05-11

### Fixed

- Capture hook's `/dispatch/wake` ping used the wrong daemon port (`RECALL_DAEMON_PORT` default `47649`) instead of `RECALL_PORT` (default `7890`), so every wake silently failed and freshly captured prompts only got picked up on the timer-based dispatcher cycle. Fixed to use the canonical `RECALL_PORT` / `7890`.

## 0.6.0 - 2026-05-11

### Added

- LLM-primary capture path. When an LLM provider is configured, the user-prompt hook now hands the raw prompt to an `extract_rules_from_prompt` task instead of running the regex extractor. The LLM judges in any natural language (en/es/fr/de/it/pt/ru/zh/ja/sq/tr supported by the pre-screen) and returns one canonical English rule per durable directive, with confidence and scope. Empty list is a valid answer. The regex extractor stays as the fallback when no provider is configured or `RECALL_LLM_CAPTURE_DISABLED=true`.
- Multi-language pre-screen (`isPromptWorthLLM`) filters out pure code-request prompts before the LLM call, keeping costs negligible at observed volumes.
- `POST /dispatch/wake` daemon endpoint, debounced 3 s. The capture hook pings it on every enqueue so fresh captures get an LLM verdict within seconds instead of waiting for the next timer tick. The existing daily timer-based cadence remains as a backstop.
- Managed CLAUDE.md memory-override block, installed by `recall setup` and repaired by `recall doctor --fix`. The block tells Claude Code's harness to defer all memorize/forget intents to Recall instead of writing to `~/.claude/projects/*/memory/MEMORY.md`, which previously produced a dual-write between Claude's built-in auto-memory and Recall. New flags `--no-claude-md` on `recall setup` and `recall setup local`, opt-out env `RECALL_SETUP_SKIP_CLAUDE_MD=1`. `recall doctor` now reports `claude.md:ok|STALE|MISSING|ABSENT_NO_FILE`.

### Changed

- `qualityReasons` fragment filter tightened to catch garbage that previously slipped through: removed modals (`always`, `never`, `must`, `should`, `don't`) from `VERB_HINTS` so the `no_verb` check actually fires on bare-modal scraps; bumped `MIN_RULE_LENGTH` from 14 to 20; added `trailing_dash` and `embedded_question` reasons. The expanded `VERB_HINTS` now covers `update`, `create`, `delete`, `rename`, `validate`, `verify`, `check`, `follow`, `read`, `write`, `open`, `close`, `send`, `receive`, `configure`, `enable`, `disable`.
- Dispatcher task priority: `extract_rules_from_prompt` runs at priority 14, ahead of `verify_capture` (12), because under LLM-primary capture it IS the candidate creation path — without it, real rules never reach the queue.

### Capture env

- `RECALL_LLM_CAPTURE_DISABLED` (default `false`) — set to `true` to force the regex fallback path even when an LLM provider is configured. Useful for offline/airgapped runs or benchmarking.
- `RECALL_SETUP_SKIP_CLAUDE_MD` — set to `1` to skip the managed CLAUDE.md block install during `recall setup`.

## 0.5.8 - 2026-05-06

### Fixed

- The cask renderer (`scripts/render-homebrew-cask.mjs`) hardcoded the cask body and ignored the template file, so the quarantine-strip postflight added in 0.5.7 never reached the published cask. The renderer now emits the postflight directly so fresh `brew install --cask recall` no longer hits Gatekeeper relocating `/Applications/Recall.app`.

## 0.5.7 - 2026-05-06

### Fixed

- `scripts/build-app.sh` now passes `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` to `xcodebuild`, so the bundled `Info.plist` actually contains a `CFBundleShortVersionString` and the in-app version label introduced in 0.5.5 displays the right value (previously empty).
- Homebrew cask postflight strips the `com.apple.quarantine` xattr after install. The bundle is ad-hoc signed, and Gatekeeper was relocating `/Applications/Recall.app` to `~/Library/Application Support/com.apple.mobile.installation.removed` on first launch after `brew install --cask recall`. Manual installs of prior releases still need a one-time `xattr -dr com.apple.quarantine /Applications/Recall.app`.

## 0.5.6 - 2026-05-06

### Fixed

- Closing the Settings window with its red close button no longer terminates Recall.app and removes the menu bar icon. `applicationShouldTerminate` now cancels termination unless the user explicitly invoked "Quit Recall" from the menu bar dropdown, working around SwiftUI's Settings scene calling `NSApp.terminate` directly.

## 0.5.5 - 2026-05-06

### Added

- Recall.app now displays its version next to the dashboard title and in the menu bar dropdown header, so it's obvious which build is running after a Homebrew upgrade.

## 0.5.4 - 2026-05-06

### Fixed

- Recall.app now launches as a true menu-bar agent (`LSUIElement=YES`) instead of switching from `.regular` to `.accessory` after the dashboard view appears. This eliminates the regression where closing the dashboard window would also remove the menu bar status item on newer macOS versions.

## 0.5.3 - 2026-05-06

### Fixed

- Activity event and hook call inserts are now atomic via `INSERT … ON CONFLICT(dedupe_key) DO NOTHING`, eliminating the `UNIQUE constraint failed: activity_events.dedupe_key` errors that flooded `~/.recall/logs/hook-errors.log` when multiple agent processes wrote concurrently. Effectiveness telemetry (`recall eval`) now sees those tool-call events instead of dropping them.
- WAL maintenance escalates `wal_checkpoint(PASSIVE)` to `TRUNCATE` once `recall.db-wal` exceeds 32 MiB (configurable via `RECALL_SQLITE_WAL_TRUNCATE_BYTES`), preventing the WAL file from growing into the hundreds of megabytes under sustained concurrent writers.
- DB open performs a one-shot `wal_checkpoint(TRUNCATE)` if the existing WAL is already past the threshold (`RECALL_SQLITE_STARTUP_WAL_TRUNCATE_BYTES`), so installs that grew a large WAL before this release shrink on the next daemon start.
- `~/.recall/logs/hook-errors.log` rotates to `hook-errors.log.1` at 1 MiB (`RECALL_HOOK_LOG_MAX_BYTES`) instead of growing unbounded.

## 0.5.1 - 2026-05-04

### Fixed

- Capture pipeline now blocks auto-promotion of trigger-template rules ("when user says X, do Y") in addition to destructive-risky ones; both shapes surface in the SessionStart pending-confirmations queue with a per-item reason tag.
- SessionStart injection (minimal style) emits a compact `Recall (<repo>):` lead-in instead of stripping all attribution, so foreign agents can identify Recall-sourced context.
- Global-scope memories render with a `[global]` marker in `## Rules` / `## Commands` / `## Gotchas`, making cross-repo provenance unambiguous.

## 0.5.0 - 2026-05-04

### Added

- Static landing page in `docs/` for GitHub Pages.
- CI, Pages, and release workflows for open-source distribution.
- GitHub Release packaging for `Recall.app.zip` plus optional Homebrew cask publishing.
- Open-source project docs and templates for contributors, security reports, issues, and PRs.
- Streamable HTTP MCP endpoint on the daemon at `/mcp`, alongside the existing stdio MCP server.
- Local embeddings now ship default-on with `nomic` and optional `multilingual-e5`.
- `recall embeddings setup` and `recall embeddings info` for model cache management.
- Provider comparison in retrieval evals via `recall eval retrieval --provider ...`.
- macOS Recall.app now surfaces background setup progress while launchd and the daemon rebuild the local store.

### Changed

- Recall now performs a destructive local DB reset on first boot after the embeddings cutover and rebuilds memory from repo scans.

### Upgrade Note

- First launch after upgrading resets Recall's local memory store.
- Existing local memories are cleared, repos are rescanned, and local embeddings/indexes are rebuilt in the background.
- The macOS app and daemon logs surface setup progress during that one-time migration.
