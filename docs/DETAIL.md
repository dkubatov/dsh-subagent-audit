# Subagent audit

Host-only plugin that records subagent runs and exports a session log enriched
with subagent session data. There is no Client UI.

## What it records

- **Native children** (local sessions): the full event trace — reasoning,
  assistant messages, tool calls, tool results, turns, and the durable
  `subagent/descriptor` with the resolved provider/model/effort.
- **External children** (provider runs without a local session): the boundary
  only — delegation input, provider, model/effort when declared, start/end time,
  stop reason, and final answer. Their internal reasoning and tool calls are not
  exposed to DSH and are marked unavailable.
- **Parent catalog**: creation label, child name, mode, and child id from
  `subagent/catalog` session events.

Live lifecycle records are appended to
`$DSH_HOME/state/subagent-audit/runs.jsonl`. The export works from durable
session logs even for runs executed before the plugin was installed; live
records add exact tool-call correlation when present.

Correlation uses an `AsyncLocalStorage` frame around `tools/execute`, so
overlapping asynchronous delegations keep their own input. A start without a
reliable frame records `input: null`; the plugin does not guess. Records are
joined by `runId`, so a second activation of a continuable child keeps its own
input/output history and never reuses the first run's result.

## Tool

The model-facing tool `subagent_audit` has three actions:

- `tree` — list the subagent tree for a session (current session by default);
- `read` — return one native transcript or one external boundary;
- `export` — write an audit bundle into a directory inside the working
  directory.

`read` accepts `child_id` or `name`. `export` accepts an optional `out_dir`
relative to the working directory. Absolute paths (even inside the workspace),
`..`, and paths escaping the working directory are rejected. Every export
creates a new directory: any existing directory, including a previous audit
bundle, is refused without changes.

## Scope and safety

- Only sessions whose recorded working directory is canonically (realpath)
  the calling session's directory or a subfolder of it can be audited. Lexical
  matches and unresolved/missing cwds are not accepted. A `session_id` from
  another workspace is refused; a child listed by the parent but recorded
  elsewhere is shown without any content (`trace.reason: "unauthorized"`), and
  its live records are not used. A caller without a resolvable recorded working
  directory cannot audit anything.
- Trace authorization is independent of trace availability. A local or
  ambiguous child whose session is unavailable, over budget, or not proven
  authorized never contributes live prompt/output/args/route. An external
  child is accepted only when the catalog/live parent and run agree; a
  local/external mode conflict fails closed.
- Session-store failures reach the model as safe codes only; the full error
  goes to the operator log.
- The live store and export check permissions before writing sensitive data:
  existing directories/files must be tightened successfully or the write is
  refused; symlinks are refused and writes use `O_NOFOLLOW`. Export
  directories/files use `0700`/`0600` on POSIX. Windows ACLs are not equivalent
  to POSIX modes and were not verified.
- Every export bundle contains a `.gitignore` that ignores the whole bundle;
  this is an additional barrier, not access control.
- Store reads/writes and the tree walk are bounded by documented limits
  (sessions, events per session, store bytes/records, generated runs, export
  bytes, depth) and observe the caller cancellation signal. Truncation is
  reported in root `limits` and rendered output; the plugin never presents
  incomplete data as a complete pass.
- A refused live-store write records a durable `.degraded` marker. Later reads
  report `degraded`/`truncated` even after a restart; the marker is not a
  substitute for operator rotation.
- Fork children are parsed from their own event suffix only
  (`inheritedEventCount`); inherited catalog rows do not create children.
- The traversal is cycle-safe and duplicate-safe.

## Export bundle

```text
manifest.json
parent.raw.jsonl
parent.enriched.jsonl
parent.chat.md
subagents.jsonl
subagents/<childId>.raw.jsonl   # native only
subagents/<childId>.chat.md     # native only
```

- `parent.raw.jsonl` is the unmodified parent event log.
- `parent.enriched.jsonl` adds an `audit` object to delegation calls, catalog
  rows, and settlement notices, linking them to a child run.
- `parent.chat.md` is a readable chat log with each subagent delegation expanded
  inline. For continuable children each activation is rendered separately with
  its own prompt/output/status; a settlement is attributed only to the run it
  follows. Native traces link to `subagents/<childId>.chat.md` and
  `.raw.jsonl`. Content is not silently shortened: only `read` applies an
  overall `max_chars` cap and marks the cut.
- `subagents.jsonl` is one machine-readable record per child with input,
  output, status, trace availability, and the `runs` history for live
  activations.

## Limitations

- External providers expose no internal trace; this is shown explicitly and is
  the target of a later deep-instrumentation phase.
- The export writes only inside the session working directory, into a new
  directory, and never replaces an existing directory.
- Raw logs are not redacted. Treat exported Markdown/JSONL as sensitive and do
  not publish them.
- Export uses fresh-directory and exclusive-file creation, but path operations
  are still subject to a theoretical TOCTOU window if an attacker can swap a
  parent directory concurrently. This residual risk is documented for Human
  Review; it is not silently accepted.
- Phase 1 has no Client UI and adds no new session event types.
