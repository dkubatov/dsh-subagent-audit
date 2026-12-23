import test from 'node:test'
import assert from 'node:assert/strict'
import { createIndexer } from '../lib/indexer.js'
import { resolveConfig } from '../lib/config.js'
import {
  renderChildMarkdown,
  renderExternalBoundary,
  renderParentMarkdown,
  renderRead,
  renderRunInline,
  renderTree,
} from '../lib/render.js'
import { externalChildId, nativeChildId, parentEvents, rootId, sessionQuery } from './helpers/fixtures.js'
import { work } from './helpers/workspace.js'

/** @param {Record<string, any>[]} events @param {string} id */
function eventLog(events, id = rootId) {
  return { id, header: { id, cwd: work }, events, children: [], counts: { runs: 0, native: 0, external: 0, untraced: 0 } }
}

test('renderTree lists nested runs and reports an empty tree', async () => {
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config: resolveConfig({ dataDir: '/tmp/subagent-audit-test' }),
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  const text = renderTree(tree)
  assert.match(text, /# Subagent tree/)
  assert.match(text, /Root: `root-session` — Audit fixture/)
  assert.match(text, /└─ agent-2 \[external\] — External review — completed, no trace \(external\)/)
  assert.match(text, /├─ agent-1 \[native, one-shot\] — Research task — completed, 7 events/)

  const nested = { ...tree, title: null, children: [{ ...tree.children[0], mode: 'unknown', trace: { available: false, reason: 'session-unavailable' }, children: [{ ...tree.children[1], label: null, name: null, id: 'deep', trace: { available: false } }] }] }
  const nestedText = renderTree(nested)
  assert.match(nestedText, /Root: `root-session`$/m)
  assert.match(nestedText, /   └─ deep \[external\] — completed, no trace/)
  const bounded = renderTree({ ...tree, children: Array.from({ length: 100 }, (_, index) => ({ ...tree.children[0], id: `child-${index}`, name: `agent-${index}` })) }, 200)
  assert.ok(bounded.length <= 200)
  assert.match(bounded, /tree output truncated/)
  assert.equal(renderTree(eventLog([])), '# Subagent tree\n\nRoot: `root-session`\nRuns: 0 (native 0, external 0, untraced 0)\n\n_No subagents recorded for this session._\n')
  assert.equal(renderTree({ ...eventLog([]), children: 'nope' }), renderTree(eventLog([])))
})

test('renderParentMarkdown expands delegation calls and other tool traffic', async () => {
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config: resolveConfig({ dataDir: '/tmp/subagent-audit-test' }),
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  const runs = tree.children
  const markdown = renderParentMarkdown({ ...tree, cwd: null }, runs)
  assert.match(markdown, /^# Audit fixture — subagent audit/)
  assert.match(markdown, /- Session: `root-session`/)
  assert.ok(!markdown.includes('Working directory:'), 'cwd is omitted when the header has none')
  assert.match(markdown, /\*\*User\*\*\n\n> Continue/)
  assert.match(markdown, /\*\*Assistant\*\*\n\nAll done\./)

  const extra = [
    ...parentEvents(),
    { seq: 20, time: 1_200, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'Think hard' }, { type: 'text', text: 'Answer' }] } }, surfaceOp: 'replace' },
    { seq: 21, time: 1_210, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'Visible thought' }] } }, surfaceOp: 'append' },
    { seq: 22, time: 1_220, type: 'assistant/message', data: { message: { content: [] } }, surfaceOp: 'append' },
    { seq: 23, time: 1_230, type: 'user/message', data: { content: [{ type: 'text', text: 'system note' }], source: { kind: 'system' } }, surfaceOp: 'append' },
    { seq: 24, time: 1_240, type: 'user/message', data: { content: [], source: { kind: 'subagent-settled' } }, surfaceOp: 'append' },
    { seq: 25, time: 1_250, type: 'user/message', data: { content: [{ type: 'text', text: '   ' }], source: { kind: 'user' } }, surfaceOp: 'append' },
    { seq: 26, time: 1_260, type: 'tool/call', data: { name: 'bash', arguments: '{"cmd":"ls"}', callId: 'c-other' } },
    { seq: 27, time: 1_270, type: 'tool/call', data: { callId: 'c-unknown' } },
    { seq: 28, time: 1_280, type: 'tool/result', data: { message: { toolCallId: 'c-other', isError: true, content: [{ type: 'text', text: 'boom' }] } } },
    { seq: 29, time: 1_290, type: 'tool/result', data: { message: { toolCallId: 'c-unknown', content: [] } } },
    { seq: 30, time: 1_300, type: 'turn/start', data: { turn: 3 } },
  ]
  const rich = renderParentMarkdown({ ...tree, cwd: work, events: extra }, runs)
  assert.ok(rich.includes(`- Working directory: \`${work}\``))
  assert.ok(rich.includes('<details><summary>Reasoning</summary>\n\n```\nVisible thought\n```\n\n</details>'), 'reasoning of appended messages is rendered')
  assert.ok(!rich.includes('Think hard'), 'replaced assistant messages are skipped')
  assert.ok(!rich.includes('system note'), 'non-user messages are skipped')
  assert.match(rich, /\*\*Tool: `bash`\*\*\n\n```json\n\{"cmd":"ls"\}\n```/)
  assert.match(rich, /\*\*Tool: `unknown`\*\*/)
  assert.ok(rich.includes('**Result (error)**\n\n```\nboom\n```'))
  assert.match(rich, /\*\*Result\*\*\n\n_\(no output\)_/)
  assert.ok(!rich.includes('turn/start'))

  const onlyRuns = renderParentMarkdown(eventLog([]), runs)
  assert.match(onlyRuns, /## Subagent runs/)
  assert.match(onlyRuns, /### Subagent `agent-2` — External review/)
})

