import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isAbsolutePath,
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
