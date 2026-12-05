import test from 'node:test'
import assert from 'node:assert/strict'
import { createIndexer } from '../lib/indexer.js'
import { resolveConfig } from '../lib/config.js'
import {
  externalChildId,
  nativeChildId,
  parentEvents,
  rootId,
  sessionQuery,
} from './helpers/fixtures.js'

function build(options = {}) {
  const config = resolveConfig({ dataDir: '/tmp/subagent-audit-test' })
  const store = { readAll: async () => options.live ?? [] }
  const indexer = createIndexer({
    getSessionQuery: () => options.sessionQuery ?? sessionQuery(),
    config,
    store,
    logger: { warn() {} },
  })
  return indexer.buildTree(rootId)
}

test('builds a tree with native and external children', async () => {
  const tree = await build()
  assert.equal(tree.children.length, 2)
  assert.deepEqual(tree.counts, { runs: 2, native: 1, external: 1, untraced: 0 })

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
      input: { toolName: 'subagent_codex', toolCallId: 'call-external', args: { prompt: 'Review Y' } },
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
    header: { id: rootId, version: 1, createdAt: 900, cwd: '/work', isSeeded: false },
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
  await assert.rejects(() => build({ sessionQuery: broken }), /cannot read session/)
})
