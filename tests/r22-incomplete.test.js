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

test('R22: incomplete live history cannot inherit older durable call or late settlement', async () => {
  const live = [
    { kind: 'start', runId: 'new-run', childId: child, parentSessionId: parent, local: false, provider: 'codex', at: 100, input: null },
    { kind: 'end', runId: 'new-run', childId: child, parentSessionId: parent, local: false, provider: 'codex', at: 200, stopReason: 'completed', output: [] },
  ]
  const tree = await build(live)
  const run = tree.children[0]
  assert.equal(run.input.prompt, null)
  assert.equal(run.input.toolCallId, null)
  assert.equal(run.input.unavailableReason, 'no-correlated-live-input')
  assert.equal(run.output.text, '')
  assert.equal(run.output.stopReason, 'completed')
  assert.equal(run.output.unavailableReason, 'no-correlated-live-output')
  assert.equal(run.runs[0].output.text, '')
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
    { kind: 'start', runId: 'new-run', childId: child, parentSessionId: parent, local: false, provider: 'codex', at: 100, input: { toolCallId: 'dup', correlation: 'exact', args: {} } },
    { kind: 'end', runId: 'new-run', childId: child, parentSessionId: parent, local: false, provider: 'codex', at: 200, stopReason: 'completed', output: [] },
  ]
  const tree = await build(live, duplicateEvents)
  assert.equal(tree.children[0].input.prompt, null)
  assert.ok(!JSON.stringify(serializeRun(tree.children[0])).includes(oldPrompt))
  assert.ok(!renderParentMarkdown(tree, tree.children).includes(`> ${oldPrompt}`))
})

test('R22: an offline-only audit still uses its durable boundary', async () => {
  const tree = await build([])
  assert.equal(tree.children[0].input.prompt, oldPrompt)
  assert.equal(tree.children[0].output.text, oldOutput)
})
