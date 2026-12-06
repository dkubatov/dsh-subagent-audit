import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { createIndexer } from '../lib/indexer.js'
import { rootId, sessionQuery } from './helpers/fixtures.js'
import { work } from './helpers/workspace.js'

async function fixtureTree(directory) {
  const config = resolveConfig({ dataDir: directory })
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  return { root: await indexer.buildTree(rootId, { callerCwd: work }), config }
}

test('R25: parent swapped after validation cannot redirect an export', { skip: process.platform !== 'linux' }, async () => {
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
      const anchoredTarget = typeof directory === 'string'
        && directory.startsWith('/proc/self/fd/')
        && path.basename(directory) === 'bundle'
      if ((directory === target || anchoredTarget) && !swapped) {
        swapped = true
        await fs.rename(parent, savedParent)
        await fs.symlink(outside, parent, 'dir')
      }
      const result = await originalMkdir.call(this, directory, ...args)
      if (directory === target || anchoredTarget) createdBundleMode = (await fs.stat(path.join(savedParent, 'bundle'))).mode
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

    assert.deepEqual(await fs.readdir(outside), ['control'])
    await assert.rejects(() => fs.stat(outsideBundle), /ENOENT/)
    assert.deepEqual(await fs.readdir(path.join(savedParent, 'bundle')), [])
    assert.equal((await fs.stat(path.join(savedParent, 'bundle'))).mode, createdBundleMode, 'must retain the anchored directory mode')
  } finally {
    fs.mkdir = originalMkdir
    syncBuiltinESMExports()
    // Only remove the exact directory created by this test, never a derived path.
    assert.equal(path.dirname(base), os.tmpdir())
    assert.equal(await fs.realpath(base), base)
    await fs.rm(base, { recursive: true, force: true })
  }
})

test('bundle and child swaps after validation cannot redirect sensitive files', { skip: process.platform !== 'linux' }, async () => {
  for (const boundary of ['bundle', 'subagents']) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), `audit-${boundary}-swap-`))
    const workspace = path.join(base, 'workspace')
    const outside = path.join(base, 'outside')
    const targetBundle = path.join(workspace, 'bundle')
    const target = boundary === 'bundle' ? targetBundle : path.join(targetBundle, 'subagents')
    const saved = path.join(workspace, `saved-${boundary}`)
    const trigger = boundary === 'bundle' ? '.gitignore' : 'child-native.raw.jsonl'
    const originalOpen = fs.open
    let swapped = false
    try {
      await fs.mkdir(workspace)
      await fs.mkdir(outside)
      const { root, config } = await fixtureTree(base)
      fs.open = async function (file, ...args) {
        if (!swapped && typeof file === 'string' && file.startsWith('/proc/self/fd/') && path.basename(file) === trigger) {
          swapped = true
          await fs.rename(target, saved)
          await fs.symlink(outside, target, 'dir')
        }
        return originalOpen.call(this, file, ...args)
      }
      syncBuiltinESMExports()
      const { exportAudit } = await import('../lib/export.js')
      await assert.rejects(
        exportAudit({ root, cwd: workspace, outDir: 'bundle', config }),
        /export directory changed during the export/,
      )
      assert.equal(swapped, true, `${boundary} race must reach the final descriptor-relative open`)
      assert.deepEqual(await fs.readdir(outside), [], `${boundary} replacement must receive no export payload`)
      assert.ok((await fs.stat(saved)).isDirectory(), `the original ${boundary} directory remains the retained object`)
    } finally {
      fs.open = originalOpen
      syncBuiltinESMExports()
      assert.equal(path.dirname(base), os.tmpdir())
      assert.equal(await fs.realpath(base), base)
      await fs.rm(base, { recursive: true, force: true })
    }
  }
})
