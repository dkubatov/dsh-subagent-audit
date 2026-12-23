import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { chmod, link, mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isLifecycleRecord, JsonlStore } from '../lib/store.js'

test('reads well-formed records and skips corrupt lines', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const file = path.join(directory, 'runs.jsonl')
    await writeFile(file, '{"kind":"a"}\nnot json\n\n{"kind":"b"}\n', 'utf8')
    const warnings = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    const result = await store.read()
    assert.deepEqual(result.records, [{ kind: 'a' }, { kind: 'b' }])
    assert.equal(result.corrupt, 1)
    assert.equal(result.truncated, true)
    assert.deepEqual(result.reasons, ['corrupt'])
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /skipped 1 corrupt audit record/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('lifecycle validation counts schema-invalid objects without dropping valid records', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const validStart = { v: 1, kind: 'start', at: 1, runId: 'run-1', childId: 'child-1', parentSessionId: 'parent', local: true }
    const validEnd = { v: 1, kind: 'end', at: 2, runId: 'run-1', childId: 'child-1', parentSessionId: 'parent', local: true }
    const invalid = [
      { ...validStart, kind: 'unknown' },
      { ...validStart, childId: undefined },
      { ...validStart, runId: 7 },
      { ...validStart, parentSessionId: '' },
      { ...validStart, local: 'true' },
      { ...validStart, v: 2 },
      { ...validStart, at: 'now' },
    ]
    const lines = [validStart, ...invalid, validEnd].map(value => JSON.stringify(value)).join('\n')
    await writeFile(path.join(directory, 'runs.jsonl'), `${lines}\n`, 'utf8')
    const warnings = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    const result = await store.read({ validateRecord: isLifecycleRecord })
    assert.deepEqual(result.records, [validStart, validEnd])
    assert.equal(result.corrupt, 0)
    assert.equal(result.schemaInvalid, invalid.length)
    assert.equal(result.truncated, true)
    assert.deepEqual(result.reasons, ['schema-invalid'])
    assert.match(warnings[0], /skipped 7 schema-invalid audit record/)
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
    const result = await store.read()
    assert.deepEqual(result.records, [{ kind: 'start' }])
    assert.equal(result.corrupt, 0)
    assert.equal(result.truncated, false)
    assert.deepEqual(result.reasons, [])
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
  assert.ok(warnings.length >= 1)
  assert.ok(warnings.some(message => /failed to append audit record/.test(message)))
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

test('oversized records are refused before JSON serialization hooks run', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    let serialized = false
    const record = { payload: 'x'.repeat(100) }
    Object.defineProperty(record, 'later', {
      enumerable: true,
      get() {
        serialized = true
        return 'must not be read'
      },
    })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} }, { maxRecordBytes: 64 })
    await store.append(record)
    assert.equal(serialized, false)
    assert.equal(store.degraded.reason, 'record-too-large')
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

