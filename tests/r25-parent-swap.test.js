import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'

test('R25: parent swapped after validation cannot redirect an export', { skip: process.platform === 'win32' }, async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-parent-swap-'))
  const workspace = path.join(base, 'workspace')
  const parent = path.join(workspace, 'parent')
  const savedParent = path.join(workspace, 'saved-parent')
  const outside = path.join(base, 'outside')
  const control = path.join(outside, 'control')
  const target = path.join(parent, 'bundle')
  const outsideBundle = path.join(outside, 'bundle')
  const originalMkdir = fs.mkdir
  let swapped = false
  let createdBundleMode
  try {
    await fs.mkdir(workspace)
    await fs.mkdir(parent)
    await fs.mkdir(outside)
    await fs.writeFile(control, 'control must remain unchanged', { mode: 0o640 })
    const controlBefore = await fs.stat(control)

    // Swap exactly after resolveExportDir's realpath check, at the mkdir call.
    fs.mkdir = async function (directory, ...args) {
      if (directory === target && !swapped) {
        swapped = true
        await fs.rename(parent, savedParent)
        await fs.symlink(outside, parent, 'dir')
      }
      const result = await originalMkdir.call(this, directory, ...args)
      if (directory === target) createdBundleMode = (await fs.stat(outsideBundle)).mode
      return result
    }
    syncBuiltinESMExports()
    const { exportAudit } = await import('../lib/export.js')
    const root = { id: 'root', events: [{ type: 'user/message', data: { secret: 'fixture-secret' } }], children: [] }
    await assert.rejects(exportAudit({ root, cwd: workspace, outDir: 'parent/bundle', config: resolveConfig({}) }), /export directory changed during the export/)
    assert.equal(swapped, true, 'the race must actually run')
    assert.equal(await fs.readFile(control, 'utf8'), 'control must remain unchanged')
    const controlAfter = await fs.stat(control)
    assert.equal(controlAfter.mode, controlBefore.mode)
    assert.equal(controlAfter.ino, controlBefore.ino)

    // The failed export may leave its new empty directory: once its ancestry
    // has changed it cannot safely remove it by pathname. No files may appear.
    const entries = await fs.readdir(outside)
    assert.ok(entries.every(name => name === 'control' || name === 'bundle'))
    if (entries.includes('bundle')) {
      assert.deepEqual(await fs.readdir(outsideBundle), [])
      assert.equal((await fs.stat(outsideBundle)).mode, createdBundleMode, 'must not chmod the redirected directory')
    }
    assert.deepEqual(await fs.readdir(savedParent), [])
  } finally {
    fs.mkdir = originalMkdir
    syncBuiltinESMExports()
    // Only remove the exact directory created by this test, never a derived path.
    assert.equal(path.dirname(base), os.tmpdir())
    assert.equal(await fs.realpath(base), base)
    await fs.rm(base, { recursive: true, force: true })
  }
})
