import test from 'node:test'
import assert from 'node:assert/strict'
import { createIndexer } from '../lib/indexer.js'
import { resolveConfig } from '../lib/config.js'
import { serializeRun } from '../lib/export.js'
import { renderParentMarkdown } from '../lib/render.js'
import { work } from './helpers/workspace.js'

const parent = 'r22-parent'
const child = 'r22-child'
const oldPrompt = 'OLD_PROMPT_fixture-value-redacted'
const oldOutput = 'OLD_OUTPUT_fixture-value-redacted'
const events = [
  { seq: 1, time: 10, type: 'tool/call', data: { callId: 'old-call', name: 'subagent_codex', arguments: JSON.stringify({ prompt: oldPrompt }) } },
  { seq: 2, time: 20, type: 'subagent/catalog', data: { childId: child, mode: 'external' } },
  { seq: 3, time: 250, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: oldOutput }], source: { kind: 'subagent-settled', senderSessionId: child, stopReason: 'completed' } } },
]

async function build(live, parentEvents = events) {
  const indexer = createIndexer({
    getSessionQuery: () => ({ async readSession() { return { session: { id: parent, cwd: work }, events: parentEvents } } }),
    config: resolveConfig({ dataDir: '/example/state' }),
    store: { readAll: async () => live }, logger: { warn() {} },
  })
  return indexer.buildTree(parent, { callerCwd: work })
}

test('R22: incomplete external live history is blocked from durable and live content', async () => {
  const live = [
    { v: 1, kind: 'start', runId: 'new-run', childId: child, parentSessionId: parent, local: false, provider: 'codex', at: 100, input: null },
    { v: 1, kind: 'end', runId: 'new-run', childId: child, parentSessionId: parent, local: false, provider: 'codex', at: 200, stopReason: 'completed', output: [] },
  ]
  const tree = await build(live)
  const run = tree.children[0]
  assert.equal(run.status, 'unavailable')
  assert.equal(run.trace.reason, 'unconfirmed')
  assert.equal(run.input.prompt, null)
  assert.equal(run.input.toolCallId, null)
  assert.equal(run.output.text, '')
  assert.equal(run.output.stopReason, null)
  assert.deepEqual(run.runs, [])
  const serialized = JSON.stringify(serializeRun(run))
  assert.ok(!serialized.includes(oldPrompt))
  assert.ok(!serialized.includes(oldOutput))
  // The original parent raw event remains visible as an ordinary tool call;
  // it must not be presented as this activation's input or output.
  const markdown = renderParentMarkdown(tree, [run])
  assert.ok(!markdown.includes(`> ${oldPrompt}`))
  assert.ok(!markdown.includes(`> ${oldOutput}`))
})

test('R22: duplicate durable call IDs cannot provide input to an exact live frame', async () => {
  const duplicateEvents = [
    { seq: 1, time: 10, type: 'tool/call', data: { callId: 'dup', name: 'subagent_codex', arguments: JSON.stringify({ prompt: oldPrompt }) } },
    { seq: 2, time: 20, type: 'tool/call', data: { callId: 'dup', name: 'subagent_codex', arguments: JSON.stringify({ prompt: 'NEW' }) } },
    { seq: 3, time: 30, type: 'subagent/catalog', data: { childId: child, mode: 'external' } },
  ]
  const live = [
    { v: 1, kind: 'start', runId: 'new-run', childId: child, parentSessionId: parent, local: false, provider: 'codex', at: 100, input: { toolCallId: 'dup', correlation: 'exact', args: {} } },
    { v: 1, kind: 'end', runId: 'new-run', childId: child, parentSessionId: parent, local: false, provider: 'codex', at: 200, stopReason: 'completed', output: [] },
  ]
  const tree = await build(live, duplicateEvents)
  assert.equal(tree.children[0].status, 'unavailable')
  assert.equal(tree.children[0].trace.reason, 'unconfirmed')
  assert.equal(tree.children[0].input.prompt, null)
  assert.ok(!JSON.stringify(serializeRun(tree.children[0])).includes(oldPrompt))
  assert.ok(!renderParentMarkdown(tree, tree.children).includes(`> ${oldPrompt}`))
})

test('R22: one durable call cannot authorize two external lifecycle starts', async () => {
  const sharedPrompt = 'SHARED_PROMPT_fixture-value-redacted'
  const sharedOutput = 'SHARED_OUTPUT_fixture-value-redacted'
  const parentEvents = [
    { seq: 1, time: 10, type: 'tool/call', data: { callId: 'shared', name: 'subagent_codex', arguments: JSON.stringify({ prompt: sharedPrompt }) } },
    { seq: 2, time: 20, type: 'subagent/catalog', data: { childId: 'child-a', mode: 'external' } },
    { seq: 3, time: 30, type: 'subagent/catalog', data: { childId: 'child-b', mode: 'external' } },
  ]
  const live = ['child-a', 'child-b'].flatMap((childId, index) => [
    { v: 1, kind: 'start', runId: `run-${index}`, childId, parentSessionId: parent, local: false, provider: 'codex', at: 100 + index, input: { toolCallId: 'shared', correlation: 'exact', args: { prompt: sharedPrompt } } },
    { v: 1, kind: 'end', runId: `run-${index}`, childId, parentSessionId: parent, local: false, provider: 'codex', at: 200 + index, stopReason: 'completed', output: [{ type: 'text', text: sharedOutput }] },
  ])

  const tree = await build(live, parentEvents)
  assert.equal(tree.children.length, 2)
  for (const run of tree.children) {
    assert.equal(run.status, 'unavailable')
    assert.equal(run.trace.reason, 'unconfirmed')
    assert.equal(run.input.prompt, null)
    assert.equal(run.output.text, '')
    assert.deepEqual(run.runs, [])
  }
  // Parent events remain available in the tree; only the child records must
  // omit content from the unconfirmed lifecycle claims.
  const childRecords = JSON.stringify(tree.children.map(serializeRun))
  assert.ok(!childRecords.includes(sharedPrompt))
  assert.ok(!childRecords.includes(sharedOutput))
})

test('R22: an offline-only audit still uses its durable boundary', async () => {
  const tree = await build([])
  assert.equal(tree.children[0].input.prompt, oldPrompt)
  assert.equal(tree.children[0].output.text, oldOutput)
})
