import test from 'node:test'
import assert from 'node:assert/strict'
import { createIndexer } from '../lib/indexer.js'
import { resolveConfig } from '../lib/config.js'
import { enrichParentEvents, serializeRun } from '../lib/export.js'
import { renderParentMarkdown, renderRead } from '../lib/render.js'
import { work } from './helpers/workspace.js'

const rootId = 'root-activation'
const childId = 'child-activation'

/** @param {number} seq @param {string} type @param {Record<string, any>} data @param {Record<string, any>} [extra] */
function ev(seq, type, data, extra = {}) {
  return { seq, time: 1_000 + seq * 10, type, data, ...extra }
}

function settlement(seq, stopReason, text, time) {
  return ev(seq, 'user/message', {
    role: 'user',
    content: [
      { type: 'text', text: 'Background subagent finished.' },
      { type: 'text', text: 'Its closing message:' },
      { type: 'text', text },
    ],
    source: { kind: 'subagent-settled', senderSessionId: childId, stopReason, summary: 'finished' },
  }, { surfaceOp: 'append', time })
}

async function buildOffline(rootEvents) {
  const sessionQuery = {
    async readSession(id) {
      if (id === rootId) {
        return { session: { id: rootId, version: 1, createdAt: 1, cwd: work }, inheritedEventCount: 0, events: rootEvents }
      }
      if (id === childId) {
        return { session: { id: childId, version: 1, createdAt: 1_020, cwd: work }, inheritedEventCount: 0, events: [] }
      }
      throw new Error('missing')
    },
  }
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery,
    config: resolveConfig({ dataDir: '/example/state' }),
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  return indexer.buildTree(rootId, { callerCwd: work })
}

test('offline continuations do not combine an earlier call with a later settlement', async () => {
  const rootEvents = [
    ev(1, 'tool/call', {
      callId: 'call-1',
      name: 'subagent',
      arguments: JSON.stringify({ prompt: 'PROMPT-ONE', description: 'One' }),
    }),
    ev(2, 'subagent/catalog', { childId, mode: 'continuable', label: 'One', name: 'agent-x', childCreatedAt: 1_020 }),
    settlement(3, 'completed', 'OUTPUT-ONE', 1_200),
    ev(4, 'tool/call', {
      callId: 'call-2',
      name: 'subagent',
      arguments: JSON.stringify({ prompt: 'PROMPT-TWO', name: 'agent-x' }),
    }),
    settlement(5, 'error', 'OUTPUT-TWO', 1_400),
  ]
  const tree = await buildOffline(rootEvents)
  const node = tree.children[0]

  assert.equal(node.toolCall, null)
  assert.equal(node.input.prompt, null)
  assert.equal(node.input.source, null)
  assert.equal(node.input.unavailableReason, 'offline-activation-ambiguous')
  assert.equal(node.output.text, '')
  assert.equal(node.output.source, null)
  assert.equal(node.output.diagnostic, 'offline-activation-ambiguous')
  assert.equal(node.status, 'unknown')
  assert.equal(node.endedAt, null)
  assert.deepEqual(node.runs, [])

  const serialized = JSON.stringify(serializeRun(node))
  assert.ok(!serialized.includes('PROMPT-ONE'))
  assert.ok(!serialized.includes('PROMPT-TWO'))
  assert.ok(!serialized.includes('OUTPUT-ONE'))
  assert.ok(!serialized.includes('OUTPUT-TWO'))

  const enriched = enrichParentEvents(rootEvents, [node])
  const calls = enriched.filter(event => event.type === 'tool/call')
  assert.equal(calls[0].audit, undefined)
  assert.equal(calls[1].audit, undefined)
  const settlements = enriched.filter(event => event.data?.source?.kind === 'subagent-settled')
  assert.equal(settlements[0].audit.runId, null)
  assert.equal(settlements[1].audit.runId, null)
  assert.equal(settlements[0].audit.uncertainty, 'settlement-run-unresolved')
  assert.equal(settlements[1].audit.uncertainty, 'settlement-run-unresolved')
  assert.match(JSON.stringify(enriched), /OUTPUT-ONE/)
  assert.match(JSON.stringify(enriched), /OUTPUT-TWO/)

  const markdown = renderParentMarkdown(tree, [node], { maxBlock: 0 })
  assert.match(markdown, /multiple offline settlement notices have no run identifiers/)
  assert.doesNotMatch(markdown, /\*\*Input\*\*\n\n> PROMPT-ONE/)
  assert.doesNotMatch(markdown, /\*\*Output\*\*\n\n> OUTPUT-TWO/)
  assert.match(renderRead(node, 100_000), /multiple offline settlement notices have no run identifiers/)
})

