import test from 'node:test'
import assert from 'node:assert/strict'
import { createIndexer } from '../lib/indexer.js'
import { resolveConfig } from '../lib/config.js'
import { work, sub, sibling } from './helpers/workspace.js'
import {
  externalChildId,
  nativeChildId,
  parentEvents,
  rootId,
  sessionQuery,
} from './helpers/fixtures.js'

const ROOT_READ_FAILURE = 'cannot audit requested session: session is unavailable or not authorized'

function build(options = {}) {
  const config = resolveConfig({ dataDir: '/tmp/subagent-audit-test' })
  const store = { readAll: async () => options.live ?? [] }
  const indexer = createIndexer({
    getSessionQuery: () => options.sessionQuery === null ? null : options.sessionQuery ?? sessionQuery(),
    config,
    store,
    logger: { warn() {} },
  })
  const callerCwd = options.callerCwd === null ? undefined : options.callerCwd ?? work
  return indexer.buildTree(rootId, { callerCwd })
}

test('builds a tree with native and external children', async () => {
  const tree = await build()
  assert.equal(tree.children.length, 2)
  assert.deepEqual(tree.counts, { runs: 2, native: 1, external: 1, untraced: 0, activations: 0 })

  const native = tree.children.find(child => child.id === nativeChildId)
  assert.ok(native)
  assert.equal(native.local, true)
  assert.equal(native.mode, 'one-shot')
  assert.equal(native.provider, 'spawn')
  assert.equal(native.input.llmProvider, 'deepseek')
  assert.equal(native.status, 'completed')
  assert.equal(native.input.prompt, 'Research X')
  assert.equal(native.input.model, 'deepseek-chat')
  assert.equal(native.input.reasoningEffort, 'high')
  assert.equal(native.output.text, 'Final child answer')
  assert.equal(native.output.stopReason, null)
  assert.equal(native.trace.available, true)
  assert.equal(native.trace.eventCount, 7)
  assert.equal(native.toolCall.callId, 'call-native')

  const external = tree.children.find(child => child.id === externalChildId)
  assert.ok(external)
  assert.equal(external.local, false)
  assert.equal(external.mode, 'external')
  assert.equal(external.provider, 'codex')
  assert.equal(external.input.llmProvider, 'codex')
  assert.equal(external.status, 'completed')
  assert.equal(external.input.prompt, 'Review Y')
  assert.equal(external.input.model, 'gpt-6')
  assert.equal(external.output.text, 'External final answer')
  assert.equal(external.output.stopReason, 'completed')
  assert.equal(external.trace.available, false)
  assert.equal(external.trace.reason, 'external-provider')
  assert.equal(external.toolCall.callId, 'call-external')
})

test('live records add exact tool-call correlation and terminal output', async () => {
  const live = [
    {
      v: 1,
      kind: 'start',
      at: 1_500,
      runId: 'run-external',
      childId: externalChildId,
      parentSessionId: rootId,
      provider: 'codex',
      local: false,
      input: { toolName: 'subagent_codex', toolCallId: 'call-external', correlation: 'exact', args: { prompt: 'Review Y' } },
    },
    {
      v: 1,
      kind: 'end',
      at: 1_900,
      runId: 'run-external',
      childId: externalChildId,
      parentSessionId: rootId,
      provider: 'codex',
      local: false,
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Live external answer' }],
    },
  ]
  const tree = await build({ live })
  const external = tree.children.find(child => child.id === externalChildId)
  assert.equal(external.toolCall.confidence, 'exact')
  assert.equal(external.output.source, 'live')
  assert.equal(external.output.text, 'Live external answer')
  assert.equal(external.startedAt, 1_500)
  assert.equal(external.endedAt, 1_900)
})

test('a missing native child session is reported as untraced, not fabricated', async () => {
  const map = new Map()
  map.set(rootId, {
    header: { id: rootId, version: 1, createdAt: 900, cwd: work, isSeeded: false },
    events: parentEvents(),
  })
  const tree = await build({ sessionQuery: sessionQuery(map) })
  const native = tree.children.find(child => child.id === nativeChildId)
  assert.equal(native.trace.available, false)
  assert.equal(native.trace.reason, 'session-unavailable')
  assert.equal(tree.counts.untraced, 1)
})

test('a corrupt root session is a hard error', async () => {
  const broken = {
    async readSession() {
      throw new Error('bad log')
    },
  }
  await assert.rejects(
    () => build({ sessionQuery: broken }),
    error => error.message === ROOT_READ_FAILURE,
  )
})

test('a caller working directory is mandatory so the tree is always scoped', async () => {
  await assert.rejects(() => build({ callerCwd: null }), /caller workspace cannot be resolved/)
  await assert.rejects(() => build({ callerCwd: '' }), /caller workspace cannot be resolved/)
})