test('R19: a refused write leaves a durable degraded marker across store instances', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} }, {
      maxBytes: 128,
      maxRecords: 100,
      maxRecordBytes: 64,
    })
    await store.append({ text: 'x'.repeat(100) })
    const marker = JSON.parse(await readFile(path.join(directory, 'runs.jsonl.degraded'), 'utf8'))
    assert.equal(marker.reason, 'record-too-large')
    if (process.platform !== 'win32') {
      const { stat } = await import('node:fs/promises')
      assert.equal((await stat(path.join(directory, 'runs.jsonl.degraded'))).mode & 0o777, 0o600)
    }
    const second = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const read = await second.read()
    assert.equal(read.degraded.reason, 'record-too-large')
    assert.equal(read.truncated, true)
    assert.ok(read.reasons.includes('degraded'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('degraded marker reads are bounded and require the generated schema', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const marker = path.join(directory, 'runs.jsonl.degraded')
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })

    await writeFile(marker, 'x'.repeat(4097), { mode: 0o600 })
    assert.deepEqual(await store.readDegraded(), { reason: 'marker-invalid', at: null })

    await writeFile(marker, '', { mode: 0o600 })
    await truncate(marker, 4097)
    assert.deepEqual(await store.readDegraded(), { reason: 'marker-invalid', at: null })

    await writeFile(marker, '{"reason":"store-full","at":1,"extra":true}\n', 'utf8')
    assert.deepEqual(await store.readDegraded(), { reason: 'marker-invalid', at: null })

    await writeFile(marker, '{"reason":"unknown","at":1}\n', 'utf8')
    assert.deepEqual(await store.readDegraded(), { reason: 'marker-invalid', at: null })

    await writeFile(marker, '{"reason":"store-full","at":1}\n', 'utf8')
    assert.deepEqual(await store.readDegraded(), { reason: 'store-full', at: 1 })

    if (process.platform !== 'win32') {
      await chmod(marker, 0o644)
      assert.deepEqual(await store.readDegraded(), { reason: 'marker-untrusted', at: null })
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('degraded marker cancellation propagates during descriptor handling', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    await writeFile(path.join(directory, 'runs.jsonl.degraded'), '{"reason":"store-full","at":1}\n', { mode: 0o600 })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const aborted = new Error('aborted')
    aborted.name = 'AbortError'
    let checks = 0
    const signal = {
      throwIfAborted() {
        checks += 1
        if (checks === 3) throw aborted
      },
    }
    await assert.rejects(() => store.readDegraded(signal), error => error.name === 'AbortError')
    assert.equal(checks, 3)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R24: untrusted marker links are not followed or modified', async () => {
  if (process.platform === 'win32') return
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  const outside = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-outside-'))
  try {
    const { symlink, link, unlink, chmod, stat } = await import('node:fs/promises')
    const target = path.join(outside, 'marker')
    const marker = path.join(directory, 'runs.jsonl.degraded')
    await writeFile(target, 'unchanged')
    await chmod(target, 0o644)
    for (const createLink of [symlink, link]) {
      await createLink(target, marker)
      const warnings = []
      const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) }, { maxRecordBytes: 1 })
      assert.deepEqual(await store.readDegraded(), { reason: 'marker-untrusted', at: null })
      await store.append({ value: true })
      assert.equal(store.degraded.reason, 'record-too-large')
      assert.ok(warnings.some(message => /cannot persist degraded-store marker/.test(message)))
      assert.equal(await readFile(target, 'utf8'), 'unchanged')
      assert.equal((await stat(target)).mode & 0o777, 0o644)
      await unlink(marker)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('R20: an insecure store directory is tightened before the record is written', async () => {
  if (process.platform === 'win32') return
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const { chmod, stat } = await import('node:fs/promises')
    await chmod(directory, 0o755)
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    await store.append({ ok: true })
    assert.equal(((await stat(directory)).mode & 0o077), 0)
    assert.deepEqual(await store.readAll(), [{ ok: true }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R27: real hardlinked store is refused without modifying its other name', async t => {
  if (process.platform === 'win32') return t.skip('POSIX mode assertions are not Windows ACL checks')
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-r27-'))
  try {
    const control = path.join(directory, 'control')
    const storePath = path.join(directory, 'runs.jsonl')
    const contents = '{"control":true}\n'
    await writeFile(control, contents)
    await chmod(control, 0o644)
    await link(control, storePath)
    assert.equal((await stat(control)).nlink, 2, 'exercise a real hardlink')
    const before = await stat(control)
    const warnings = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    await store.append({ secret: 'must-not-write' })
    assert.equal(await readFile(control, 'utf8'), contents)
    assert.equal((await stat(control)).mode & 0o7777, before.mode & 0o7777)
    assert.equal(store.degraded?.reason, 'write-failed')
    assert.ok(warnings.some(message => /failed to append audit record/.test(message)))
    const marker = JSON.parse(await readFile(path.join(directory, 'runs.jsonl.degraded'), 'utf8'))
    assert.equal(marker.reason, 'write-failed')
    const another = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    assert.equal((await another.readDegraded())?.reason, 'write-failed')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R27: new and existing private single-link stores accept appends', async t => {
  if (process.platform === 'win32') return t.skip('POSIX mode assertions are not Windows ACL checks')
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-r27-'))
  try {
    const file = path.join(directory, 'runs.jsonl')
    const warnings = []
    const first = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    await first.append({ first: true })
    assert.equal((await stat(file)).nlink, 1)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    const second = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    await second.append({ second: true })
    const result = await second.read()
    assert.deepEqual(result.records, [{ first: true }, { second: true }])
    assert.equal(result.degraded, null)
    assert.equal(result.truncated, false)
    assert.deepEqual(result.reasons, [])
    assert.deepEqual(warnings, [])
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R27: an unwritable existing store is refused without pathname chmod', async t => {
  if (process.platform === 'win32') return t.skip('POSIX mode assertions are not Windows ACL checks')
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-r27-'))
  try {
    const file = path.join(directory, 'runs.jsonl')
    await writeFile(file, '{"existing":true}\n')
    await chmod(file, 0o400)
    const { open } = await import('node:fs/promises')
    try {
      const handle = await open(file, 'a')
      await handle.close()
      return t.skip('current privileges can write a 0400 file')
    } catch (error) {
      if (error.code !== 'EACCES') throw error
    }
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    await store.append({ mustNotWrite: true })
    assert.equal(store.degraded.reason, 'write-failed')
    assert.equal((await stat(file)).mode & 0o777, 0o400)
    assert.equal(await readFile(file, 'utf8'), '{"existing":true}\n')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R20: a symlinked store file or directory is refused', async () => {
  if (process.platform === 'win32') return
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  const outside = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-outside-'))
  try {
    const { symlink, chmod, stat } = await import('node:fs/promises')
    await chmod(outside, 0o755)
    await symlink(path.join(outside, 'missing.jsonl'), path.join(directory, 'runs.jsonl'))
    const warnings = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    await store.append({ secret: 'must-not-write' })
    const marker = await import('node:fs/promises').then(fs => fs.lstat(path.join(directory, 'runs.jsonl.degraded'))).catch(() => null)
    assert.ok(marker !== null, 'refusal is durably marked')
    assert.ok(warnings.some(message => /not a regular file/.test(message)))
    await assert.rejects(() => stat(path.join(outside, 'missing.jsonl')), { code: 'ENOENT' })
    await assert.rejects(() => stat(path.join(outside, 'runs.jsonl.degraded')), { code: 'ENOENT' })

    const dirLink = path.join(directory, 'linked-state')
    await symlink(outside, dirLink)
    const linkedWarnings = []
    const linked = new JsonlStore(dirLink, 'runs.jsonl', { warn: message => linkedWarnings.push(message) })
    await linked.append({ secret: 'must-not-write' })
    assert.equal(linked.degraded.reason, 'write-failed')
    assert.ok(linkedWarnings.some(message => /cannot persist degraded-store marker/.test(message)))
    await assert.rejects(() => stat(path.join(outside, 'runs.jsonl')), { code: 'ENOENT' })
    await assert.rejects(() => stat(path.join(outside, 'runs.jsonl.degraded')), { code: 'ENOENT' })
    assert.equal((await stat(outside)).mode & 0o777, 0o755)

    const nested = new JsonlStore(path.join(dirLink, 'new'), 'runs.jsonl', { warn() {} })
    await nested.append({ value: true })
    await assert.rejects(() => stat(path.join(outside, 'new')), { code: 'ENOENT' })
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('append reports serialization exceptions and post-inspection size changes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const revoked = Proxy.revocable({}, {})
    revoked.revoke()
    const warnings = []
    const inspecting = new JsonlStore(directory, 'inspect.jsonl', { warn: message => warnings.push(message) })
    await inspecting.append(revoked.proxy)
    assert.equal(inspecting.degraded.reason, 'serialize-failed')
    assert.ok(warnings.some(message => /cannot inspect audit record/.test(message)))

    let reads = 0
    const throwing = {}
    Object.defineProperty(throwing, 'payload', {
      enumerable: true,
      get() {
        reads += 1
        if (reads > 1) throw new Error('serialization exploded')
        return 'small'
      },
    })
    const serializing = new JsonlStore(directory, 'serialize.jsonl', { warn: message => warnings.push(message) }, { maxRecordBytes: 64 })
    await serializing.append(throwing)
    assert.equal(serializing.degraded.reason, 'serialize-failed')
    assert.ok(warnings.some(message => /cannot serialize audit record/.test(message)))

    let growReads = 0
    const growing = {}
    Object.defineProperty(growing, 'payload', {
      enumerable: true,
      get() {
        growReads += 1
        return growReads === 1 ? 'small' : 'x'.repeat(100)
      },
    })
    const oversized = new JsonlStore(directory, 'oversized.jsonl', { warn: message => warnings.push(message) }, { maxRecordBytes: 64 })
    await oversized.append(growing)
    assert.equal(oversized.degraded.reason, 'record-too-large')
    assert.ok(warnings.some(message => /exceeds 64 bytes/.test(message)))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('store permission enforcement rejects chmod failures and permissive directories', async () => {
  if (process.platform === 'win32') return
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  const originalChmod = fs.chmod
  try {
    const denied = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => denied.push(message) })
    fs.chmod = async () => { throw new Error('chmod denied') }
    syncBuiltinESMExports()
    await store.append({ ok: true })
    assert.equal(store.degraded.reason, 'write-failed')
    assert.ok(denied.some(message => /chmod denied|cannot persist degraded-store marker/.test(message)))

    const second = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    await originalChmod(directory, 0o755)
    fs.chmod = async () => {}
    syncBuiltinESMExports()
    await second.append({ still: 'not-written' })
    assert.equal(second.degraded.reason, 'write-failed')
    let stored = false
    try {
      await fs.stat(path.join(directory, 'runs.jsonl'))
      stored = true
    } catch {}
    assert.equal(stored, false, 'neither append nor marker may be written through unsafe permissions')
  } finally {
    fs.chmod = originalChmod
    syncBuiltinESMExports()
    await rm(directory, { recursive: true, force: true })
  }
})

test('marker reads reject invalid content and unreadable files', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    const marker = path.join(directory, 'runs.jsonl.degraded')
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    await writeFile(marker, '{bad', { mode: 0o600 })
    assert.deepEqual(await store.readDegraded(), { reason: 'marker-invalid', at: null })
    if (process.platform !== 'win32' && typeof process.geteuid === 'function' && process.geteuid() !== 0) {
      await chmod(marker, 0o000)
      assert.deepEqual(await store.readDegraded(), { reason: 'marker-unreadable', at: null })
      await chmod(marker, 0o600)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('marker reads reject identity changes before and after opening', async () => {
  if (process.platform === 'win32') return
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-marker-race-'))
  const marker = path.join(directory, 'runs.jsonl.degraded')
  const other = path.join(directory, 'other.degraded')
  const originalOpen = fs.open
  const originalLstat = fs.lstat
  try {
    await writeFile(marker, '{"reason":"store-full","at":1}\n', { mode: 0o600 })
    await writeFile(other, '{"reason":"store-full","at":2}\n', { mode: 0o600 })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })

    fs.open = async function (file, ...args) {
      if (file === marker) return originalOpen.call(this, other, ...args)
      return originalOpen.call(this, file, ...args)
    }
    syncBuiltinESMExports()
    assert.deepEqual(await store.readDegraded(), { reason: 'marker-untrusted', at: null })

    let lstatCalls = 0
    fs.lstat = async function (file, ...args) {
      if (file === marker) {
        lstatCalls += 1
        if (lstatCalls === 2) return originalLstat.call(this, other, ...args)
      }
      return originalLstat.call(this, file, ...args)
    }
    fs.open = originalOpen
    syncBuiltinESMExports()
    assert.deepEqual(await store.readDegraded(), { reason: 'marker-untrusted', at: null })

    fs.lstat = originalLstat
    for (const mode of ['identity', 'size']) {
      let statCalls = 0
      fs.open = async function (file, ...args) {
        const handle = await originalOpen.call(this, file, ...args)
        if (file !== marker) return handle
        return {
          async stat(options) {
            statCalls += 1
            const info = await handle.stat(options)
            if (statCalls !== 2) return info
            return new Proxy(info, {
              get(target, property) {
                if (mode === 'identity' && property === 'ino') return target.ino + 1n
                if (mode === 'size' && property === 'size') return target.size + 1n
                return Reflect.get(target, property)
              },
            })
          },
          read: (...args) => handle.read(...args),
          close: () => handle.close(),
        }
      }
      syncBuiltinESMExports()
      assert.deepEqual(await store.readDegraded(), {
        reason: mode === 'identity' ? 'marker-untrusted' : 'marker-invalid',
        at: null,
      })
      fs.open = originalOpen
      syncBuiltinESMExports()
    }
  } finally {
    fs.open = originalOpen
    fs.lstat = originalLstat
    syncBuiltinESMExports()
    await rm(directory, { recursive: true, force: true })
  }
})

test('an existing zero-byte store is a complete empty read', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-store-'))
  try {
    await writeFile(path.join(directory, 'runs.jsonl'), '', { mode: 0o600 })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    assert.deepEqual(await store.read(), {
      records: [], corrupt: 0, schemaInvalid: 0, truncated: false, bytesRead: 0, reasons: [], degraded: null,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