test('a single offline activation still renders its durable boundary', async () => {
  const rootEvents = [
    ev(1, 'tool/call', {
      callId: 'call-1',
      name: 'subagent',
      arguments: JSON.stringify({ prompt: 'ONLY-PROMPT', description: 'One' }),
    }),
    ev(2, 'subagent/catalog', { childId, mode: 'continuable', label: 'One', name: 'agent-x', childCreatedAt: 1_020 }),
    settlement(3, 'completed', 'ONLY-OUTPUT', 1_200),
  ]
  const tree = await buildOffline(rootEvents)
  const node = tree.children[0]

  assert.equal(node.toolCall.callId, 'call-1')
  assert.equal(node.input.prompt, 'ONLY-PROMPT')
  assert.equal(node.input.source, 'tool-call')
  assert.equal(node.input.unavailableReason, null)
  assert.equal(node.output.text, 'ONLY-OUTPUT')
  assert.equal(node.output.source, 'settlement')
  assert.equal(node.status, 'completed')
  assert.equal(node.endedAt, 1_200)
  const markdown = renderParentMarkdown(tree, [node], { maxBlock: 0 })
  assert.match(markdown, /\*\*Input\*\*\n\n> ONLY-PROMPT/)
  assert.match(markdown, /\*\*Output\*\*\n\n> ONLY-OUTPUT/)
  assert.doesNotMatch(markdown, /multiple offline settlement notices/)
})

test('R14/R18: two activations keep separate input, output, settlement and enrichment', async () => {
  const rootEvents = [
    ev(1, 'tool/call', {
      callId: 'call-1',
      name: 'subagent_codex',
      arguments: JSON.stringify({ prompt: 'PROMPT-ONE', description: 'One', provider: 'codex', model: 'm1' }),
    }),
    ev(2, 'subagent/catalog', { childId, mode: 'external', label: 'One', name: 'agent-x', childCreatedAt: 1_020 }),
    settlement(3, 'completed', 'OUTPUT-ONE', 1_200),
    ev(4, 'tool/call', {
      callId: 'call-2',
      name: 'subagent_codex',
      arguments: JSON.stringify({ prompt: 'PROMPT-TWO', description: 'Two', provider: 'codex', model: 'm2' }),
    }),
    settlement(5, 'error', 'OUTPUT-TWO', 1_400),
  ]
  const live = [
    { v: 1, kind: 'start', at: 1_100, runId: 'run-1', childId, parentSessionId: rootId, provider: 'codex', local: false, input: { toolName: 'subagent_codex', toolCallId: 'call-1', correlation: 'exact', args: { prompt: 'PROMPT-ONE', model: 'model-one' } } },
    { v: 1, kind: 'end', at: 1_150, runId: 'run-1', childId, parentSessionId: rootId, provider: 'codex', local: false, stopReason: 'completed', output: [{ type: 'text', text: 'OUTPUT-ONE' }] },
    { v: 1, kind: 'start', at: 1_300, runId: 'run-2', childId, parentSessionId: rootId, provider: 'codex', local: false, input: { toolName: 'subagent_codex', toolCallId: 'call-2', correlation: 'exact', args: { prompt: 'PROMPT-TWO', model: 'model-two' } } },
    { v: 1, kind: 'end', at: 1_350, runId: 'run-2', childId, parentSessionId: rootId, provider: 'codex', local: false, stopReason: 'error', output: [{ type: 'text', text: 'OUTPUT-TWO' }] },
  ]
  const sessionQuery = {
    async readSession(id) {
      if (id !== rootId) throw new Error('missing')
      return { session: { id: rootId, version: 1, createdAt: 1, cwd: work }, inheritedEventCount: 0, events: rootEvents }
    },
  }
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery,
    config: resolveConfig({ dataDir: '/example/state' }),
    store: { readAll: async () => live },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  const node = tree.children[0]

  assert.equal(node.runs.length, 2)
  assert.equal(node.runs[0].input.args.prompt, 'PROMPT-ONE')
  assert.equal(node.runs[0].output.text, 'OUTPUT-ONE')
  assert.equal(node.runs[0].output.stopReason, 'completed')
  assert.equal(node.runs[1].input.args.prompt, 'PROMPT-TWO')
  assert.equal(node.runs[1].output.text, 'OUTPUT-TWO')
  assert.equal(node.runs[1].output.stopReason, 'error')
  assert.equal(node.input.prompt, 'PROMPT-TWO')
  assert.equal(node.output.text, 'OUTPUT-TWO')
  assert.equal(node.status, 'error')

  const enriched = enrichParentEvents(rootEvents, [node])
  const call1 = enriched.find(event => event.type === 'tool/call' && event.data.callId === 'call-1')
  const call2 = enriched.find(event => event.type === 'tool/call' && event.data.callId === 'call-2')
  assert.equal(call1.audit.runId, 'run-1')
  assert.equal(call2.audit.runId, 'run-2')
  const settlements = enriched.filter(event => event.data?.source?.kind === 'subagent-settled')
  assert.equal(settlements[0].audit.runId, null, 'settlement does not identify a run')
  assert.equal(settlements[0].audit.stopReason, 'completed')
  assert.equal(settlements[1].audit.runId, null, 'time is not proof of run identity')
  assert.equal(settlements[1].audit.stopReason, 'error')

  const markdown = renderParentMarkdown(tree, [node], { maxBlock: 0 })
  assert.match(markdown, /PROMPT-ONE/)
  assert.match(markdown, /OUTPUT-ONE/)
  assert.match(markdown, /PROMPT-TWO/)
  assert.match(markdown, /OUTPUT-TWO/)
  assert.match(markdown, /activation 1\/2/)
  assert.match(markdown, /activation 2\/2/)
  const firstSection = markdown.split('### Subagent')[1]
  const secondSection = markdown.split('### Subagent')[2]
  assert.match(firstSection, /model-one \(requested\)/)
  assert.doesNotMatch(firstSection, /model-two/)
  assert.match(secondSection, /model-two \(requested\)/)

  const serialized = serializeRun(node)
  assert.equal(serialized.runs.length, 2)
  assert.equal(serialized.runs[0].output.text, 'OUTPUT-ONE')
  assert.equal(serialized.runs[1].output.text, 'OUTPUT-TWO')
})