test('a missing sessionQuery service is a model-safe hard error', async () => {
  await assert.rejects(
    () => build({ sessionQuery: null }),
    error => error.message === ROOT_READ_FAILURE,
  )
})

test('root failure classes share one public error while operator logs retain causes', async () => {
  const cases = [
    {
      name: 'service unavailable',
      query: null,
      expectedLog: /session log service is unavailable/,
    },
    {
      name: 'session unreadable',
      query: { async readSession() { throw new Error('missing root detail') } },
      expectedLog: /missing root detail/,
    },
    {
      name: 'foreign workspace',
      query: { async readSession() { return { session: { id: rootId, cwd: sibling }, events: [] } } },
      expectedLog: /authorization failed: denied/,
    },
    {
      name: 'unresolved workspace',
      query: { async readSession() { return { session: { id: rootId, cwd: null }, events: [] } } },
      expectedLog: /authorization failed: unknown/,
    },
    {
      name: 'header budget',
      query: {
        async readSession() {
          return { session: { id: rootId, cwd: work, extra: 'x'.repeat(5_000) }, events: [] }
        },
      },
      config: { maxFieldBytes: 4 * 1024 },
      expectedLog: /header exceeds the configured byte limits/,
    },
    {
      name: 'event limit',
      query: {
        async readSession() {
          return { session: { id: rootId, cwd: work }, events: Array.from({ length: 1_001 }, () => ({})) }
        },
      },
      config: { maxEventsPerSession: 1_000 },
      expectedLog: /has 1001 events, limit is 1000/,
    },
  ]

  for (const entry of cases) {
    const warnings = []
    const indexer = createIndexer({
      getSessionQuery: () => entry.query,
      config: resolveConfig({ dataDir: '/tmp/subagent-audit-test', ...entry.config }),
      store: { readAll: async () => [] },
      logger: { warn: message => warnings.push(message) },
    })
    await assert.rejects(
      () => indexer.buildTree(rootId, { callerCwd: work }),
      error => error.message === ROOT_READ_FAILURE,
      entry.name,
    )
    assert.match(warnings.join('\n'), entry.expectedLog, entry.name)
  }
})

test('catalog-free external live runs are content-free while local recovery respects maxDepth', async () => {
  const live = [
    { v: 1, kind: 'start', at: 1_600, runId: 'run-a', childId: 'child-native', parentSessionId: rootId, provider: 'spawn', local: true, input: { toolCallId: 'nope' } },
    { v: 1, kind: 'start', at: 1_700, runId: 'run-b', childId: 'ghost', parentSessionId: rootId, provider: 'codex', local: false },
    { v: 1, kind: 'end', at: 1_800, runId: 'run-b', childId: 'ghost', parentSessionId: rootId, provider: 'codex', local: false, stopReason: 'error' },
    { v: 1, kind: 'start', at: 1_650, runId: 'run-c', childId: 'other-parent-child', parentSessionId: 'someone-else', provider: 'spawn', local: true },
    { kind: 'junk' },
  ]
  const tree = await build({ live })
  assert.equal(tree.children.length, 3, 'catalog children plus the live-only ghost')
  const ghost = tree.children.find(child => child.id === 'ghost')
  assert.equal(ghost.mode, 'external')
  assert.equal(ghost.local, false)
  assert.equal(ghost.status, 'unavailable')
  assert.equal(ghost.provider, null)
  assert.equal(ghost.input.prompt, null)
  assert.equal(ghost.output.source, null)
  assert.equal(ghost.output.text, '')
  assert.equal(ghost.createdAt, null)
  assert.equal(ghost.startedAt, null)
  assert.equal(ghost.endedAt, null)
  assert.equal(ghost.name, null)
  assert.equal(ghost.label, null)
  assert.equal(ghost.trace.reason, 'unconfirmed')
  assert.equal(ghost.runId, null)
  assert.deepEqual(ghost.runs, [])
  assert.ok(!tree.children.some(child => child.id === 'other-parent-child'))
  assert.equal(tree.limits.liveStore.schemaInvalid, 1)
  assert.equal(tree.limits.liveStoreTruncated, true)
  assert.deepEqual(tree.limits.liveStore.reasons, ['schema-invalid'])
  assert.deepEqual(tree.counts, { runs: 3, native: 1, external: 1, untraced: 1, activations: 1 })

  // A live toolCallId that matches nothing falls back to the heuristic match.
  const native = tree.children.find(child => child.id === nativeChildId)
  assert.equal(native.toolCall.callId, 'nope')
  assert.equal(native.toolCall.confidence, 'live-record')
  assert.equal(native.runId, 'run-a')
})

