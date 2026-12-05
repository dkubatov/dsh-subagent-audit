import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { enrichParentEvents, exportAudit } from '../lib/export.js'
import { renderParentMarkdown } from '../lib/render.js'
import { resolveConfig } from '../lib/config.js'

function activation(runId, callId, prompt) {
  return { runId, input: { toolCallId: callId, correlation: 'exact', args: { prompt } }, output: { text: `${prompt}-output`, stopReason: 'completed' }, status: 'completed' }
}
function run(id, parentId, activations) {
  return { id, parentId, name: id, runs: activations, runId: activations.at(-1)?.runId, trace: { available: false, reason: 'external-provider' }, children: [], input: {}, output: { stopReason: 'completed' } }
}
function call(callId) { return { type: 'tool/call', data: { callId, name: 'delegate', arguments: '{}' } } }
function result(callId) { return { type: 'tool/result', data: { message: { toolCallId: callId, content: [{ type: 'text', text: 'ORIGINAL-RESULT' }] } } } }

test('R23: scope JSONL and Markdown to root with colliding nested call ids', async () => {
  const child = run('child', 'root', [activation('r1', 'same', 'ROOT-ONE'), activation('r2', 'second', 'ROOT-TWO')])
  const nested = run('nested', 'child', [activation('r3', 'same', 'NESTED-ONLY')])
  child.children.push(nested)
  const events = [call('same'), result('same'), call('second'), { type: 'user/message', time: 9999, data: { source: { kind: 'subagent-settled', senderSessionId: 'child', stopReason: 'error' } } }]
  const root = { id: 'root', events, children: [child] }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'audit-r23-'))
  try {
    await exportAudit({ root, cwd: directory, outDir: 'bundle', config: resolveConfig({}) })
    const rows = (await readFile(path.join(directory, 'bundle', 'parent.enriched.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(rows[0].audit.childId, 'child')
    assert.equal(rows[0].audit.runId, 'r1')
    assert.equal(rows[2].audit.runId, 'r2')
    assert.equal(rows[3].audit.runId, null)
    assert.equal(rows[3].audit.stopReason, 'error')
    assert.equal(rows[3].audit.uncertainty, 'settlement-run-unresolved')
    const md = await readFile(path.join(directory, 'bundle', 'parent.chat.md'), 'utf8')
    assert.match(md, /ROOT-ONE/)
    assert.match(md, /ROOT-TWO/)
    assert.doesNotMatch(md, /NESTED-ONLY/)
    assert.ok(md.indexOf('ROOT-ONE') < md.indexOf('ROOT-TWO'))
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('R23: ambiguous same-parent or non-exact calls do not hide results', () => {
  const first = run('one', 'root', [activation('r1', 'same', 'FIRST')])
  const second = run('two', 'root', [activation('r2', 'same', 'SECOND')])
  const third = run('three', 'root', [{ ...activation('r3', 'other', 'THIRD'), input: { toolCallId: 'other', correlation: 'unknown' } }])
  const events = [call('same'), result('same'), call('other'), result('other')]
  const enriched = enrichParentEvents(events, [first, second, third])
  assert.equal(enriched[0].audit, undefined)
  assert.equal(enriched[2].audit, undefined)
  const markdown = renderParentMarkdown({ id: 'root', events, children: [first, second, third] }, [first, second, third])
  assert.equal((markdown.match(/ORIGINAL-RESULT/g) ?? []).length, 2)

  const duplicateEvents = [call('same'), result('same'), call('same'), result('same')]
  assert.equal(enrichParentEvents(duplicateEvents, [first])[0].audit, undefined)
  const duplicateMarkdown = renderParentMarkdown({ id: 'root', events: duplicateEvents, children: [first] }, [first])
  assert.equal((duplicateMarkdown.match(/ORIGINAL-RESULT/g) ?? []).length, 2)

  const duplicateResults = [call('same'), result('same'), result('same')]
  const resultsMarkdown = renderParentMarkdown({ id: 'root', events: duplicateResults, children: [first] }, [first])
  assert.equal((resultsMarkdown.match(/ORIGINAL-RESULT/g) ?? []).length, 2, 'matched calls cannot erase repeated results')
})