test('renderRunInline describes provider inference, unavailable traces and missing text', () => {
  const base = {
    id: 'c1',
    name: 'c1',
    label: null,
    mode: 'one-shot',
    provider: 'codex',
    providerSource: 'tool-name-inferred',
    status: 'completed',
    input: { prompt: 'Do it', llmProvider: 'codex', model: 'gpt', reasoningEffort: 'high' },
    output: { text: 'Done' },
    trace: { available: false, reason: 'session-unavailable', error: 'EACCES denied' },
  }
  const text = renderRunInline(base)
  assert.match(text, /### Subagent `c1`/)
  assert.match(text, /- Kind: external · mode: one-shot/, 'kind follows trace availability')
  assert.match(text, /- Provider: `codex` \(inferred\)/)
  assert.match(text, /- LLM route: codex\/gpt, effort high/)
  assert.match(text, /- Trace: unavailable \(EACCES denied\)/)
  assert.match(text, /\*\*Input\*\*\n\n> Do it/)
  assert.match(text, /\*\*Output\*\*\n\n> Done/)

  const bare = renderRunInline({
    id: 'c2',
    mode: 'external',
    providerSource: null,
    status: null,
    input: { prompt: null },
    output: { text: '' },
    trace: { available: false, reason: 'external-provider' },
  })
  assert.match(bare, /### Subagent `c2`/)
  assert.match(bare, /- Kind: external$/m)
  assert.match(bare, /- Provider: —/)
  assert.match(bare, /- LLM route: —/)
  assert.match(bare, /- Status: unknown/)
  assert.match(bare, /- Trace: unavailable \(external provider\)/)
  assert.match(bare, /\*\*Input\*\*\n\n_\(prompt not recorded\)_/)
  assert.match(bare, /\*\*Output\*\*\n\n_\(no closing message recorded\)_/)
  assert.match(bare, /_Internal reasoning and tool calls are unavailable/)

  const traced = renderRunInline({
    ...base,
    providerSource: 'live',
    trace: { available: true, eventCount: 3, chatPath: 'subagents/c1.chat.md', rawPath: 'subagents/c1.raw.jsonl' },
  }, { maxBlock: 4 })
  assert.match(traced, /- Provider: `codex`$/m)
  assert.match(traced, /- Trace: 3 own events/)
  assert.match(traced, /\*\*Trace:\*\* \[chat\]\(subagents\/c1.chat.md\) · \[raw\]\(subagents\/c1.raw.jsonl\)/)
  assert.match(traced, /> Do i\n> \n> _\[block truncated at 4 characters; full data is in the raw log\]_/, 'maxBlock bounds long blocks visibly')

  const unknownTrace = renderRunInline({ ...base, trace: { available: false } })
  assert.match(unknownTrace, /- Trace: unavailable$/m)
})

test('renderChildMarkdown renders the trace and marks inherited prefixes', async () => {
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config: resolveConfig({ dataDir: '/tmp/subagent-audit-test' }),
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  const native = tree.children.find(run => run.id === nativeChildId)
  const markdown = renderChildMarkdown({ ...native, session: { events: [...native.session.events, { type: 'subagent/catalog', data: { childId: 'nested-x', mode: 'continuable' } }] }, trace: { ...native.trace, chatPath: 'x', rawPath: 'subagents/c.raw.jsonl' } })
  assert.match(markdown, /^# Subagent agent-1 — Research task/)
  assert.match(markdown, /- Child: `child-native`/)
  assert.match(markdown, /- Parent: `root-session`/)
  assert.match(markdown, /- Created: 1970-01-01T00:00:01\.020Z/)
  assert.match(markdown, /- Events: 7$/m)
  assert.match(markdown, /\*\*Nested subagent:\*\* `nested-x` \(continuable\)/)
  assert.match(markdown, /\*\*Tool: `bash`\*\*\n\n```json\n\{"cmd":"ls"\}\n```/)
  assert.ok(markdown.includes('**Result**\n\n```\nfile.txt\n```'))
  assert.match(markdown, /<details><summary>Reasoning<\/summary>/)

  const inherited = renderChildMarkdown({
    ...native,
    trace: { ...native.trace, inheritedEventCount: 7, ownEventCount: 0, rawPath: 'subagents/c.raw.jsonl' },
  })
  assert.match(inherited, /_Inherited prefix: 7 event\(s\) omitted; full log: \[raw\]\(subagents\/c.raw.jsonl\)\._/)
  assert.match(inherited, /_\(child event log is empty or unavailable\)_/)

  const extraChild = renderChildMarkdown({
    ...native,
    trace: { ...native.trace, inheritedEventCount: 0 },
    session: { events: [
      { type: 'user/message', data: { content: [], source: { kind: 'user' } }, surfaceOp: 'append' },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'notice' }], source: { kind: 'subagent-settled', summary: 'settled' } }, surfaceOp: 'append' },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }, surfaceOp: 'replace' },
      { type: 'assistant/message', data: { message: { content: [] } }, surfaceOp: 'append' },
      { type: 'tool/result', data: { message: { content: [] } } },
      { type: 'other', data: {} },
    ] },
  })
  assert.match(extraChild, /\*\*Subagent settled\*\*\n\n> settled/)
  assert.match(extraChild, /\*\*Result\*\*\n\n_\(no output\)_/)
  assert.ok(!extraChild.includes('> x'))

  const empty = renderChildMarkdown({ id: 'c', label: null, trace: {}, session: null })
  assert.match(empty, /# Subagent c\n/)
  assert.match(empty, /- Created: unknown/)

  const invalidTime = renderChildMarkdown({ ...native, createdAt: 1e300 })
  assert.match(invalidTime, /- Created: unknown/)
})