test('nested children are read recursively and stop at maxDepth', async () => {
  const map = sessionQuery().readSession && new Map()
  const base = await import('./helpers/fixtures.js')
  const nativeEvents = base.nativeChildEvents()
  const nestedEvents = [
    ...nativeEvents,
    { seq: 8, time: 1_080, type: 'tool/call', data: { callId: 'call-deep', name: 'subagent', arguments: JSON.stringify({ prompt: 'Deep work', description: 'Deep' }) } },
    { seq: 9, time: 1_090, type: 'subagent/catalog', data: { version: 3, childId: 'deep-child', childCreatedAt: 1_090, mode: 'one-shot', label: 'Deep', name: 'agent-3' } },
  ]
  map.set(rootId, { header: { id: rootId, version: 1, createdAt: 900, cwd: work }, events: base.parentEvents() })
  map.set(nativeChildId, { header: { id: nativeChildId, version: 1, createdAt: 1_020, cwd: work }, events: nestedEvents })
  map.set('deep-child', { header: { id: 'deep-child', version: 1, createdAt: 1_100, cwd: work }, events: [{ seq: 1, time: 1_100, type: 'turn/end', data: { reason: { kind: 'max-tokens' } } }] })
  const query = {
    async readSession(id) {
      const entry = map.get(id)
      if (entry === undefined) throw new Error('missing')
      return { session: entry.header, events: entry.events }
    },
  }
  const tree = await build({ sessionQuery: query })
  const native = tree.children.find(child => child.id === nativeChildId)
  assert.equal(native.children.length, 1)
  assert.equal(native.children[0].id, 'deep-child')
  assert.equal(native.children[0].depth, 1)
  assert.equal(native.children[0].status, 'max-tokens')
  assert.equal(native.children[0].output.text, '')
  assert.equal(native.children[0].input.prompt, 'Deep work')
  assert.equal(native.children[0].endedAt, 1_100)
  assert.deepEqual(tree.counts, { runs: 3, native: 2, external: 1, untraced: 0, activations: 0 })

  const shallow = await build({ sessionQuery: query, maxDepth: 1 }).catch(() => null)
  void shallow
  const config = resolveConfig({ dataDir: '/tmp/subagent-audit-test', maxDepth: 1 })
  const indexer = createIndexer({ getSessionQuery: () => query, config, store: { readAll: async () => [] }, logger: { warn() {} } })
  const limited = await indexer.buildTree(rootId, { callerCwd: work, maxDepth: 64 })
  assert.equal(limited.children.find(child => child.id === nativeChildId).children.length, 0, 'config maxDepth caps recursion')
  assert.equal(limited.limits.depthTruncated, true)
  assert.deepEqual(limited.counts, { runs: 2, native: 1, external: 1, untraced: 0, activations: 0 })
})

test('terminal statuses derive from the last turn/end of the child', async () => {
  const reasons = { aborted: 'aborted', interrupted: 'aborted', blocked: 'refusal', error: 'error', 'max-tokens': 'max-tokens', forked: 'completed', weird: 'unknown', completed: 'completed' }
  for (const [kind, expected] of Object.entries(reasons)) {
    const map = new Map()
    map.set(rootId, { header: { id: rootId, version: 1, createdAt: 900, cwd: work }, events: [
      { seq: 1, time: 1, type: 'subagent/catalog', data: { childId: 'c', mode: 'one-shot' } },
    ] })
    map.set('c', { header: { id: 'c', version: 1, createdAt: 1, cwd: work }, events: [
      { seq: 1, time: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'partial' }] } } },
      { seq: 2, time: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { seq: 3, time: 3, type: 'turn/end', data: { turn: 2, reason: { kind } } },
    ] })
    const tree = await build({ sessionQuery: { async readSession(id) { const e = map.get(id); if (!e) throw new Error('x'); return { session: e.header, events: e.events } } } })
    assert.equal(tree.children[0].status, expected, kind)
    assert.equal(tree.children[0].output.source, 'session')
    assert.equal(tree.children[0].output.stopReason, null)
    assert.equal(tree.children[0].endedAt, 3)
  }
  const running = await build({ live: [{ v: 1, kind: 'start', at: 1, childId: nativeChildId, parentSessionId: rootId, local: true, input: null }], sessionQuery: sessionQuery(new Map([[rootId, { header: { id: rootId, cwd: work }, events: [{ seq: 1, type: 'subagent/catalog', data: { childId: nativeChildId, mode: 'one-shot' } }] }]])) })
  assert.equal(running.children[0].status, 'unavailable', 'an unconfirmed local live-only child fails closed')
  assert.equal(running.children[0].output.stopReason, null)
  assert.equal(running.children[0].input.provider, null)
})

