<!-- recall:managed:github-copilot-memory:begin v1 -->
## Recall (managed by `recall setup` — do not edit by hand)

Recall is the single source of truth for durable memory across agents and sessions. It is wired into GitHub Copilot through the `recall` MCP server.

- GitHub Copilot has no lifecycle hooks, so capture is **manual**: use your semantic understanding in any language. When the user says something that will still hold in weeks, also in passing and without special keywords (a correction, a preference, a default, a rule, which tool, service, machine or way is used from now on, what they do not want or pay for, who does what, a limit, a price), call `capture_correction` with one clear sentence that holds the names they mean and no more than they said, and, when you can, `affects`: the later tasks and choices it should change. Do not capture an instruction limited to the current task.
- Before non-trivial work in a repo, call `query` to pull relevant memories. Do it again when you move to an unfamiliar area.
- A memory that turns out to be wrong or outdated: `reject` it. One that proves right: `confirm` it.
- Say so, in one short clause, whenever a reply is shaped by a memory you recalled or you store one. Memory is invisible otherwise: the user cannot tell a recalled preference from a guess, or know something was saved. Keep it brief, never a list of everything retrieved.
- Do not keep a second memory store (scratch note files, tool-native memory) — it drifts from Recall.

Reinstall: `recall setup`. Remove: `recall setup --uninstall-hooks`.
<!-- recall:managed:github-copilot-memory:end -->
