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