test('provider, route and label sources follow the documented precedence', async () => {
  const map = new Map()
  map.set(rootId, { header: { id: rootId, version: 1, createdAt: 900, cwd: work }, events: [
    { seq: 1, time: 1, type: 'tool/call', data: { callId: 'c1', name: 'subagent_codex', arguments: JSON.stringify({ prompt: 'P1', provider: 'openai', reasoningEffort: 'low', agentPreset: 'reviewer', cwd: sub, description: 'D1' }) } },
    { seq: 2, time: 2, type: 'subagent/catalog', data: { childId: 'c1', mode: 'unknown', childCreatedAt: 2 } },
    { seq: 3, time: 3, type: 'tool/call', data: { callId: 'c2', name: 'subagent', arguments: 'not json' } },
    { seq: 4, time: 4, type: 'subagent/catalog', data: { childId: 'c2', mode: 'one-shot', childCreatedAt: 4, label: 'Fallback label' } },
    { seq: 5, time: 5, type: 'tool/call', data: { callId: 'c3', name: 'subagent_spawn', arguments: JSON.stringify({ prompt: 'P3', model: 'm3', name: 'named-3' }) } },
    { seq: 6, time: 6, type: 'subagent/catalog', data: { childId: 'c3', mode: 'one-shot', childCreatedAt: 6, name: 'named-3' } },
  ] })
  map.set('c1', { header: { id: 'c1', version: 1, createdAt: 2, cwd: sub, agentPreset: 'header-preset' }, events: [
    { seq: 1, time: 2, type: 'subagent/descriptor', data: { provider: 'spawn', mode: 'one-shot', label: 'Descriptor label', agentProvider: 'deepseek', agentModel: 'deepseek-chat' } },
  ] })
  map.set('c2', { header: { id: 'c2', version: 1, createdAt: 4, cwd: work }, events: [
    { seq: 1, time: 4, type: 'user/message', data: { content: [{ type: 'text', text: 'First prompt' }], source: { kind: 'user' } }, surfaceOp: 'append' },
    { seq: 2, time: 5, type: 'user/message', data: { content: [{ type: 'text', text: 'Second prompt' }], source: { kind: 'user' } }, surfaceOp: 'replace' },
    { seq: 3, time: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Last answer' }] } }, surfaceOp: 'append' },
  ] })
  map.set('c3', { header: { id: 'c3', version: 1, createdAt: 6, cwd: work }, events: [] })
  const live = [
    { v: 1, kind: 'start', at: 10, runId: 'run-3', childId: 'c3', parentSessionId: rootId, provider: 'live-provider', local: true, input: { toolCallId: 'c3', correlation: 'exact' } },
    { v: 1, kind: 'end', at: 20, runId: 'run-3', childId: 'c3', parentSessionId: rootId, provider: 'live-provider', local: true, stopReason: 'completed', output: [{ type: 'text', text: 'Live answer' }] },
  ]
  const tree = await build({ sessionQuery: { async readSession(id) { const e = map.get(id); if (!e) throw new Error('x'); return { session: e.header, events: e.events } } }, live })
  const [c1, c2, c3] = tree.children

  assert.equal(c1.provider, 'spawn')
  assert.equal(c1.providerSource, 'descriptor')
  assert.equal(c1.input.provider, 'spawn')
  assert.equal(c1.input.requestedProvider, 'openai')
  assert.equal(c1.input.llmProvider, 'deepseek')
  assert.equal(c1.input.llmProviderSource, 'descriptor')
  assert.equal(c1.input.model, 'deepseek-chat')
  assert.equal(c1.input.reasoningEffort, 'low')
  assert.equal(c1.input.cwd, sub)
  assert.equal(c1.input.agentPreset, 'reviewer')
  assert.equal(c1.input.description, 'D1', 'the tool-call description wins over the descriptor label')
  assert.equal(c1.label, 'D1')
  assert.equal(c1.mode, 'unknown', 'a catalog mode is never rewritten by the descriptor')
  assert.equal(c1.name, null)
  assert.equal(c1.toolCall.confidence, 'heuristic')
  assert.equal(c1.status, 'unknown')

  assert.deepEqual(c2.toolCall.args, {}, 'invalid argument JSON is kept as an empty object')
  assert.equal(c2.input.prompt, 'First prompt')
  assert.equal(c2.output.text, 'Last answer')
  assert.equal(c2.label, 'Fallback label')
  assert.equal(c2.input.description, 'Fallback label')
  assert.equal(c2.provider, 'subagent', 'the plain subagent tool infers its own name')
  assert.equal(c2.providerSource, 'tool-name-inferred')
  assert.equal(c2.input.llmProviderSource, null)
  assert.equal(c2.input.agentPreset, null)
  assert.equal(c2.local, true)
  assert.equal(c2.createdAt, 4)
  assert.equal(c2.startedAt, 4)
  assert.equal(c2.endedAt, 6)

  assert.equal(c3.provider, 'live-provider')
  assert.equal(c3.providerSource, 'live')
  assert.equal(c3.toolCall.confidence, 'exact')
  assert.equal(c3.output.source, 'live')
  assert.equal(c3.output.text, 'Live answer')
  assert.equal(c3.status, 'completed')
  assert.equal(c3.input.prompt, 'P3')
  assert.equal(c3.input.llmProvider, null)
  assert.equal(c3.input.model, 'm3')
  assert.equal(c3.input.name, 'named-3')
  assert.equal(c3.endedAt, 20)
  assert.equal(c3.trace.eventCount, 0)
  assert.equal(c3.trace.ownEventCount, 0)
})

test('a settlement without the closing marker falls back to its text blocks', async () => {
  const map = new Map()
  map.set(rootId, { header: { id: rootId, version: 1, createdAt: 900, cwd: work }, events: [
    { seq: 1, time: 1, type: 'subagent/catalog', data: { childId: 'c', mode: 'external' } },
    { seq: 2, time: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'Only text' }], source: { kind: 'subagent-settled', stopReason: 'aborted', senderSessionId: 'c' } }, surfaceOp: 'append' },
  ] })
  const tree = await build({ sessionQuery: { async readSession(id) { const e = map.get(id); return { session: e.header, events: e.events } } } })
  assert.equal(tree.children[0].output.source, 'settlement')
  assert.equal(tree.children[0].output.text, 'Only text')
  assert.equal(tree.children[0].status, 'aborted')
  assert.equal(tree.children[0].endedAt, 2)
  assert.equal(tree.title, null)
  assert.equal(tree.createdAt, 900)
  assert.equal(tree.cwd, work)
})