test('renderRead truncates on a line boundary and renders external boundaries', async () => {
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config: resolveConfig({ dataDir: '/tmp/subagent-audit-test' }),
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  const native = tree.children.find(run => run.id === nativeChildId)
  const external = tree.children.find(run => run.id === externalChildId)

  const short = renderRead(native, 300)
  assert.match(short, /_… output truncated at 300 characters; use action=export for the full bundle\._\n$/)
  assert.ok(short.length <= 300)
  const boundary = renderRead(native, 40)
  assert.ok(boundary.length <= 40)
  const full = renderRead(native, 200_000)
  assert.ok(!full.includes('truncated'))

  let visitedOmittedEvent = false
  const omitted = {}
  Object.defineProperty(omitted, 'type', { get() { visitedOmittedEvent = true; return 'other' } })
  const guarded = renderRead({
    ...native,
    trace: { ...native.trace, inheritedEventCount: 0, ownEventCount: 2 },
    session: { events: [
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'x'.repeat(2_000) }] } } },
      omitted,
    ] },
  }, 600)
  assert.match(guarded, /output truncated/)
  assert.equal(visitedOmittedEvent, false, 'bounded read does not inspect events after the output budget is exhausted')

  const boundaryText = renderExternalBoundary(external)
  assert.match(boundaryText, /# External subagent agent-2 — External review/)
  assert.match(boundaryText, /- Mode: external/)
  assert.match(boundaryText, /- LLM route: codex\/gpt-6/)
  assert.match(boundaryText, /> Review Y/)
  assert.match(boundaryText, /> External final answer/)
  assert.match(boundaryText, /## Trace\n\nInternal reasoning and tool calls are unavailable/)
  assert.equal(renderRead(external, 10_000), boundaryText)

  const sparse = renderExternalBoundary({
    id: 'c',
    label: null,
    mode: null,
    provider: null,
    status: null,
    input: { prompt: null },
    output: { text: '' },
    trace: { reason: 'external-provider', error: 'provider rejected the run' },
  })
  assert.match(sparse, /# External subagent c\n/)
  assert.match(sparse, /- Mode: external/)
  assert.match(sparse, /_\(prompt not recorded\)_/)
  assert.match(sparse, /_\(no closing message recorded\)_/)
  assert.match(sparse, /Boundary error: provider rejected the run/)
  assert.equal(native.id, nativeChildId)
})

test('renders cycle and duplicate markers and every activation variant', () => {
  for (const reason of ['cycle', 'duplicate']) {
    const blocked = renderRunInline({ id: 'blocked', name: 'blocked', trace: { available: false, reason }, status: 'unavailable' })
    assert.match(blocked, new RegExp(`Trace: unavailable \\(${reason}\\)`))
    assert.match(blocked, /child would repeat or cycle/)
  }

  const multi = renderRunInline({
    id: 'multi', name: 'multi', label: 'Multi', mode: 'continuable', provider: 'spawn', status: 'completed',
    trace: { available: false, reason: 'external-provider' },
    runs: [
      { runId: 'r1', status: 'completed', input: { args: { prompt: 'ONE', model: 'm1' } }, output: { text: 'OUT-ONE' } },
      { runId: 'r2', status: 'error', input: { args: { prompt: 'TWO', model: 'm2' } }, output: { text: 'OUT-TWO' } },
    ],
  })
  assert.match(multi, /activation 1\/2/)
  assert.match(multi, /activation 2\/2/)
  assert.match(multi, /ONE/)
  assert.match(multi, /OUT-TWO/)

  const traced = renderRunInline({
    id: 'traced', name: 'traced', label: null, mode: 'one-shot', provider: 'spawn', status: 'completed',
    trace: { available: true, chatPath: 'subagents/traced.chat.md', rawPath: 'subagents/traced.raw.jsonl' },
    runs: [{
      runId: 'r1', status: 'completed', provider: 'spawn',
      input: { args: { prompt: 'activation prompt' } },
      output: { text: 'activation output' },
    }],
  }, { activation: { runId: 'r1', status: 'completed', provider: 'spawn', input: { args: { prompt: 'activation prompt' } }, output: { text: 'activation output' } } })
  assert.match(traced, /activation prompt/)
  assert.match(traced, /\*\*Trace:\*\* \[chat\]\(subagents\/traced\.chat\.md\) · \[raw\]\(subagents\/traced\.raw\.jsonl\)/)

  const ambiguous = renderExternalBoundary({
    id: 'ambiguous', mode: 'external', provider: 'codex', status: 'completed',
    input: { prompt: 'p', unavailableReason: 'offline-activation-ambiguous' },
    output: { text: 'o' },
    trace: { available: false, reason: 'external-provider' },
  })
  assert.match(ambiguous, /multiple offline settlement notices have no run identifiers/)
})

test('R5: requested models are labelled instead of presented as resolved', () => {
  const text = renderRunInline({
    id: 'c', name: 'c', mode: 'external', provider: 'codex',
    status: 'completed',
    input: { llmProvider: 'openai', model: 'requested-model', modelSource: 'requested' },
    output: { text: '' },
    trace: { available: false, reason: 'external-provider' },
  })
  assert.match(text, /LLM route: openai\/requested-model \(requested\)/)
})