test('R14: a new run does not inherit the previous prompt or settlement', async () => {
  const rootEvents = [
    ev(1, 'tool/call', { callId: 'call-1', name: 'subagent_codex', arguments: JSON.stringify({ prompt: 'OLD_PROMPT' }) }),
    ev(2, 'subagent/catalog', { childId, mode: 'external', name: 'agent-x' }),
    settlement(3, 'completed', 'OLD_SETTLEMENT', 1_200),
    ev(4, 'tool/call', { callId: 'call-2', name: 'subagent_codex', arguments: '{}' }),
  ]
  const live = [
    { v: 1, kind: 'start', at: 1_100, runId: 'run-1', childId, parentSessionId: rootId, provider: 'codex', local: false, input: { toolName: 'subagent_codex', toolCallId: 'call-1', correlation: 'exact', args: { prompt: 'OLD_PROMPT' } } },
    { v: 1, kind: 'end', at: 1_150, runId: 'run-1', childId, parentSessionId: rootId, provider: 'codex', local: false, stopReason: 'completed', output: [{ type: 'text', text: 'OLD_OUTPUT' }] },
    { v: 1, kind: 'start', at: 1_300, runId: 'run-2', childId, parentSessionId: rootId, provider: 'codex', local: false, input: { toolName: 'subagent_codex', toolCallId: 'call-2', correlation: 'exact', args: null } },
    { v: 1, kind: 'end', at: 1_350, runId: 'run-2', childId, parentSessionId: rootId, provider: 'codex', local: false, stopReason: 'error', output: [] },
  ]
  const sessionQuery = {
    async readSession(id) {
      if (id !== rootId) throw new Error('missing')
      return { session: { id: rootId, version: 1, createdAt: 1, cwd: work }, inheritedEventCount: 0, events: rootEvents }
    },
  }
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery,
    config: resolveConfig({ dataDir: '/example/state' }),
    store: { readAll: async () => live },
    logger: { warn() {} },
  })
  const tree = await indexer.buildTree(rootId, { callerCwd: work })
  const node = tree.children[0]
  assert.equal(node.runs[1].input.args, null)
  assert.equal(node.runs[1].output.text, '')
  assert.equal(node.runs[1].output.stopReason, 'error')
  assert.equal(node.runs[1].status, 'error')
  assert.equal(node.input.prompt, null, 'the old prompt is not reused for run 2')
  assert.equal(node.output.text, '', 'the old settlement is not reused for run 2')
  assert.equal(node.status, 'error')

  const enriched = enrichParentEvents(rootEvents, [node])
  const settlementEvent = enriched.find(event => event.data?.source?.kind === 'subagent-settled')
  assert.equal(settlementEvent.audit.runId, null, 'settlement is not correlated by time')
  const markdown = renderParentMarkdown(tree, [node], { maxBlock: 0 })
  assert.match(markdown, /OLD_PROMPT/)
  assert.match(markdown, /OLD_OUTPUT/)
  assert.match(markdown, /activation 2\/2/)
  assert.match(markdown, /_\(prompt not recorded for this run\)_/)
})