test('sessions in a subfolder of the caller workspace are in scope, siblings are not', async () => {
  const map = new Map()
  map.set(rootId, { header: { id: rootId, version: 1, createdAt: 900, cwd: work }, events: [
    { seq: 1, time: 1, type: 'subagent/catalog', data: { childId: 'sub', mode: 'one-shot' } },
    { seq: 2, time: 2, type: 'subagent/catalog', data: { childId: 'sib', mode: 'one-shot' } },
  ] })
  map.set('sub', { header: { id: 'sub', version: 1, createdAt: 1, cwd: sub }, events: [] })
  map.set('sib', { header: { id: 'sib', version: 1, createdAt: 2, cwd: sibling }, events: [] })
  const tree = await build({ sessionQuery: { async readSession(id) { const e = map.get(id); return { session: e.header, events: e.events } } } })
  const subNode = tree.children.find(c => c.id === 'sub')
  assert.equal(subNode.trace.available, true)
  assert.equal(subNode.endedAt, null, 'no timed event and no live record means no end time')
  const sib = tree.children.find(c => c.id === 'sib')
  assert.equal(sib.trace.available, false)
  assert.equal(sib.trace.reason, 'unauthorized')
  assert.deepEqual(tree.counts, { runs: 2, native: 1, external: 0, untraced: 1, activations: 0 })
})

test('R3: inherited catalog events do not create children, own nested rows do', async () => {
  const inheritedCatalog = { seq: 1, time: 1, type: 'subagent/catalog', data: { childId: 'first', mode: 'one-shot', name: 'agent-first' } }
  const map = new Map([
    [rootId, {
      header: { id: rootId, version: 1, cwd: work },
      events: [
        inheritedCatalog,
        { seq: 2, time: 2, type: 'subagent/catalog', data: { childId: 'forked', mode: 'one-shot', name: 'agent-fork', childCreatedAt: 2 } },
      ],
    }],
    ['first', { header: { id: 'first', version: 1, cwd: work, parentSession: rootId }, events: [] }],
    ['forked', {
      inheritedEventCount: 2,
      header: { id: 'forked', version: 1, cwd: work, parentSession: rootId },
      events: [
        inheritedCatalog,
        { seq: 2, time: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'inherited answer' }] } }, surfaceOp: 'append' },
        { seq: 3, time: 3, type: 'subagent/descriptor', data: { version: 3, provider: 'fork', mode: 'one-shot', label: 'fork' } },
        { seq: 4, time: 4, type: 'subagent/catalog', data: { childId: 'nested', mode: 'one-shot', name: 'agent-nested', childCreatedAt: 4 } },
      ],
    }],
    ['nested', { header: { id: 'nested', version: 1, cwd: work, parentSession: 'forked' }, events: [] }],
  ])
  const query = {
    async readSession(id) {
      const entry = map.get(id)
      if (entry === undefined) throw new Error('missing')
      return { session: entry.header, inheritedEventCount: entry.inheritedEventCount ?? 0, events: entry.events }
    },
  }
  const tree = await build({ sessionQuery: query })
  const forked = tree.children.find(child => child.id === 'forked')
  assert.equal(tree.children.length, 2)
  assert.equal(forked.parentId, rootId)
  assert.equal(forked.children.length, 1, 'only the own nested catalog row is a child')
  assert.equal(forked.children[0].id, 'nested')
  assert.equal(forked.children[0].parentId, 'forked')
})

