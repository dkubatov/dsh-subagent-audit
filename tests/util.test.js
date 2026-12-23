import test from 'node:test'
import assert from 'node:assert/strict'
import {
  asDateMilliseconds,
  asFiniteNumber,
  asString,
  contentArray,
  errorMessage,
  fence,
  formatTime,
  hasToolCallContent,
  isObject,
  isSubagentToolName,
  measureJsonValue,
  oneLine,
  quote,
  reasoningFromContent,
  safeFilePart,
  safeJsonParse,
  textFromContent,
  truncate,
} from '../lib/util.js'

test('type guards accept only the documented shapes', () => {
  assert.equal(isObject({}), true)
  assert.equal(isObject([]), false)
  assert.equal(isObject(null), false)
  assert.equal(isObject('x'), false)
  assert.equal(asString('ok'), 'ok')
  assert.equal(asString(''), undefined)
  assert.equal(asString(1), undefined)
  assert.equal(asFiniteNumber(1.5), 1.5)
  assert.equal(asFiniteNumber(Number.NaN), undefined)
  assert.equal(asFiniteNumber('1'), undefined)
  assert.equal(asDateMilliseconds(8.64e15), 8.64e15)
  assert.equal(asDateMilliseconds(-8.64e15), -8.64e15)
  assert.equal(asDateMilliseconds(8.64e15 + 1), undefined)
  assert.equal(asDateMilliseconds(-8.64e15 - 1), undefined)
  assert.equal(asDateMilliseconds(1e300), undefined)
  assert.equal(asDateMilliseconds(-1e300), undefined)
  assert.equal(safeJsonParse('{"a":1}').a, 1)
  assert.equal(safeJsonParse('{bad'), undefined)
})

test('content helpers filter non-object blocks and join text', () => {
  const content = [
    { type: 'text', text: 'one' },
    null,
    'nope',
    { type: 'text', text: '' },
    { type: 'reasoning', text: 'think' },
    { type: 'tool-call', id: 'c1', name: 'bash' },
    { type: 'text', text: 'two' },
  ]
  assert.equal(contentArray(content).length, 5)
  assert.equal(textFromContent(content), 'one\n\ntwo')
  assert.equal(reasoningFromContent(content), 'think')
  assert.equal(hasToolCallContent(content), true)
  assert.equal(hasToolCallContent([{ type: 'text', text: 'x' }]), false)
  assert.equal(textFromContent('not an array'), '')
  assert.equal(textFromContent([{ type: 'text', text: 5 }]), '')
})

test('truncate reports the cut and rejects invalid limits', () => {
  assert.deepEqual(truncate('abcdef', 3), { text: 'abc', truncated: true })
  assert.deepEqual(truncate('abc', 3), { text: 'abc', truncated: false })
  assert.deepEqual(truncate(42, 3), { text: '', truncated: false })
  assert.deepEqual(truncate('abc', 0), { text: 'abc', truncated: false })
  assert.deepEqual(truncate('abc', Number.NaN), { text: 'abc', truncated: false })
})

test('fence uses enough backticks for its content', () => {
  assert.equal(fence('x', 'json'), '```json\nx\n```')
  assert.equal(fence('a ``` b'), '````\na ``` b\n````')
  assert.equal(fence(`a ${'`'.repeat(10_000)} b`).startsWith(`${'`'.repeat(10_001)}\n`), true)
  assert.equal(fence(null), '```\n\n```')
})

test('JSON budgets reject fields and totals before serialization', () => {
  assert.deepEqual(measureJsonValue({ text: 'ok' }, { maxBytes: 20, maxStringBytes: 10 }), { ok: true, bytes: 13 })
  assert.equal(measureJsonValue({ text: 'x'.repeat(11) }, { maxBytes: 100, maxStringBytes: 10 }).reason, 'field-limit')
  assert.equal(measureJsonValue({ text: 'x'.repeat(20) }, { maxBytes: 10, maxStringBytes: 100 }).reason, 'byte-limit')
  assert.equal(measureJsonValue({ toJSON() { return 'x' } }, { maxBytes: 100 }).reason, 'unsupported')
})

