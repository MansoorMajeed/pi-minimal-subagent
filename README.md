# pi-minimal-subagent

A deliberately small Pi extension: **one tool** that fans out focused child
agents, keeps their progress visible, and returns aggregate results. In the TUI,
delegation runs in the background by default so the parent remains available.
There is no workflow engine, wait tool, intercom, worktree management, retry
system, or persistent job runtime — the parent stays the orchestrator.

If you need the full orchestration framework, use
[`pi-subagents`](https://github.com/nicobailon/pi-subagents) instead.

## Install

```bash
pi install git:git@github.com:MansoorMajeed/pi-minimal-subagent.git
```

## Use

Ask in plain language — Pi calls the `subagent` tool:

```text
Run two reviewers in parallel: one on correctness, one on test coverage.
```

```text
Use scout to map the auth flow while a researcher checks the upstream API docs.
```

Sequential work needs no workflow syntax: the parent receives an automatic
completion, then calls the tool again with the relevant result included in the
next self-contained task. It should not poll while waiting.

```ts
subagent({
  tasks: [
    { agent: "scout", task: "map the auth flow", label: "Map auth flow", model: "anthropic/claude-haiku-4-5" },
    { agent: "reviewer", task: "review this diff for bugs", label: "Review correctness" },
  ],
})
```

Up to 8 tasks run with concurrency 4. Use
`subagent({ action: "list" })` to enumerate bundled and custom agents and read
model-selection guidance.

| Task field | Behavior |
|---|---|
| `agent` | Required agent name. |
| `task` | Required complete child instructions. |
| `label` | Optional concise display goal; never replaces or modifies `task`. |
| `model` | Optional per-task model override. |
| `cwd` | Optional absolute working directory (an existing directory) for this child, e.g. a project checkout or worktree. Defaults to the parent's cwd. |

## Background execution and controls

In the TUI, every call runs in the background and the model is not offered an
`async` parameter. When the next step depends on a child, the parent ends its turn
and the completion resumes it:

```ts
subagent({ tasks: [{ agent: "scout", task: "Map the auth flow" }] })
subagent({ action: "status" })
subagent({ action: "status", id: "<exact-job-id>" })
subagent({ action: "cancel", id: "<exact-job-id>" })
```

The background receipt contains the exact job ID, goals, and artifact directory.
Natural completion adds one aggregate follow-up after every child in that job
settles; it waits behind an in-progress parent response rather than steering it.
A lone completion invokes the idle parent immediately. If several jobs are already
waiting when the parent becomes idle, their completion messages are all added to
context before one parent turn; a job that finishes later invokes the parent again.
Explicitly cancelled jobs do not send a follow-up; their partial results remain
available through exact-ID status. The parent can continue independent work, or
briefly acknowledge that work is underway and yield. Use the completion to start
dependent work. A newer user message does not steer children, so redirect by
cancelling, letting cancellation settle, and relaunching with updated self-contained
instructions.

| Pi mode | Omitted `async` | `async: true` | `async: false` |
|---|---|---|---|
| TUI (parameter not offered) | Background receipt | Background receipt | Background receipt |
| RPC | Blocking result | Background receipt | Blocking result |
| Print / JSON | Blocking result | Rejected before launch | Blocking result |

In RPC mode, background completion arrives as an unsolicited follow-up turn once
the session is idle — RPC clients must tolerate turn events outside their own
prompts. Jobs are cancelled if the process shuts down before they finish.

While background jobs run, RPC sessions also publish their status as a plain-text
widget: pi forwards each update to the client as a fire-and-forget
`extension_ui_request` with `method: "setWidget"`, `widgetKey:
"minimal-subagent-background"`, and `widgetLines`. The lines are compact for
small screens such as chat apps:

```text
Background · 2 running
● Map auth flow · 3m 12s
  mapped middleware; checking refresh-token handling
  ↳ bash git diff --stat
● Review correctness · 41s
  ↳ read src/auth.ts
```

Each child shows its goal and elapsed time, its latest reported milestone (when
there is one), and its latest tool step, skipping state entries such as
`thinking` or `bash finished`. Up to four running children appear (or queued
ones, as `○ <goal> · queued`, when none run), then a `+N more` line. Job IDs,
model, usage, and timeout stay in the TUI and exact-ID status. Updates are
coalesced to at most one per second, repeat every five seconds so elapsed time
advances, and lines are capped at 160 characters. When no background work remains, one update without `widgetLines`
clears it, before the completion turn starts. Clients may display or ignore it.

Only active background jobs appear in status without an ID. Exact-ID status also
retains terminal results for the current session runtime. Human controls are also available directly while the parent is busy:

```text
/subagents
/subagent-cancel <exact-job-id>
/subagent-cancel all
```

`/subagent-cancel all` cancels every active background job in this session runtime.
In the TUI, pressing Escape twice within half a second does the same, without
confirmation. The first press keeps its usual effect, such as stopping the parent.
Presses that close a menu, dialog, or autocomplete list do not count. While jobs
run this replaces Pi's own double-Escape shortcut (`/tree` by default). It needs
Pi's editor or an extension editor based on `CustomEditor`. In a modal (vim-style)
editor, an Escape that only leaves insert mode also counts as a press.

When you stop jobs in the TUI, the parent gets a hidden context note naming them,
so it does not wait for their results. The note does not start a turn.

Outside the TUI (for example an RPC client), `/subagents` reports the active jobs as
one plain-text notification (ID, state, each child's goal, progress and timing)
instead of opening the picker.

`/subagents` opens a bounded, scrollable TUI picker: active background jobs first,
then retained terminal jobs, newest-submitted first. Choose a job by its goals and
state; its ID (or distinguishing suffix on narrow screens) stays visible to
distinguish duplicate or clipped goals.
Select **View details** for a read-only snapshot, or **Cancel job** for a confirmation
that reminds you file edits are not undone. Jobs that finish while you decide are
reported as already finished rather than cancelled.

Use arrows, Page Up/Down, and Home/End to navigate; Escape closes the view without
cancelling work. Details include activity, available task instructions, inline
results, and artifact paths. Reopen to refresh a snapshot. Original task instructions
are not retained in terminal job snapshots. These controls cover only this session
runtime: reload/replacement clears the list, and opening the picker never adds
model messages or changes your prompt.

Cancellation does not roll back file edits. Tasks in one call must be independent,
and concurrent parent/child or child/child writes must own non-overlapping files
unless external isolation is used.

## Progress display

Live widget cards and blocking tool results use the same six-row status tail per
child in any terminal or multiplexer:

```text
● scout running model: anthropic/claude-haiku-4-5 thinking: medium [12,400 tok · $0.0310]
  Goal: Map auth flow
  Elapsed 3m 12s · timeout in 26m 48s · 17 turns
  Reported: mapped middleware; checking refresh-token handling
  ↳ read src/auth.ts
  ↳ bash git diff --stat
```

These status cards use exactly six display rows per child: a header, goal,
elapsed/timeout budget, latest reported milestone, and the two latest observed
activities. Missing rows are padded above the activity tail. Queued children do
not accrue runtime; terminal elapsed time freezes. An explicit turn cap appears
as, for example, `17/80 turns`. The timeout countdown is a hard execution budget,
not an ETA.

The header and job details show the configured thinking level. A supported model
suffix (such as `:high`) takes precedence over the agent's `thinking:` setting,
and the level stays visible when the child reports its model. `thinking: default`
means no level was explicitly supplied (or a legacy snapshot lacks this metadata):
the child uses its own Pi configuration, not the parent's current level. The
label is not confirmation of the reasoning level actually applied by the provider.

Background launch entries are compact **historical receipts**, not live cards:

```text
Started 2 background tasks
  Test installer on Debian 13
  Verify systemd shutdown
  job muesjk3-wifc
```

They never show a stale running state or timer. Expand a receipt with `Ctrl+O` for
the full assigned tasks and artifact directory; live progress stays in the widget.
Previously saved, unmarked receipts retain their original rendering.

The optional task `label` is display-only. Without one, the goal is a clipped
single-line preview of the task. Collapsed completion messages show each goal and
its outcome, reserving room for the outcome when goals are long. The internal job
ID appears afterward as secondary metadata:

```text
✓ Test installer on Debian 13 succeeded
✗ Verify systemd shutdown timed out after 30m 0s
  partial output available
  job muesjk3-wifc
```

Timeouts, turn limits, and generic failures have distinct labels. Failed children
show a clipped first diagnostic line; unsuccessful children with an answer show
`partial output available`. Expand for the full returned answer/diagnostic.
Cancelled status cards use a neutral icon and color, not an error marker; explicit
cancellation still suppresses automatic completion messages.

The complete original task remains available in expanded view while the child is
running. `Ctrl+O` shows assigned tasks and, after completion, the full child output
below the fixed status block. Rows are Unicode-safely clipped to terminal width
rather than wrapped.

Children are instructed to emit sparse standalone
`Progress: <completed milestone; next step or blocker>` lines. `Reported:` shows
the latest such completed assistant message. This is self-reported, may be
omitted or inaccurate, and does not imply a percentage or ETA. Observed tool
activity remains separate. Assistant body text appears as a stable `writing response`
activity rather than an excerpt; final answers and artifacts are unchanged. Updates
come from the child's JSONL stream. Explicit blocking calls stream the cards inline.
Background calls use one bounded widget above the editor, showing overall counts
and at most two running cards (or queued cards when none are running). Each displayed
job ID appears once above its card group. One shared clock advances timing during silence without adding
model messages or transcript entries, and the widget disappears when no
background work remains.

There is no split-pane observer or `observe` parameter.

## Models

Model precedence is:

1. `model` on an individual task.
2. `model:` in the agent's frontmatter.
3. Pi's configured default model.

### Selection guidance

`subagent({ action: "list" })` includes the bundled
[`SUBAGENT_MODELS.md`](SUBAGENT_MODELS.md): opinionated Luna/Sol/Astra recommendations
and a preference for `openai-codex` subscription access over separately billed
providers. These are author preferences, not universal rankings, automatic routing,
or enforced billing protection. Explicit user choices take precedence.

Create `~/.pi/agent/SUBAGENT_MODELS.md` to **replace the entire guide** with your own
model and provider preferences. If you use `PI_CODING_AGENT_DIR`, place the file in
that directory instead. For example:

```markdown
# My subagent models

Prefer my local Qwen model for bounded scouting and mechanical changes.
Ask me before selecting a separately billed provider.
Search available models before choosing an exact provider/model ID.
```

The file is read on every `action: "list"` call; no restart is needed. An empty
file removes model guidance, and deleting the file restores bundled defaults.
Unreadable files report an error rather than silently restoring another policy.
There is no project override or merging. The response identifies the active file;
guidance is returned on discovery, not injected into every system prompt. Keep it
short: discovery exceeding 50KB or 2000 lines is rejected rather than returning
an incomplete policy.

### Find actual model IDs

```ts
subagent({ action: "models", query: "luna" })
subagent({ action: "models", query: "openai-codex/gpt-6-sol" })
```

A nonblank query is required. Searches filter Pi's available registry locally by
case-insensitive literal substring of the model name or `provider/model-id`.
They return exact IDs and names, sorted by provider/ID, with **at most 50 matches**
and a 50KB/2000-line output bound. Broad searches tell the parent to narrow the
query; the full catalogue is never dumped automatically. Multiple providers
remain visible so the parent can apply the guide's preferences.

Registry availability means configured authentication, not verified quota, billing,
or a successful live request. Search does not call a model, refresh remote
catalogues, expose credentials, or filter to the parent's model-cycling scope.
Children are separate Pi processes: a model registered only in the parent may
not exist in a child's differently configured environment.

Pass the chosen exact ID through the existing task `model` field. A supported
thinking suffix (e.g. `openai-codex/gpt-6-luna:xhigh`) overrides agent thinking.
Discovery never changes model precedence or silently substitutes another model.

## Agents

An agent is a Markdown file containing frontmatter and a system-prompt body.
Sources, lowest to highest precedence:

1. bundled (`agents/`)
2. user (`~/.pi/agent/agents/`)
3. project (`.pi/agents/`)

The format remains compatible with pi-subagents/tmux-subagent agent files:

```yaml
---
name: scout
description: Fast codebase recon
tools: read, grep, find, ls, bash
thinking: medium
model: anthropic/claude-haiku-4-5
systemPromptMode: append
inheritProjectContext: true
maxTurns: 12
timeoutMs: 1800000
---

Agent system prompt.
```

Supported runtime frontmatter:

| Field | Behavior |
|---|---|
| `model` | Default child model. |
| `thinking` | Child thinking level unless the model already includes one. |
| `tools` | Pi tool allowlist. Omitted keeps Pi's normal active tools. |
| `systemPromptMode` | `append` (default) or `replace`. |
| `extensions` | Omitted loads normal extensions; empty disables discovery; values explicitly allowlist extension paths. |
| `inheritProjectContext` | Defaults to `true`; `false` passes `--no-context-files`. |
| `maxTurns` | Optional positive-integer hard cap. Omitted, invalid, or nonpositive values mean no turn cap. |
| `timeoutMs` | Positive integer wall-clock timeout in milliseconds; defaults to 1,800,000 (30 minutes). Values outside Node's supported timer range use the default. |

Extension allowlist examples:

```yaml
# Disable extension discovery for this child.
extensions:

# Or load only explicit extensions.
extensions: /absolute/path/a.ts, /absolute/path/b.ts
```

Disabling extensions also removes extension-provided safety guards. Do not do it
for a mutating worker unless its tool allowlist and execution environment are
safe without those guards.

### Host rules for every child

An app that embeds Pi can set `PI_MINIMAL_SUBAGENT_APPEND_PROMPT` in the parent's
environment to the absolute path of a text file. Its contents are appended to every
child's system prompt, after the agent's own prompt (in `append` and `replace` modes
alike), so host rules apply whichever agent the parent picks. The file is read at each
launch; a relative path or an unreadable file fails the launch.

### Host extensions for every child

An embedding app can also set `PI_MINIMAL_SUBAGENT_CHILD_EXTENSIONS` to one or more
absolute extension paths, separated by `:`. Every child loads them with `--extension`,
in addition to whatever the agent's `extensions` field selects (normal discovery, an
allowlist, or none). The variable is read at each launch; a relative entry fails the
launch.

Loading an extension does not make its tools active for an agent that sets `tools`:
pi's `--tools` replaces the whole active set, extension tools included. Set
`PI_MINIMAL_SUBAGENT_CHILD_TOOLS` to the tool names, separated by `,`, to add them to
every such agent's allowlist. Agents without `tools` already get them through pi's
default selection. Together the two variables make host tools available whichever agent
the parent picks.

## Safety and limits

- Child processes receive `PI_MINIMAL_SUBAGENT_CHILD=1`; this package does not
  register another `subagent` tool inside them, preventing recursive fan-out.
- Children of a saved parent run with their own native Pi session files; an
  ephemeral parent (`--no-session`) keeps its children without native session
  persistence. Each child has a 30-minute wall-clock timeout by default. Agent
  frontmatter can set `timeoutMs` to another supported positive integer.
- There is no default turn cap. A positive-integer `maxTurns` stops the child
  before the next turn after that many completed assistant turns; its last
  completed answer is retained.
- Each child receives its hard timeout, absolute UTC deadline, and optional turn
  cap in the task message. Deadline awareness and a pre-deadline handoff are
  best effort: there is no guaranteed warning, checkpoint, or safe interruption
  boundary. The existing hard timeout still terminates the process group.
- For an explicit blocking call, the parent tool abort signal terminates the
  child's whole process group, with a SIGKILL fallback. Once a background job is
  accepted, Escape aborting an unrelated parent response does not cancel it.
- `/new`, `/resume`, `/fork`, and `/clone` warn before replacement when jobs are
  active. Committed replacement, `/reload`, and graceful exit cancel all
  session-owned queued/running children and wait for process-group cleanup.
  `/tree`, compaction, and model changes stay in the same runtime: jobs continue
  and completion attaches to the current branch.
- SIGKILL or a host crash cannot guarantee cleanup. Jobs are in-memory only and
  do not survive reload/restart; if a queued completion is cleared, retrieve the
  retained result with exact-ID status while that runtime still exists.
- Child-derived terminal controls are stripped at the TUI boundary without
  changing the stored or model-facing answer.

## Results, usage, and large outputs

The model-facing result is a per-task summary. Structured results are available
on `details.results`, one per task:

```text
agent, ok, answer, inlineAnswer, outputPath?, exitCode, logPath, sessionPath?,
timedOut, turnLimitExceeded, error?, usage, activity
```

`answer` always retains the complete child response in structured details.
Answers over 16 KiB are also written to `<task>-output.md` beside the JSONL log;
`inlineAnswer` contains an approximately 8 KiB excerpt and the file path. If the
file write fails, the full answer stays inline rather than being lost. Failed
child stderr diagnostics are capped at 4 KiB.

`usage` aggregates provider-reported input, output, cache-read, cache-write,
total/context tokens, cost, and assistant turns. Usage stays in details and TUI
rendering rather than adding accounting prose to model context. Blocking results
store records on the `subagent` tool result. Background records are stored on the
`minimal-subagent-complete` custom message's `details.results`; stats consumers
that only scan tool results must recognize that custom message without counting
both views.

`logPath` points to a temporary JSONL **event stream** under
`$TMPDIR/pi-minsub/<run>/`, not a Pi session. That directory may also contain
spilled Markdown answers. A saved parent's child sessions live under
`<parent session directory>/<parent session filename>.pi-minimal-subagent/<run>/<index>-<agent>.jsonl`.
The optional `sessionPath` in each terminal result is the allocated native Pi
session path. Pi may not create the file if the child is cancelled or fails
before persisting an assistant message. Children of ephemeral parents still
write temporary event logs; `--no-session` does not make them disk-free.

Native child sessions contain prompts, system instructions, tool arguments and
outputs, and model responses: treat them as sensitive. Child run directories
are created private (mode `0700`). Deleting a parent session does not delete
its child sessions; remove the nested directory separately if needed. Pi's
ordinary session listing does not search these nested directories. A future
stats extension can discover them explicitly, but must count child usage from
either native sessions or the parent result summaries, never both.

## How it works

Each child is a headless `pi --print --mode json` process with either a unique
`--session` path (saved parent) or `--no-session` (ephemeral parent). The parent
incrementally parses stdout, tees it to a temporary JSONL event log, derives
activity and usage, and extracts the last assistant message. One session-local FIFO scheduler
shares four active child slots across blocking and background calls; receipts do
not wait for a slot. Results preserve original task order. Background state is
not restored after session replacement or process restart.

## Development

```bash
npm test
npm run check
npm pack --dry-run
```

Process-group signalling is intentionally outside the portable routine suite.
Run its focused integration check only in a host-capable environment:

```bash
npm run test:process-tree
```