test('R3: a cycle is not traversed and duplicate catalog rows collapse', async () => {
  const map = new Map([
    [rootId, {
      header: { id: rootId, version: 1, cwd: work },
      events: [
        { seq: 1, time: 1, type: 'subagent/catalog', data: { childId: 'a', mode: 'one-shot', name: 'agent-a' } },
        { seq: 2, time: 2, type: 'subagent/catalog', data: { childId: 'a', mode: 'one-shot', name: 'agent-a' } },
      ],
    }],
    ['a', {
      header: { id: 'a', version: 1, cwd: work, parentSession: rootId },
      events: [
        { seq: 1, time: 1, type: 'subagent/catalog', data: { childId: rootId, mode: 'one-shot', name: 'root-again' } },
      ],
    }],
  ])
  const query = {
    async readSession(id) {
      const entry = map.get(id)
      if (entry === undefined) throw new Error('missing')
      return { session: entry.header, events: entry.events }
    },
  }
  const tree = await build({ sessionQuery: query })
  assert.equal(tree.children.length, 1)
  assert.equal(tree.children[0].id, 'a')
  assert.equal(tree.children[0].children.length, 1)
  assert.equal(tree.children[0].children[0].id, rootId)
  assert.equal(tree.children[0].children[0].trace.reason, 'cycle')
  assert.equal(tree.children[0].children[0].children.length, 0)
})

test('R5: catalog-free external input and output remain unavailable', async () => {
  const live = [
    {
      v: 1, kind: 'start', at: 100, runId: 'r1', childId: 'ghost', parentSessionId: rootId,
      provider: 'codex', local: false,
      input: {
        toolName: 'subagent_codex',
        toolCallId: 'call-ghost',
        args: { prompt: 'Live prompt', model: 'requested-model', provider: 'openai', reasoning_effort: 'high' },
      },
    },
    {
      v: 1, kind: 'end', at: 200, runId: 'r1', childId: 'ghost', parentSessionId: rootId,
      provider: 'codex', local: false, stopReason: 'completed',
      output: [{ type: 'text', text: 'Live output' }],
    },
  ]
  const tree = await build({ live })
  const ghost = tree.children.find(child => child.id === 'ghost')
  assert.equal(ghost.status, 'unavailable')
  assert.equal(ghost.trace.reason, 'unconfirmed')
  assert.equal(ghost.provider, null)
  assert.equal(ghost.input.prompt, null)
  assert.equal(ghost.input.model, null)
  assert.equal(ghost.input.llmProvider, null)
  assert.equal(ghost.toolCall, null)
  assert.equal(ghost.output.text, '')
  assert.deepEqual(ghost.runs, [])
})

test('R7: a second activation of one child does not inherit the first run result', async () => {
  const live = [
    { v: 1, kind: 'start', at: 100, runId: 'run-1', childId: nativeChildId, parentSessionId: rootId, provider: 'spawn', local: true, input: { args: { prompt: 'First' } } },
    { v: 1, kind: 'end', at: 200, runId: 'run-1', childId: nativeChildId, parentSessionId: rootId, provider: 'spawn', local: true, stopReason: 'completed', output: [{ type: 'text', text: 'First result' }] },
    { v: 1, kind: 'start', at: 300, runId: 'run-2', childId: nativeChildId, parentSessionId: rootId, provider: 'spawn', local: true, input: { args: { prompt: 'Second' } } },
  ]
  const tree = await build({ live })
  const native = tree.children.find(child => child.id === nativeChildId)
  assert.equal(native.runs.length, 2)
  assert.equal(native.runId, 'run-2')
  assert.equal(native.status, 'running')
  assert.equal(native.output.text, '', 'the first run result is not the second run output')
  assert.equal(native.runs[0].output.text, 'First result')
  assert.equal(native.runs[1].output.text, '')
  assert.equal(native.input.prompt, 'Second')
  assert.equal(native.counts ?? tree.counts.activations, 2)
})

test('R9: session, event and cancellation limits fail closed', async () => {
  const config = resolveConfig({ dataDir: '/tmp/subagent-audit-test', maxSessions: 1, maxEventsPerSession: 2 })
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  const native = tree.children.find(child => child.id === nativeChildId)
  assert.equal(native.trace.available, false)
  assert.equal(native.trace.reason, 'limit-exceeded')

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => indexer.buildTree(rootId, { callerCwd: work, signal: controller.signal }),
    error => error.name === 'AbortError',
  )
})

