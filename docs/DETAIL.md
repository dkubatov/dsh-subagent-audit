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
records add exact tool-call correlation when present. External live input and
output are used only when the current parent suffix has that child's catalog
and every activation start has a one-to-one exact match with a unique durable
delegation call. Catalog-free or ambiguously correlated external rows are shown
as unavailable without provider, route, prompt, output, or activation data.

The reader accepts only lifecycle schema version 1 with a `start` or `end`
kind, a non-negative integer timestamp, non-empty run, child, and parent
identifiers, and a boolean locality flag. Syntactically valid objects outside
that schema are excluded from lifecycle grouping, counted in
`limits.liveStore.schemaInvalid`, and add the stable `schema-invalid`
incompleteness reason. Tree, read, and export summaries expose that reason, and
the export manifest retains both the count and reason.

Correlation uses an `AsyncLocalStorage` frame around `tools/execute`, so
overlapping asynchronous delegations keep their own input. A start without a
reliable frame records `input: null`; the plugin does not guess. Records are
joined by `runId` only when identity and locality are consistent. Conflicting,
duplicate, missing, or mixed local/external lifecycle evidence blocks the child
history rather than exposing ambiguous records. Each activation retains only its
own verified input/output; a single live run does not prove that earlier durable
calls belong to it. Catalog-free local recovery remains available only when the
child session itself is authorized in the caller workspace. Without run-bound
live history, multiple settlement notices for one child are kept separate from
durable calls: the synthetic top-level input/output, status, and end time remain
unavailable, and Markdown reports the attribution ambiguity explicitly. A
single offline call and settlement retain the durable fallback behavior.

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
  matches and unresolved/missing cwds are not accepted. Valid pathname
  characters, including whitespace, are preserved before canonicalization so
  distinct filesystem paths cannot alias through trimming. A `session_id` from
  another workspace is refused. Missing, unreadable, over-budget, unresolved,
  and out-of-scope root selections all return the same unavailable or
  unauthorized error, while the operator log retains the specific cause. A
  child listed by an authorized parent but recorded elsewhere is still shown
  without any content (`trace.reason: "unauthorized"`), and its live records are
  not used. A caller without a resolvable recorded working directory cannot
  audit anything.
- Trace authorization is independent of trace availability. A local or
  ambiguous child whose session is unavailable, over budget, or not proven
  authorized never contributes live prompt/output/args/route. An external
  lifecycle boundary contributes content only when the current parent catalog,
  exact lifecycle start, and unique durable delegation call agree for every
  activation. Missing catalog or ambiguous correlation yields a content-free
  unavailable entry; a local/external mode conflict also fails closed.
- Root session failures reach the model through one uniform safe response;
  specific failure codes remain available only for already-disclosed children,
  and the full root cause goes to the operator log.
- The live store and export check permissions before writing sensitive data.
  The main store file must be regular and have one link; on POSIX it must be
  owned by the effective user. An opened file is checked against its expected
  identity, and permissions and append use the same descriptor; new files use
  exclusive creation. Existing directories/files must be tightened successfully
  or the write is refused. Symlinks are refused; export requires `O_NOFOLLOW`,
  while other writes use it where supported. On Linux, export retains workspace,
  bundle, and child-directory descriptors
  and creates every entry through `/proc/self/fd`; if that anchor is unavailable,
  export fails before creating the bundle. Export directories/files use
  `0700`/`0600` on POSIX.
  An existing POSIX store file that the effective user cannot open for writing
  (for example mode `0400`) is refused rather than chmodded by pathname; an
  operator must repair its permissions. Windows ACLs are not equivalent to
  POSIX modes and were not verified.
- Every export bundle contains a `.gitignore` that ignores the whole bundle;
  this is an additional barrier, not access control.
- Store reads/writes and the tree walk are bounded by documented limits
  (sessions, events per session, per-field/session/tree JSON bytes, tree output,
  store bytes/records, generated runs, catalog-to-call correlation comparisons,
  export bytes, depth) and observe the caller cancellation signal. Defaults cap
  one UTF-8 field at 1 MiB, one session at 16 MiB, all retained sessions at
  64 MiB, and `tree` output at 100,000 characters. Oversized authorized child
  sessions are reported as unavailable; an oversized root fails closed.
  Lifecycle records are measured before serialization. Catalog correlation
  indexes exact ids, names, labels, and bounded time buckets before fallback
  scoring. Its
  tree-wide `maxCorrelationComparisons` defaults to 100,000 and is clamped to
  1,000,000; indexed and scoring work yields periodically so cancellation can
  interrupt large inputs. Exhaustion sets `limits.correlationTruncated` and
  omits an unfinished heuristic link instead of publishing a partial match.
  Truncation is reported in root `limits` and rendered output; the plugin never
  presents incomplete data as a complete pass.
- A refused live-store write attempts a durable `.degraded` marker only in a
  verified safe store directory. If this fails, the current process reports
  in-memory degradation and logs the failure, but cannot preserve that warning
  across restart. Marker reads use a fixed 4 KiB budget, observe cancellation,
  verify the opened private single-link file, and accept only the generated
  `{reason, at}` schema. Oversized, malformed, linked, or replaced markers make
  the audit incomplete without being read in full. The marker is not a
  substitute for operator rotation. Store paths with symlinked ancestors are
  refused, including intentionally linked profile paths.
- Corrupt, schema-invalid, or otherwise skipped store records and omitted
  live-only descendants at the depth limit mark the audit incomplete in
  summaries and manifest.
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
  its own prompt/output/status. Settlement notices lack a run identifier, so
  they remain uncorrelated (`runId: null`) rather than being assigned by time
  or stop reason. If multiple offline settlements exist without lifecycle run
  IDs, no call/output pair is synthesized and the ambiguity is shown explicitly.
  Native traces link to `subagents/<childId>.chat.md` and
  `.raw.jsonl`. Content is not silently shortened: only `read` applies an
  overall `max_chars` cap and marks the cut.
- JSONL records and Markdown sections are written incrementally to retained
  exclusive descriptors. The aggregate byte budget is checked before each
  write, and a failed export removes only objects created by that export.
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
- Export is available only when Linux `/proc/self/fd` provides a verified view
  of each retained directory descriptor. Parent, bundle, and `subagents`
  pathname replacements may cause a safe refusal, but file creation continues
  to address the retained in-workspace object and cannot follow the replacement.
- Phase 1 has no Client UI and adds no new session event types.
