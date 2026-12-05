import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { JsonlStore } from '../lib/store.js'

test('reads well-formed records and skips corrupt lines', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const file = path.join(directory, 'runs.jsonl')
    await writeFile(file, '{"kind":"a"}\nnot json\n\n{"kind":"b"}\n', 'utf8')
    const warnings = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    const records = await store.readAll()
    assert.deepEqual(records, [{ kind: 'a' }, { kind: 'b' }])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /skipped 1 corrupt audit record/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a missing store is empty and append creates the directory', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const nested = path.join(directory, 'state', 'audit')
    const store = new JsonlStore(nested, 'runs.jsonl', { warn() {} })
    assert.deepEqual(await store.readAll(), [])
    await store.append({ kind: 'start' })
    const records = await store.readAll()
    assert.deepEqual(records, [{ kind: 'start' }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('non-object JSON lines are corrupt and non-ENOENT read failures propagate', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const file = path.join(directory, 'runs.jsonl')
    await writeFile(file, '[1,2]\nnull\n{"kind":"ok"}\n', 'utf8')
    const warnings = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    assert.deepEqual(await store.readAll(), [{ kind: 'ok' }])
    assert.match(warnings[0], /skipped 2 corrupt audit record\(s\)/)

    const { mkdir } = await import('node:fs/promises')
    await mkdir(path.join(directory, 'as-dir'))
    const dirStore = new JsonlStore(directory, 'as-dir', { warn() {} })
    await assert.rejects(() => dirStore.readAll(), error => error.code !== 'ENOENT')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('append failures are reported through the logger and never break the queue', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  const blocker = path.join(directory, 'blocker')
  await writeFile(blocker, 'not a directory')
  const warnings = []
  const store = new JsonlStore(blocker, 'runs.jsonl', { warn: message => warnings.push(message) })
  await store.append({ kind: 'start' })
  await rm(directory, { recursive: true, force: true })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /failed to append audit record/)
  assert.equal(typeof store.queue.then, 'function')
})

test('R9: bounded reads report byte and record limits without inventing a pass', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} }, { maxBytes: 1024, maxRecords: 2 })
    for (let index = 0; index < 5; index += 1) await store.append({ index })
    const byRecords = await store.read({ maxRecords: 2 })
    assert.equal(byRecords.records.length, 2)
    assert.equal(byRecords.truncated, true)
    assert.ok(byRecords.reasons.includes('records'))

    const byBytes = await store.read({ maxBytes: 20 })
    assert.equal(byBytes.truncated, true)
    assert.ok(byBytes.reasons.includes('bytes'))
    assert.ok(byBytes.bytesRead <= 20)

    const controller = new AbortController()
    controller.abort()
    await assert.rejects(() => store.read({ signal: controller.signal }), error => error.name === 'AbortError')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R9: append stops at the size bound and keeps existing records', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const warnings = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) }, {
      maxBytes: 64,
      maxRecords: 100,
      maxRecordBytes: 64,
    })
    for (let index = 0; index < 20; index += 1) await store.append({ index, text: 'x'.repeat(10) })
    const records = await store.readAll()
    assert.ok(records.length < 20)
    assert.ok(records.length > 0)
    assert.ok(warnings.some(message => /reached 64 bytes|exceeds 64 bytes/.test(message)))
    const again = await store.readAll()
    assert.deepEqual(again, records, 'refused appends do not delete prior records')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R10: an existing group-readable store file is tightened to 0600', async () => {
  if (process.platform === 'win32') return
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const { chmod } = await import('node:fs/promises')
    await writeFile(path.join(directory, 'runs.jsonl'), '{"old":true}\n', { mode: 0o644 })
    await chmod(path.join(directory, 'runs.jsonl'), 0o644)
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    await store.append({ next: true })
    const mode = (await import('node:fs/promises')).stat(path.join(directory, 'runs.jsonl')).then(value => value.mode & 0o777)
    assert.equal((await mode) & 0o077, 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