test('session byte and field budgets reject oversized child snapshots before parsing', async () => {
  const map = new Map([
    [rootId, {
      header: { id: rootId, cwd: work },
      events: [
        { type: 'subagent/catalog', data: { childId: 'field-child', mode: 'one-shot' } },
        { type: 'subagent/catalog', data: { childId: 'session-child', mode: 'one-shot' } },
      ],
    }],
    ['field-child', {
      header: { id: 'field-child', cwd: work },
      events: [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'x'.repeat(5_000) }] } } }],
    }],
    ['session-child', {
      header: { id: 'session-child', cwd: work },
      events: [{
        type: 'assistant/message',
        data: { message: { content: Array.from({ length: 20 }, () => ({ type: 'text', text: 'y'.repeat(4_000) })) } },
      }],
    }],
  ])
  const config = resolveConfig({
    dataDir: '/tmp/subagent-audit-test',
    maxFieldBytes: 4 * 1024,
    maxSessionBytes: 64 * 1024,
  })
  const indexer = createIndexer({
    getSessionQuery: () => ({
      async readSession(id) {
        const entry = map.get(id)
        if (entry === undefined) throw new Error('missing')
        return { session: entry.header, events: entry.events }
      },
    }),
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  assert.deepEqual(tree.children.map(child => child.trace.reason), ['limit-exceeded', 'limit-exceeded'])
  assert.ok(tree.limits.sessionBytes < config.maxTotalSessionBytes, 'rejected snapshots are not retained in the aggregate budget')
})

