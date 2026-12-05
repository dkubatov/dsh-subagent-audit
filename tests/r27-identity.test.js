import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'

test('R27: replacement between lstat and open is not chmodded or appended', { skip: process.platform === 'win32' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-r27-'))
  const target = path.join(directory, 'runs.jsonl')
  const original = path.join(directory, 'original.jsonl')
  const originalOpen = fs.open
  let swapped = false
  try {
    await fs.writeFile(target, 'original\n', { mode: 0o600 })
    fs.open = async function (file, ...args) {
      if (file === target && !swapped) {
        swapped = true
        await fs.rename(target, original)
        await fs.writeFile(target, 'replacement\n', { mode: 0o644 })
        await fs.chmod(target, 0o644)
      }
      return originalOpen.call(this, file, ...args)
    }
    syncBuiltinESMExports()
    const { JsonlStore } = await import('../lib/store.js')
    const warnings = []
    const store = new JsonlStore(directory, 'runs.jsonl', { warn: message => warnings.push(message) })
    await store.append({ sensitive: 'fixture-value-redacted' })
    assert.equal(swapped, true)
    assert.equal(await fs.readFile(target, 'utf8'), 'replacement\n')
    assert.equal((await fs.stat(target)).mode & 0o777, 0o644)
    assert.equal(await fs.readFile(original, 'utf8'), 'original\n')
    assert.equal(store.degraded.reason, 'write-failed')
    assert.ok(warnings.some(message => /identity changed/.test(message)))
  } finally {
    fs.open = originalOpen
    syncBuiltinESMExports()
    assert.equal(path.dirname(directory), os.tmpdir())
    assert.equal(await fs.realpath(directory), directory)
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('R27: an unexpected owner is refused before chmod or append', { skip: process.platform === 'win32' || typeof process.geteuid !== 'function' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-r27-'))
  const target = path.join(directory, 'runs.jsonl')
  const originalLstat = fs.lstat
  try {
    await fs.writeFile(target, 'untouched\n', { mode: 0o644 })
    await fs.chmod(target, 0o644)
    fs.lstat = async function (file, ...args) {
      const info = await originalLstat.call(this, file, ...args)
      if (file !== target) return info
      return new Proxy(info, { get(object, key) { return key === 'uid' ? BigInt(process.geteuid()) + 1n : Reflect.get(object, key) } })
    }
    syncBuiltinESMExports()
    const { JsonlStore } = await import('../lib/store.js')
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    await store.append({ sensitive: 'fixture-value-redacted' })
    assert.equal(store.degraded.reason, 'write-failed')
    assert.equal(await fs.readFile(target, 'utf8'), 'untouched\n')
    assert.equal((await fs.stat(target)).mode & 0o777, 0o644)
  } finally {
    fs.lstat = originalLstat
    syncBuiltinESMExports()
    assert.equal(path.dirname(directory), os.tmpdir())
    assert.equal(await fs.realpath(directory), directory)
    await fs.rm(directory, { recursive: true, force: true })
  }
})
