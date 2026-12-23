import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  authorizeCwd,
  canonicalCwd,
  isAbsolutePath,
  isRealPathWithin,
  isWithinWorkspace,
  normalizeCwd,
  safeRelativeDirectory,
} from '../lib/workspace.js'

test('normalizeCwd rejects relative and malformed values', () => {
  assert.equal(normalizeCwd(undefined), undefined)
  assert.equal(normalizeCwd(''), undefined)
  assert.equal(normalizeCwd('relative/path'), undefined)
  assert.equal(normalizeCwd('/work/../work'), '/work')
  assert.equal(normalizeCwd('/work\0evil'), undefined)
})

test('workspace containment respects directory boundaries', () => {
  assert.equal(isWithinWorkspace('/work', '/work'), true)
  assert.equal(isWithinWorkspace('/work', '/work/packages/app'), true)
  assert.equal(isWithinWorkspace('/work', '/workspace-other'), false)
  assert.equal(isWithinWorkspace('/work', '/work-other'), false)
  assert.equal(isWithinWorkspace('/work', '/other/work'), false)
  assert.equal(isWithinWorkspace('/work', undefined), false)
})

test('absolute path detection covers Windows drives and UNC on POSIX', () => {
  assert.equal(isAbsolutePath('/tmp/x'), true)
  assert.equal(isAbsolutePath('C:\\tmp\\x'), true)
  assert.equal(isAbsolutePath('c:/tmp/x'), true)
  assert.equal(isAbsolutePath('\\\\server\\share\\x'), true)
  assert.equal(isAbsolutePath('relative/x'), false)
  assert.equal(isAbsolutePath(''), false)
})

test('safeRelativeDirectory rejects absolute and traversing export paths', () => {
  assert.equal(safeRelativeDirectory('bundle'), 'bundle')
  assert.equal(safeRelativeDirectory('a/b'), 'a/b')
  assert.equal(safeRelativeDirectory(undefined), undefined)
  assert.equal(safeRelativeDirectory(''), undefined)
  assert.equal(safeRelativeDirectory('/tmp/x'), undefined)
  assert.equal(safeRelativeDirectory('C:\\tmp\\x'), undefined)
  assert.equal(safeRelativeDirectory('../x'), undefined)
  assert.equal(safeRelativeDirectory('a/../b'), undefined)
  assert.equal(safeRelativeDirectory('a\0b'), undefined)
})

test('canonical authorization and real-path containment fail closed', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'audit-workspace-'))
  const root = path.join(directory, 'root')
  const child = path.join(root, 'child')
  const sibling = path.join(directory, 'sibling')
  const outside = path.join(directory, 'outside')
  try {
    await mkdir(child, { recursive: true })
    await mkdir(sibling)
    await mkdir(outside)
    const rootReal = await realpath(root)
    assert.equal(await canonicalCwd(root), rootReal)
    assert.equal(await canonicalCwd('relative'), undefined)
    assert.equal(await canonicalCwd(path.join(root, 'missing')), undefined)
    assert.equal(await authorizeCwd(undefined, root), 'unknown')
    assert.equal(await authorizeCwd('', root), 'unknown')
    assert.equal(await authorizeCwd(rootReal, child), 'authorized')
    assert.equal(await authorizeCwd(rootReal, sibling), 'denied')
    assert.equal(await isRealPathWithin(root, child), true)
    assert.equal(await isRealPathWithin(root, sibling), false)
    assert.equal(await isRealPathWithin(undefined, child), false)
    assert.equal(await isRealPathWithin(path.join(directory, 'missing-root'), child), false)
    assert.equal(await isRealPathWithin(root, path.join(root, 'missing-target')), true)
    assert.equal(await isRealPathWithin(root, path.join(sibling, 'missing-target')), false)
    if (process.platform !== 'win32') {
      await symlink(outside, path.join(root, 'escape'))
      assert.equal(await isRealPathWithin(root, path.join(root, 'escape')), false)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