test('tree-wide session bytes stop retaining otherwise valid child snapshots', async () => {
  const childIds = ['aggregate-a', 'aggregate-b', 'aggregate-c']
  const map = new Map([[rootId, {
    header: { id: rootId, cwd: work },
    events: childIds.map(childId => ({ type: 'subagent/catalog', data: { childId, mode: 'one-shot' } })),
  }]])
  for (const childId of childIds) {
    map.set(childId, {
      header: { id: childId, cwd: work },
      events: [{
        type: 'assistant/message',
        data: { message: { content: Array.from({ length: 30 }, () => ({ type: 'text', text: 'z'.repeat(4_000) })) } },
      }],
    })
  }
  const config = resolveConfig({
    dataDir: '/tmp/subagent-audit-test',
    maxFieldBytes: 4 * 1024,
    maxSessionBytes: 128 * 1024,
    maxTotalSessionBytes: 256 * 1024,
  })
  const indexer = createIndexer({
    getSessionQuery: () => ({ async readSession(id) { const entry = map.get(id); return { session: entry.header, events: entry.events } } }),
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  assert.deepEqual(tree.children.map(child => child.trace.available), [true, true, false])
  assert.equal(tree.children[2].trace.reason, 'limit-exceeded')
  assert.ok(tree.limits.sessionBytes <= config.maxTotalSessionBytes)
})

test('R9: a truncated live store is visible in root limits and rendering', async () => {
  const config = resolveConfig({ dataDir: '/tmp/subagent-audit-test' })
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config,
    store: {
      async read() {
        return { records: [], corrupt: 0, truncated: true, bytesRead: 10, reasons: ['bytes'] }
      },
    },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  assert.equal(tree.limits.liveStoreTruncated, true)
  const { renderTree } = await import('../lib/render.js')
  assert.match(renderTree(tree), /Live store is incomplete \(bytes\)/)
})

test('R9: cancellation after a session read is observed before traversal continues', async () => {
  const controller = new AbortController()
  const config = resolveConfig({ dataDir: '/tmp/subagent-audit-test' })
  const indexer = createIndexer({
    getSessionQuery: () => ({
      async readSession(id) {
        if (id === rootId) controller.abort()
        const entry = sessionQuery().readSession(id)
        return entry
      },
    }),
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  await assert.rejects(
    () => indexer.buildTree(rootId, { callerCwd: work, signal: controller.signal }),
    error => error.name === 'AbortError',
  )
})

test('R7: end-only and repeated starts are retained as separate run history', async () => {
  const { groupLive } = await import('../lib/indexer.js')
  const records = [
    { v: 1, kind: 'end', at: 10, runId: 'end-only', childId: 'c', parentSessionId: 'p', stopReason: 'error', output: [] },
    { v: 1, kind: 'start', at: 20, runId: 'r', childId: 'c', parentSessionId: 'p', local: true },
    { v: 1, kind: 'start', at: 30, runId: 'r', childId: 'c', parentSessionId: 'p', local: true },
    { v: 1, kind: 'end', at: 40, runId: 'r', childId: 'c', parentSessionId: 'p', stopReason: 'completed', output: [{ type: 'text', text: 'second' }] },
  ]
  const entry = groupLive(records).get('c')
  assert.equal(entry.runs.length, 3)
  assert.ok(entry.runs.some(run => run.runId === 'end-only' && run.start === null && run.end !== null))
  assert.equal(entry.runs.filter(run => run.runId === 'r').length, 2)
  const withEnd = entry.runs.filter(run => run.runId === 'r' && run.end !== null)
  assert.equal(withEnd.length, 1)
})

test('R16: a live-only native child keeps its own nested children', async () => {
  const map = new Map([
    [rootId, { header: { id: rootId, version: 1, cwd: work }, events: [] }],
    ['live-native', {
      header: { id: 'live-native', version: 1, cwd: work, parentSession: rootId },
      events: [
        { seq: 1, time: 1, type: 'subagent/catalog', data: { childId: 'nested', mode: 'one-shot', name: 'agent-nested' } },
      ],
    }],
    ['nested', { header: { id: 'nested', version: 1, cwd: work, parentSession: 'live-native' }, events: [] }],
  ])
  const query = {
    async readSession(id) {
      const entry = map.get(id)
      if (entry === undefined) throw new Error('missing')
      return { session: entry.header, events: entry.events }
    },
  }
  const live = [{
    v: 1, kind: 'start', at: 100, runId: 'r1', childId: 'live-native', parentSessionId: rootId,
    provider: 'spawn', local: true, input: { toolName: 'subagent', toolCallId: 'c1', args: { prompt: 'live' } },
  }]
  const tree = await build({ live, sessionQuery: query })
  const child = tree.children.find(node => node.id === 'live-native')
  assert.equal(child.children.length, 1)
  assert.equal(child.children[0].id, 'nested')
  assert.equal(child.children[0].parentId, 'live-native')
  assert.equal(tree.counts.runs, 2)
})

test('R19: maxRuns bounds generated nodes and marks truncation', async () => {
  const map = new Map([
    [rootId, { header: { id: rootId, cwd: work }, events: [
      { seq: 1, time: 1, type: 'subagent/catalog', data: { childId: 'a', mode: 'external' } },
      { seq: 2, time: 2, type: 'subagent/catalog', data: { childId: 'b', mode: 'external' } },
    ] }],
  ])
  const query = { async readSession(id) { const e = map.get(id); if (e === undefined) throw new Error('missing'); return { session: e.header, events: e.events } } }
  const config = resolveConfig({ dataDir: '/example/state', maxRuns: 1 })
  const indexer = createIndexer({ getSessionQuery: () => query, config, store: { readAll: async () => [] }, logger: { warn() {} } })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  assert.equal(tree.children.length, 1)
  assert.equal(tree.limits.runsTruncated, true)
  const { renderTree } = await import('../lib/render.js')
  assert.match(renderTree(tree), /Run limit reached/)
})

test('catalog correlation has a tree-wide budget and reports omitted links', async () => {
  const map = new Map([
    [rootId, { header: { id: rootId, cwd: work }, events: [
      { seq: 1, time: 1, type: 'tool/call', data: { callId: 'call-a', name: 'subagent', arguments: '{}' } },
      { seq: 2, time: 2, type: 'tool/call', data: { callId: 'call-b', name: 'subagent', arguments: '{}' } },
      { seq: 3, time: 3, type: 'subagent/catalog', data: { childId: 'a', mode: 'external' } },
      { seq: 4, time: 4, type: 'subagent/catalog', data: { childId: 'b', mode: 'external' } },
    ] }],
  ])
  const query = { async readSession(id) { const e = map.get(id); if (e === undefined) throw new Error('missing'); return { session: e.header, events: e.events } } }
  const config = resolveConfig({ dataDir: '/example/state', maxCorrelationComparisons: 1 })
  const indexer = createIndexer({ getSessionQuery: () => query, config, store: { readAll: async () => [] }, logger: { warn() {} } })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  assert.equal(tree.limits.maxCorrelationComparisons, 1)
  assert.equal(tree.limits.correlationComparisons, 1)
  assert.equal(tree.limits.correlationTruncated, true)
  assert.equal(tree.children[0].toolCall, null, 'a partially scored catalog is not linked')
  const { renderTree } = await import('../lib/render.js')
  assert.match(renderTree(tree), /Correlation limit reached; some delegation links are omitted/)
})

test('R19: a degraded live store is visible to the model and manifest limits', async () => {
  const config = resolveConfig({ dataDir: '/example/state' })
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config,
    store: {
      async read() {
        return { records: [], corrupt: 0, truncated: true, bytesRead: 0, reasons: ['degraded'], degraded: { reason: 'store-full', at: 1 } }
      },
    },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  assert.equal(tree.limits.liveStoreDegraded.reason, 'store-full')
  const { renderTree } = await import('../lib/render.js')
  assert.match(renderTree(tree), /Live store is degraded: store-full/)
})

test('option maxDepth zero reports truncation before traversing children', async () => {
  const config = resolveConfig({ dataDir: '/example/state' })
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work, maxDepth: 0 })
  assert.deepEqual(tree.children, [])
  assert.equal(tree.limits.depthTruncated, true)
})

test('a failing live store is surfaced as read-failed instead of a complete audit', async () => {
  const warnings = []
  const config = resolveConfig({ dataDir: '/example/state' })
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config,
    store: { async read() { throw new Error('store read exploded') } },
    logger: { warn: message => warnings.push(message) },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  assert.equal(tree.limits.liveStoreTruncated, true)
  assert.deepEqual(tree.limits.liveStore.reasons, ['read-failed'])
  assert.deepEqual(tree.limits.liveStoreDegraded, { reason: 'read-failed', at: null })
  assert.ok(warnings.some(message => /cannot read the live store: store read exploded/.test(message)))
})
