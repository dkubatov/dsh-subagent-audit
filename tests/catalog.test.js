import test from 'node:test'
import assert from 'node:assert/strict'
import {
  matchCatalogsToCalls,
  parseCatalog,
  parseSettlements,
  parseSubagentToolCalls,
  settlementText,
} from '../lib/catalog.js'

test('parseCatalog keeps the latest fact per child in first-seen order', () => {
  const events = [
    { seq: 1, time: 10, type: 'subagent/catalog', data: { childId: 'a', childCreatedAt: 10, mode: 'unknown', version: 1 } },
    { seq: 2, time: 20, type: 'subagent/catalog', data: { childId: 'b', childCreatedAt: 20, mode: 'external', label: 'B', name: 'agent-b', version: 3 } },
    { seq: 3, time: 30, type: 'subagent/catalog', data: { childId: 'a', childCreatedAt: 10, mode: 'one-shot', label: 'A', name: 'agent-a', version: 3 } },
  ]
  const rows = parseCatalog(events)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].childId, 'a')
  assert.equal(rows[0].mode, 'one-shot')
  assert.equal(rows[0].name, 'agent-a')
  assert.equal(rows[1].childId, 'b')
})

test('settlementText extracts only the closing message', () => {
  const content = [
    { type: 'text', text: 'Background subagent agent-1 finished.' },
    { type: 'text', text: 'Its closing message:' },
    { type: 'text', text: 'First part' },
    { type: 'text', text: 'Second part' },
  ]
  assert.equal(settlementText(content), 'First part\n\nSecond part')
  assert.equal(settlementText([{ type: 'text', text: 'No marker' }]), '')
})

test('parseSettlements reads the sender and stop reason', () => {
  const events = [{
    seq: 1,
    time: 5,
    type: 'user/message',
    data: {
      role: 'user',
      content: [
        { type: 'text', text: 'Background subagent agent-2 finished.' },
        { type: 'text', text: 'Its closing message:' },
        { type: 'text', text: 'Done' },
      ],
      source: { kind: 'subagent-settled', senderSessionId: 'child-2', stopReason: 'completed', summary: 'finished' },
    },
  }]
  const rows = parseSettlements(events)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].childId, 'child-2')
  assert.equal(rows[0].stopReason, 'completed')
  assert.equal(rows[0].text, 'Done')
})

test('matches by name, then label, and never reuses a call', () => {
  const catalogs = [
    { childId: 'a', name: 'agent-a', label: 'Alpha', seq: 10, time: 100 },
    { childId: 'b', name: 'agent-b', label: 'Beta', seq: 20, time: 200 },
  ]
  const calls = [
    { callId: 'c1', toolName: 'subagent', args: { name: 'agent-a', description: 'Wrong label' }, seq: 5, time: 100 },
    { callId: 'c2', toolName: 'subagent_codex', args: { description: 'Beta' }, seq: 15, time: 200 },
  ]
  const matches = matchCatalogsToCalls({ catalogs, calls })
  assert.equal(matches.get('a').call.callId, 'c1')
  assert.equal(matches.get('a').confidence, 'name')
  assert.equal(matches.get('b').call.callId, 'c2')
  assert.equal(matches.get('b').confidence, 'label')
})

test('exact live correlation wins', () => {
  const catalogs = [{ childId: 'a', name: 'agent-a', label: 'Alpha', seq: 10, time: 100 }]
  const calls = [
    { callId: 'c1', toolName: 'subagent', args: { description: 'Alpha' }, seq: 5, time: 100 },
    { callId: 'c2', toolName: 'subagent', args: { description: 'Alpha' }, seq: 6, time: 100 },
  ]
  const matches = matchCatalogsToCalls({
    catalogs,
    calls,
    liveByChild: new Map([['a', { toolCallId: 'c2' }]]),
  })
  assert.equal(matches.get('a').call.callId, 'c2')
  assert.equal(matches.get('a').confidence, 'exact')
})

test('parseSubagentToolCalls keeps only the configured family', () => {
  const events = [
    { seq: 1, time: 1, type: 'tool/call', data: { callId: 'c1', name: 'subagent', arguments: '{"prompt":"x"}' } },
    { seq: 2, time: 2, type: 'tool/call', data: { callId: 'c2', name: 'subagent_codex', arguments: 'not json' } },
    { seq: 3, time: 3, type: 'tool/call', data: { callId: 'c3', name: 'bash', arguments: '{}' } },
  ]
  const calls = parseSubagentToolCalls(events, /^subagent(?:_|$)/u)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args, { prompt: 'x' })
  assert.deepEqual(calls[1].args, {})
})