test('JSON budgets account for escapes, Unicode, depth, cycles and unsupported values', () => {
  const samples = ['\u0001', 'é', '€', '😀', '\ud800', 'plain']
  for (const sample of samples) {
    const result = measureJsonValue({ sample }, { maxBytes: 1_000, maxStringBytes: 100 })
    assert.equal(result.ok, true)
    assert.equal(result.bytes, Buffer.byteLength(JSON.stringify({ sample })))
  }
  assert.equal(measureJsonValue('é', { maxBytes: 100, maxStringBytes: 1 }).reason, 'field-limit')
  assert.equal(measureJsonValue('€', { maxBytes: 100, maxStringBytes: 2 }).reason, 'field-limit')
  assert.equal(measureJsonValue({ a: 1, b: 2 }, { maxBytes: 100, maxNodes: 1 }).reason, 'node-limit')
  assert.equal(measureJsonValue({ a: { b: { c: 1 } } }, { maxBytes: 100, maxDepth: 1 }).reason, 'depth-limit')
  const circular = {}
  circular.self = circular
  assert.equal(measureJsonValue(circular, { maxBytes: 100 }).reason, 'circular')
  assert.equal(measureJsonValue(undefined, { maxBytes: 100 }).reason, 'unsupported')
  assert.equal(measureJsonValue(() => {}, { maxBytes: 100 }).reason, 'unsupported')
  assert.equal(measureJsonValue(1n, { maxBytes: 100 }).reason, 'unsupported')
  assert.equal(measureJsonValue(Object.create({ inherited: true }), { maxBytes: 100 }).reason, 'unsupported')
  assert.equal(measureJsonValue(new Date(0), { maxBytes: 100 }).reason, 'unsupported')
  assert.equal(measureJsonValue([undefined, () => {}, Symbol('x')], { maxBytes: 100 }).ok, true)
  assert.equal(measureJsonValue(Object.assign(Object.create(null), { ok: true }), { maxBytes: 100 }).ok, true)
})

test('quote prefixes every line and oneLine collapses whitespace', () => {
  assert.equal(quote('a\nb'), '> a\n> b')
  assert.equal(quote(''), '>')
  assert.equal(quote(undefined), '>')
  assert.equal(oneLine('  a \n b  ', 10), 'a b')
  assert.equal(oneLine('abcdef', 3), 'abc')
  assert.equal(oneLine(7), '')
})

test('formatTime, errorMessage, safeFilePart and isSubagentToolName', () => {
  assert.equal(formatTime(0), '1970-01-01T00:00:00.000Z')
  assert.equal(formatTime(8.64e15), '+275760-09-13T00:00:00.000Z')
  assert.equal(formatTime(-8.64e15), '-271821-04-20T00:00:00.000Z')
  assert.equal(formatTime(1e300), 'unknown')
  assert.equal(formatTime(-1e300), 'unknown')
  assert.equal(formatTime('x'), 'unknown')
  assert.equal(errorMessage(new Error('boom')), 'boom')
  assert.equal(errorMessage('plain'), 'plain')
  assert.equal(safeFilePart('child-1.2_3'), 'child-1.2_3')
  assert.equal(safeFilePart('../..'), '.._..')
  assert.equal(safeFilePart('a/b'), 'a_b')
  assert.equal(safeFilePart(''), '_')
  assert.equal(safeFilePart('..'), '_')
  assert.equal(safeFilePart('.'), '_')
  assert.equal(safeFilePart(undefined), '_')
  const pattern = /^subagent(?:_|$)/u
  assert.equal(isSubagentToolName('subagent', pattern), true)
  assert.equal(isSubagentToolName('subagent_codex', pattern), true)
  assert.equal(isSubagentToolName('bash', pattern), false)
  assert.equal(isSubagentToolName('', pattern), false)
  assert.equal(isSubagentToolName(undefined, pattern), false)
})
