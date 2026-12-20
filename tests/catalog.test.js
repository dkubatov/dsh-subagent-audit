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

test('parseCatalog rejects timestamps outside the Date range', () => {
  const rows = parseCatalog([
    { time: 42, type: 'subagent/catalog', data: { childId: 'fallback', childCreatedAt: 1e300 } },
    { time: -1e300, type: 'subagent/catalog', data: { childId: 'unknown', childCreatedAt: -1e300 } },
  ])
  assert.equal(rows[0].createdAt, 42)
  assert.equal(rows[1].createdAt, null)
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

test('matches by name, then label, and never reuses a call', async () => {
  const catalogs = [
    { childId: 'a', name: 'agent-a', label: 'Alpha', seq: 10, time: 100 },
    { childId: 'b', name: 'agent-b', label: 'Beta', seq: 20, time: 200 },
  ]
  const calls = [
    { callId: 'c1', toolName: 'subagent', args: { name: 'agent-a', description: 'Wrong label' }, seq: 5, time: 100 },
    { callId: 'c2', toolName: 'subagent_codex', args: { description: 'Beta' }, seq: 15, time: 200 },
  ]
  const { matches } = await matchCatalogsToCalls({ catalogs, calls })
  assert.equal(matches.get('a').call.callId, 'c1')
  assert.equal(matches.get('a').confidence, 'name')
  assert.equal(matches.get('b').call.callId, 'c2')
  assert.equal(matches.get('b').confidence, 'label')
})

test('exact live correlation wins', async () => {
  const catalogs = [{ childId: 'a', name: 'agent-a', label: 'Alpha', seq: 10, time: 100 }]
  const calls = [
    { callId: 'c1', toolName: 'subagent', args: { description: 'Alpha' }, seq: 5, time: 100 },
    { callId: 'c2', toolName: 'subagent', args: { description: 'Alpha' }, seq: 6, time: 100 },
  ]
  const result = await matchCatalogsToCalls({
    catalogs,
    calls,
    liveByChild: new Map([['a', { toolCallId: 'c2' }]]),
    maxComparisons: 0,
  })
  const { matches } = result
  assert.equal(matches.get('a').call.callId, 'c2')
  assert.equal(matches.get('a').confidence, 'exact')
  assert.equal(result.comparisons, 0)
  assert.equal(result.truncated, false)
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

test('descriptor, last assistant content and first prompt handle missing data', async () => {
  const { lastAssistantContent, parseDescriptor, firstUserPrompt, parseSubagentToolCalls, parseTitle, parseCatalog, parseSettlements, matchCatalogsToCalls } = await import('../lib/catalog.js')
  assert.equal(parseDescriptor([]), undefined)
  assert.equal(parseDescriptor([{ type: 'subagent/descriptor', data: 'bad' }]), undefined)
  assert.deepEqual(lastAssistantContent([]), [])
  assert.deepEqual(lastAssistantContent([{ type: 'assistant/message', data: { message: { content: [] } } }]), [])
  assert.equal(firstUserPrompt([]), undefined)
  assert.equal(firstUserPrompt([{ type: 'user/message', surfaceOp: 'replace', data: { content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } } }]), undefined)
  assert.equal(firstUserPrompt([{ type: 'user/message', data: { content: [{ type: 'text', text: 'x' }], source: { kind: 'system' } } }]), undefined)
  assert.equal(parseTitle([{ type: 'session/title', data: { title: 5 } }]), undefined)
  assert.equal(parseTitle([{ type: 'session/title', data: { title: 'T' } }]), 'T')
  assert.deepEqual(parseCatalog([{ type: 'subagent/catalog', data: { mode: 'one-shot' } }, { type: 'subagent/catalog', data: 'child-x' }]), [])
  assert.deepEqual(parseSettlements([{ type: 'user/message', data: { source: { kind: 'subagent-settled' } } }]), [])
  assert.equal(parseSettlements([{ type: 'user/message', data: 'source' }])[0], undefined)
})

test('invalid delegation arguments are kept as empty objects', async () => {
  const { parseSubagentToolCalls } = await import('../lib/catalog.js')
  const calls = parseSubagentToolCalls([
    { seq: 1, time: 1, type: 'tool/call', data: { name: 'subagent', arguments: '{bad', callId: 7 } },
    { seq: 2, time: 2, type: 'tool/call', data: { name: 'subagent', arguments: '[1,2]' } },
    { seq: 3, time: 3, type: 'tool/call', data: { name: 'subagent' } },
    { seq: 4, time: 4, type: 'tool/call', data: 'other' },
  ], /^subagent(?:_|$)/u)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0].args, {})
  assert.equal(calls[0].rawArguments, '{bad')
  assert.equal(calls[0].callId, '7')
  assert.equal(calls[1].callId, '')
  assert.equal(calls[2].rawArguments, '')
})

test('matching skips calls after the catalog row and falls back when a live id is unknown', async () => {
  const { matchCatalogsToCalls } = await import('../lib/catalog.js')
  const catalogs = [
    { childId: 'a', name: null, label: null, seq: 2, time: 1_000 },
    { childId: 'b', name: 'named', label: null, seq: 5, time: 5_000 },
  ]
  const calls = [
    { callId: 'late', args: {}, seq: 9, time: 500 },
    { callId: 'early', args: {}, seq: 1, time: 990 },
    { callId: 'named', args: { name: 'named' }, seq: 4, time: 5_000 },
  ]
  const { matches } = await matchCatalogsToCalls({ catalogs, calls, liveByChild: new Map([['a', { toolCallId: 'missing' }]]) })
  assert.equal(matches.get('a').call.callId, 'early', 'live id that matches nothing falls back to the heuristic')
  assert.equal(matches.get('a').confidence, 'heuristic')
  assert.equal(matches.get('b').call.callId, 'named')
  assert.equal(matches.get('b').confidence, 'name')
  const none = await matchCatalogsToCalls({ catalogs: [{ childId: 'z', name: null, label: null, seq: 1, time: 0 }], calls: [] })
  assert.equal(none.matches.size, 0)
})

test('R6: exact matches are reserved before heuristic assignment', async () => {
  const catalogs = [
    { childId: 'a', name: null, label: 'Same', seq: 10, time: 100 },
    { childId: 'b', name: null, label: 'Same', seq: 20, time: 200 },
  ]
  const calls = [
    { callId: 'c1', toolName: 'subagent', args: { description: 'Same' }, seq: 5, time: 100 },
    { callId: 'c2', toolName: 'subagent', args: { description: 'Same' }, seq: 6, time: 100 },
  ]
  const { matches } = await matchCatalogsToCalls({
    catalogs,
    calls,
    liveByChild: new Map([['a', { toolCallId: 'c2' }]]),
  })
  assert.equal(matches.get('a').call.callId, 'c2')
  assert.equal(matches.get('a').confidence, 'exact')
  assert.equal(matches.get('b').call.callId, 'c1')
  assert.equal(matches.get('b').confidence, 'label')
})

test('correlation indexes named candidates before spending the comparison budget', async () => {
  const catalogs = [{ childId: 'a', name: 'target', label: null, seq: 10, time: 0 }]
  const calls = [
    { callId: 'other', args: { name: 'other' }, seq: 1, time: 50_000 },
    { callId: 'target', args: { name: 'target' }, seq: 2, time: 50_000 },
  ]
  const result = await matchCatalogsToCalls({ catalogs, calls, maxComparisons: 1 })
  assert.equal(result.matches.get('a').call.callId, 'target')
  assert.equal(result.comparisons, 1)
  assert.equal(result.truncated, false)
})

test('correlation scans all calls when no name, label or nearby time bucket matches', async () => {
  const result = await matchCatalogsToCalls({
    catalogs: [{ childId: 'far', name: null, label: null, seq: 100_000, time: 0 }],
    calls: [{ callId: 'distant', args: {}, seq: 0, time: 50_000 }],
  })
  assert.equal(result.matches.get('far').call.callId, 'distant')
  assert.equal(result.matches.get('far').confidence, 'heuristic')
})

test('indexed correlation preserves original call order when scores tie', async () => {
  const catalogs = [{ childId: 'a', name: 'same', label: null, seq: 10, time: 1_000 }]
  const calls = [
    { callId: 'first', args: { name: 'same' }, seq: 1, time: 1_000 },
    { callId: 'second', args: { name: 'same' }, seq: 1, time: 1_000 },
  ]
  const result = await matchCatalogsToCalls({ catalogs, calls })
  assert.equal(result.matches.get('a').call.callId, 'first')
})

test('correlation omits a partial match when its comparison budget is exhausted', async () => {
  const catalogs = [{ childId: 'a', name: null, label: null, seq: 10, time: 0 }]
  const calls = [
    { callId: 'first', args: {}, seq: 1, time: 0 },
    { callId: 'second', args: {}, seq: 2, time: 0 },
  ]
  const result = await matchCatalogsToCalls({ catalogs, calls, maxComparisons: 1 })
  assert.equal(result.matches.size, 0)
  assert.equal(result.comparisons, 1)
  assert.equal(result.truncated, true)
})

test('correlation yields and observes cancellation during large indexes', async () => {
  const controller = new AbortController()
  const calls = Array.from({ length: 5_000 }, (_, index) => ({
    callId: `call-${index}`,
    args: {},
    seq: index,
    time: index,
  }))
  const pending = matchCatalogsToCalls({
    catalogs: [{ childId: 'a', name: null, label: null, seq: 6_000, time: 6_000 }],
    calls,
    signal: controller.signal,
  })
  queueMicrotask(() => controller.abort())
  await assert.rejects(pending, error => error.name === 'AbortError')
})

test('R4: the plugin audit tool can be excluded from delegation calls', () => {
  const events = [
    { seq: 1, time: 1, type: 'tool/call', data: { callId: 'a', name: 'subagent_audit', arguments: '{}' } },
    { seq: 2, time: 2, type: 'tool/call', data: { callId: 'b', name: 'subagent', arguments: '{}' } },
  ]
  const calls = parseSubagentToolCalls(events, /^subagent(?:_|$)/u, ['subagent_audit'])
  assert.deepEqual(calls.map(call => call.callId), ['b'])
})
