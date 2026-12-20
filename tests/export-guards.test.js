import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { exportAudit } from '../lib/export.js'

function rootFor(directory) {
  return {
    id: 'guard-root',
    header: { id: 'guard-root', cwd: directory },
    events: [],
    ownEventCount: 0,
    inheritedEventCount: 0,
    children: [],
    counts: { runs: 0, native: 0, external: 0, untraced: 0, activations: 0 },
  }
}

function configFor(directory) {
  return resolveConfig({ dataDir: path.join(directory, 'state') })
}

async function withRestoredFs(callback) {
  try {
    await callback()
  } finally {
    fs.open = originalOpen
    fs.lstat = originalLstat
    fs.stat = originalStat
    fs.realpath = originalRealpath
    syncBuiltinESMExports()
  }
}

const originalOpen = fs.open
const originalLstat = fs.lstat
const originalStat = fs.stat
const originalRealpath = fs.realpath

test('export refuses descriptor-relative mode when its platform guard fails', { skip: process.platform !== 'linux' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-export-platform-'))
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    await assert.rejects(
      () => exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'out', config: configFor(directory) }),
      /secure descriptor-relative export is unavailable/,
    )
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('export rejects a workspace/effective-cwd mismatch before writing', { skip: process.platform !== 'linux' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-export-workspace-'))
  const workspace = path.join(directory, 'workspace')
  const outside = path.join(directory, 'outside')
  try {
    await fs.mkdir(workspace)
    await fs.mkdir(outside)
    await assert.rejects(
      () => exportAudit({ root: rootFor(directory), cwd: outside, workspace, outDir: 'out', config: configFor(directory) }),
      /out_dir resolves outside the working directory/,
    )
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('export detects parent identity replacement and open failures', { skip: process.platform !== 'linux' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-export-parent-'))
  const workspace = path.join(directory, 'workspace')
  const parent = path.join(workspace, 'parent')
  const other = path.join(directory, 'other')
  try {
    await fs.mkdir(parent, { recursive: true })
    await fs.mkdir(other)
    await withRestoredFs(async () => {
      fs.lstat = async function (file, ...args) {
        if (file === parent) return originalLstat.call(this, other, ...args)
        return originalLstat.call(this, file, ...args)
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: workspace, outDir: 'parent/bundle', config: configFor(directory) }),
        /export directory changed during the export/,
      )
    })

    await withRestoredFs(async () => {
      fs.open = async function (file, ...args) {
        if (typeof file === 'string' && file.startsWith('/proc/self/fd/') && path.basename(file) === 'parent') {
          throw Object.assign(new Error('parent open denied'), { code: 'EACCES' })
        }
        return originalOpen.call(this, file, ...args)
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: workspace, outDir: 'parent/bundle', config: configFor(directory) }),
        /parent open denied/,
      )
    })
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('export closes directory handles on anchoring failures and rejects changed anchors', { skip: process.platform !== 'linux' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-export-anchor-'))
  const regular = path.join(directory, 'regular')
  try {
    await fs.writeFile(regular, 'not a directory', { mode: 0o600 })

    await withRestoredFs(async () => {
      fs.open = async function (file, ...args) {
        if (typeof file === 'string' && file.startsWith('/proc/self/fd/') && path.basename(file) === 'bundle-a') {
          return originalOpen.call(this, regular, 'r')
        }
        return originalOpen.call(this, file, ...args)
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'bundle-a', config: configFor(directory) }),
        /export directory changed during the export/,
      )
    })

    await withRestoredFs(async () => {
      fs.stat = async function (file, ...args) {
        if (typeof file === 'string' && file.startsWith('/proc/self/fd/')) {
          return originalStat.call(this, regular, ...args)
        }
        return originalStat.call(this, file, ...args)
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'bundle-b', config: configFor(directory) }),
        /secure descriptor-relative export is unavailable/,
      )
    })

    await withRestoredFs(async () => {
      fs.realpath = async function (file, ...args) {
        if (typeof file === 'string' && file.startsWith('/proc/self/fd/')) {
          return path.join(directory, 'other-real-path')
        }
        return originalRealpath.call(this, file, ...args)
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'bundle-c', config: configFor(directory) }),
        /export directory changed during the export/,
      )
    })
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('export rejects handles without a stable descriptor', { skip: process.platform !== 'linux' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-export-handle-'))
  try {
    await withRestoredFs(async () => {
      fs.open = async function (file, ...args) {
        if (file === await fs.realpath(directory)) {
          const handle = await originalOpen.call(this, file, ...args)
          return {
            stat: (...values) => handle.stat(...values),
            close: (...values) => handle.close(...values),
          }
        }
        return originalOpen.call(this, file, ...args)
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'bundle', config: configFor(directory) }),
        /secure descriptor-relative export is unavailable/,
      )
    })
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('export rejects an identity change after opening the bundle', { skip: process.platform !== 'linux' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-export-bundle-'))
  try {
    await withRestoredFs(async () => {
      fs.open = async function (file, ...args) {
        const handle = await originalOpen.call(this, file, ...args)
        if (typeof file !== 'string' || !file.startsWith('/proc/self/fd/') || path.basename(file) !== 'bundle') return handle
        let stats = 0
        return {
          get fd() { return handle.fd },
          async stat(options) {
            stats += 1
            const info = await handle.stat(options)
            return stats === 2
              ? new Proxy(info, { get(target, property) { return property === 'ino' ? target.ino + 1n : Reflect.get(target, property) } })
              : info
          },
          chmod: (...values) => handle.chmod(...values),
          close: (...values) => handle.close(...values),
        }
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'bundle', config: configFor(directory) }),
        /export directory changed during the export/,
      )
    })
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('export surfaces handle permission failures and swallows close failures', { skip: process.platform !== 'linux' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-export-permissions-'))
  try {
    await withRestoredFs(async () => {
      fs.open = async function (file, ...args) {
        const handle = await originalOpen.call(this, file, ...args)
        if (typeof file !== 'string' || !file.startsWith('/proc/self/fd/') || path.basename(file) !== 'parent.raw.jsonl') return handle
        return {
          get fd() { return handle.fd },
          stat: (...values) => handle.stat(...values),
          chmod: async () => { throw new Error('chmod denied') },
          writeFile: (...values) => handle.writeFile(...values),
          close: (...values) => handle.close(...values),
        }
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'bundle', config: configFor(directory) }),
        /cannot enforce private export permissions/,
      )
    })

    await withRestoredFs(async () => {
      const workspaceReal = await originalRealpath.call(fs, directory)
      fs.open = async function (file, ...args) {
        const handle = await originalOpen.call(this, file, ...args)
        if (file !== workspaceReal) return handle
        return {
          get fd() { return handle.fd },
          stat: (...values) => handle.stat(...values),
          close: async () => { throw new Error('close failed') },
        }
      }
      syncBuiltinESMExports()
      const result = await exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'bundle-ok', config: configFor(directory) })
      assert.match(result.directory, /bundle-ok$/)
      assert.ok((await fs.stat(path.join(result.directory, 'manifest.json'))).isFile())
    })
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('export rejects a descriptor-resolved directory outside the workspace', { skip: process.platform !== 'linux' }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-export-escape-'))
  try {
    await withRestoredFs(async () => {
      let descriptorRealpaths = 0
      fs.realpath = async function (file, ...args) {
        if (typeof file === 'string' && file.startsWith('/proc/self/fd/')) {
          descriptorRealpaths += 1
          if (descriptorRealpaths === 3) return path.join(os.tmpdir(), 'escaped-audit-bundle')
        }
        return originalRealpath.call(this, file, ...args)
      }
      syncBuiltinESMExports()
      await assert.rejects(
        () => exportAudit({ root: rootFor(directory), cwd: directory, outDir: 'bundle', config: configFor(directory) }),
        /out_dir resolves outside the working directory/,
      )
    })
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})
