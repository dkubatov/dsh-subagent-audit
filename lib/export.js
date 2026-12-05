import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { safeFilePart } from './util.js'
import { flattenRuns } from './indexer.js'
import { renderChildMarkdown, renderParentMarkdown } from './render.js'
import { isWithinWorkspace, normalizeCwd, safeRelativeDirectory } from './workspace.js'

/**
 * Resolve a new export directory strictly inside the working directory.
 *
 * A model-supplied `out_dir` must be relative, may not contain `..`, and its
 * parent must already exist inside the workspace. The final path must not
 * exist: exports never update or overwrite an existing directory.
 *
 * @param {string} cwd
 * @param {string | undefined} outDir
 * @param {ReturnType<typeof import('./config.js').resolveConfig>} config
 * @param {number} now
 */
export async function resolveExportDir(cwd, outDir, config, now = Date.now()) {
  const root = normalizeCwd(cwd)
  if (root === undefined) throw new Error('export working directory is invalid')

  let target
  if (outDir !== undefined) {
    const relative = safeRelativeDirectory(outDir)
    if (relative === undefined) {
      throw new Error('out_dir must be a relative path inside the working directory')
    }
    target = path.resolve(root, relative)
    if (target === root || !isWithinWorkspace(root, target)) {
      throw new Error('out_dir must be a new subdirectory inside the working directory')
    }
    const parent = path.dirname(target)
    const realRoot = await realpath(root).catch(() => root)
    let realParent
    try {
      realParent = await realpath(parent)
    } catch {
      throw new Error('out_dir parent must already exist inside the working directory')
    }
    if (!isWithinWorkspace(realRoot, realParent)) {
      throw new Error('out_dir resolves outside the working directory')
    }
    try {
      await lstat(target)
      throw new Error('out_dir already exists; choose a new directory')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  } else {
    const name = `${config.exportDirName}-${timestamp(now)}-${randomBytes(4).toString('hex')}`
    target = path.join(root, name)
  }

  return target
}

/**
 * Write one fresh audit bundle. No existing directory is reused, every file is
 * created exclusively (never following a pre-existing symlink), and a failure
 * removes only paths this export created. The bundle carries its own
 * `.gitignore`.
 *
 * @param {{
 *   root: Record<string, any>,
 *   cwd: string,
 *   outDir?: string,
 *   config: ReturnType<typeof import('./config.js').resolveConfig>,
 *   now?: number,
 *   signal?: AbortSignal,
 * }} input
 */
export async function exportAudit({ root, cwd, outDir, config, now = Date.now(), signal }) {
  signal?.throwIfAborted()
  const directory = await resolveExportDir(cwd, outDir, config, now)
  const exclusiveFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  signal?.throwIfAborted()

  try {
    await mkdir(directory, { recursive: false, mode: 0o700 })
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error('out_dir already exists; choose a new directory')
    throw new Error('cannot create the export directory')
  }
  await ensurePrivateDirectory(directory)
  const directoryReal = await realpath(directory)

  const createdFiles = []
  const createdDirs = []

  /** @param {string} relative @returns {string} */
  const absolute = (relative) => {
    const value = path.join(directory, relative)
    if (!isWithinWorkspace(directory, value) || value === directory) {
      throw new Error('export path escaped the bundle directory')
    }
    return value
  }

  /**
   * @param {string} relative
   * @param {string} text
   */
  const writeExclusive = async (relative, text) => {
    signal?.throwIfAborted()
    await assertDirectoryIdentity(directory, directoryReal)
    const target = absolute(relative)
    const handle = await open(target, exclusiveFlags, 0o600)
    createdFiles.push(target)
    try {
      await handle.writeFile(text, 'utf8')
    } finally {
      await handle.close()
    }
    await requireMode(target, 0o600)
  }

  try {
    const runs = flattenRuns(root)
    for (const run of runs) {
      const part = safeFilePart(run.id)
      run.trace.chatPath = run.trace.available ? `subagents/${part}.chat.md` : null
      run.trace.rawPath = run.trace.available ? `subagents/${part}.raw.jsonl` : null
    }

    const files = {
      manifest: 'manifest.json',
      gitignore: '.gitignore',
      parentRaw: 'parent.raw.jsonl',
      parentEnriched: 'parent.enriched.jsonl',
      parentChat: 'parent.chat.md',
      subagents: 'subagents.jsonl',
    }

    const counts = root.counts ?? countFallback(runs)
    let totalBytes = 0
    /** @param {string} relative @param {string} text */
    const budget = (relative, text) => {
      const bytes = Buffer.byteLength(text)
      if (totalBytes + bytes > config.maxExportBytes) {
        throw new Error('audit bundle exceeds the export size limit')
      }
      totalBytes += bytes
      return [relative, text]
    }

    const rootFiles = [
      budget(files.gitignore, '*\n'),
      budget(files.parentRaw, jsonl(root.events)),
      budget(files.parentEnriched, jsonl(enrichParentEvents(root.events, runs))),
      budget(files.parentChat, renderParentMarkdown(root, runs)),
      budget(files.subagents, jsonl(runs.map(serializeRun))),
    ]

    const childFiles = []
    for (const run of runs) {
      if (!run.trace.available || !Array.isArray(run.session?.events)) continue
      const part = safeFilePart(run.id)
      childFiles.push(budget(`subagents/${part}.raw.jsonl`, jsonl(run.session.events)))
      childFiles.push(budget(`subagents/${part}.chat.md`, renderChildMarkdown(run)))
    }

    const manifest = {
      format: 'dsh-subagent-audit/v1',
      generatedAt: new Date(now).toISOString(),
      root: {
        sessionId: root.id,
        title: root.title ?? null,
        cwd: root.cwd ?? root.header?.cwd ?? null,
        events: root.events.length,
        ownEventCount: root.ownEventCount ?? root.events.length,
        inheritedEventCount: root.inheritedEventCount ?? 0,
      },
      counts,
      limits: root.limits ?? null,
      files,
      runs: runs.map(run => ({
        childId: run.id,
        parentId: run.parentId,
        runId: run.runId,
        name: run.name,
        label: run.label,
        mode: run.mode,
        local: run.local,
        provider: run.provider,
        status: run.status,
        traceAvailable: run.trace.available,
        traceReason: run.trace.reason,
        chatPath: run.trace.chatPath,
        rawPath: run.trace.rawPath,
        activations: Array.isArray(run.runs) ? run.runs.length : 0,
      })),
    }
    const manifestFile = budget(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`)

    for (const [relative, text] of [...rootFiles, manifestFile]) {
      await writeExclusive(relative, text)
    }

    if (childFiles.length > 0) {
      const subagentsDir = path.join(directory, 'subagents')
      await mkdir(subagentsDir, { recursive: false, mode: 0o700 })
      createdDirs.push(subagentsDir)
      await ensurePrivateDirectory(subagentsDir)
      const subagentsReal = await realpath(subagentsDir)
      for (const [relative, text] of childFiles) {
        await assertDirectoryIdentity(subagentsDir, subagentsReal)
        await writeExclusive(relative, text)
      }
    }

    return { directory, files, counts, runs }
  } catch (error) {
    await cleanupCreated(createdFiles, createdDirs, directory, directoryReal)
    throw error
  }
}

/**
 * Add machine-readable audit links to the parent's raw events.
 * @param {readonly Record<string, any>[]} events
 * @param {readonly Record<string, any>[]} runs
 */
export function enrichParentEvents(events, runs) {
  const byCall = new Map()
  const byChild = new Map()
  for (const run of runs) {
    byChild.set(run.id, run)
    const activations = Array.isArray(run.runs) ? run.runs : []
    for (const activation of activations) {
      const callId = activation.input?.toolCallId
      if (typeof callId === 'string' && callId !== '') byCall.set(callId, { run, activation })
    }
    if (typeof run.toolCall?.callId === 'string' && run.toolCall.callId !== '' && !byCall.has(run.toolCall.callId)) {
      byCall.set(run.toolCall.callId, { run, activation: null })
    }
  }

  return events.map((event) => {
    let audit
    if (event?.type === 'tool/call') {
      const entry = byCall.get(String(event.data?.callId ?? ''))
      if (entry !== undefined) {
        audit = {
          kind: 'tool-call',
          childId: entry.run.id,
          runId: entry.activation?.runId ?? entry.run.runId,
          name: entry.run.name,
          label: entry.run.label,
          mode: entry.run.mode,
          local: entry.run.local,
          traceAvailable: entry.run.trace.available,
          traceReason: entry.run.trace.reason,
        }
      }
    } else if (event?.type === 'subagent/catalog') {
      const run = byChild.get(String(event.data?.childId ?? ''))
      if (run !== undefined) {
        audit = {
          kind: 'catalog',
          childId: run.id,
          name: run.name,
          label: run.label,
          mode: run.mode,
          traceAvailable: run.trace.available,
          traceReason: run.trace.reason,
          activations: Array.isArray(run.runs) ? run.runs.length : 0,
        }
      }
    } else if (event?.type === 'user/message' && event.data?.source?.kind === 'subagent-settled') {
      const run = byChild.get(String(event.data.source.senderSessionId ?? ''))
      if (run !== undefined) {
        const activation = activationForSettlement(run, event)
        audit = {
          kind: 'settlement',
          childId: run.id,
          runId: activation?.runId ?? null,
          stopReason: activation?.output?.stopReason ?? run.output?.stopReason ?? null,
          traceAvailable: run.trace.available,
          traceReason: run.trace.reason,
        }
      }
    }
    return audit === undefined ? event : { ...event, audit }
  })
}

/**
 * Match a settlement notice to the activation it follows.
 * @param {Record<string, any>} run
 * @param {Record<string, any>} event
 */
function activationForSettlement(run, event) {
  const time = Number.isFinite(event.time) ? event.time : undefined
  const stopReason = event.data?.source?.stopReason ?? null
  let best = null
  for (const activation of Array.isArray(run.runs) ? run.runs : []) {
    const endedAt = activation.endedAt
    if (!Number.isFinite(endedAt)) continue
    if (time !== undefined && endedAt > time) continue
    if (stopReason !== null && activation.output?.stopReason !== null
      && activation.output?.stopReason !== undefined
      && activation.output.stopReason !== stopReason) continue
    if (best === null || endedAt >= best.endedAt) best = activation
  }
  return best
}

/** @param {Record<string, any>} run */
export function serializeRun(run) {
  return {
    childId: run.id,
    parentId: run.parentId,
    runId: run.runId,
    name: run.name,
    label: run.label,
    mode: run.mode,
    local: run.local,
    provider: run.provider,
    providerSource: run.providerSource,
    status: run.status,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    toolCall: run.toolCall,
    input: run.input,
    output: run.output,
    runs: Array.isArray(run.runs) ? run.runs : [],
    trace: {
      available: run.trace.available,
      reason: run.trace.reason,
      error: run.trace.error,
      eventCount: run.trace.eventCount,
      ownEventCount: run.trace.ownEventCount ?? null,
      inheritedEventCount: run.trace.inheritedEventCount ?? 0,
      chatPath: run.trace.chatPath ?? null,
      rawPath: run.trace.rawPath ?? null,
    },
    children: Array.isArray(run.children) ? run.children.map(child => child.id) : [],
  }
}

/** @param {readonly Record<string, any>[]} runs */
function countFallback(runs) {
  return {
    runs: runs.length,
    native: runs.filter(run => run.trace.available).length,
    external: runs.filter(run => run.trace.reason === 'external-provider').length,
    untraced: runs.filter(run => !run.trace.available && run.trace.reason !== 'external-provider').length,
    activations: runs.reduce((sum, run) => sum + (Array.isArray(run.runs) ? run.runs.length : 0), 0),
  }
}

/**
 * @param {readonly string[]} files
 * @param {readonly string[]} dirs
 * @param {string} root
 * @param {string} rootReal
 */
async function cleanupCreated(files, dirs, root, rootReal) {
  for (const file of [...files].reverse()) {
    try {
      const parent = path.dirname(file)
      const parentReal = await realpath(parent)
      if (parentReal === rootReal || dirs.some(dir => path.resolve(dir) === path.resolve(parent) && parentReal === path.resolve(dir))) {
        await unlink(file)
      }
    } catch {
      // Only paths still inside the export directory identity are removed.
    }
  }
  for (const dir of [...dirs].reverse()) {
    try {
      if (await realpath(dir) === path.resolve(dir)) await rmdir(dir)
    } catch {
      // A foreign entry or swapped directory makes cleanup fail; never recurse.
    }
  }
  try {
    if (await realpath(root) === rootReal) await rmdir(root)
  } catch {
    // Leave a non-empty or substituted directory for the operator.
  }
}

/** @param {string} directory */
async function ensurePrivateDirectory(directory) {
  const info = await lstat(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('cannot create the export directory')
  }
  await requireMode(directory, 0o700)
}

/**
 * @param {string} directory
 * @param {string} expectedReal
 */
async function assertDirectoryIdentity(directory, expectedReal) {
  const info = await lstat(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('export directory changed during the export')
  }
  if (await realpath(directory) !== expectedReal) {
    throw new Error('export directory changed during the export')
  }
}

/** @param {string} target @param {number} mode */
async function requireMode(target, mode) {
  if (process.platform === 'win32') return
  try {
    await chmod(target, mode)
  } catch {
    throw new Error('cannot enforce private export permissions')
  }
  const info = await lstat(target)
  if (info.isSymbolicLink() || (info.mode & 0o077) !== 0) {
    throw new Error('cannot enforce private export permissions')
  }
}

/** @param {readonly unknown[]} records */
function jsonl(records) {
  if (records.length === 0) return ''
  return `${records.map(record => JSON.stringify(record)).join('\n')}\n`
}

/** @param {number} now */
function timestamp(now) {
  const date = new Date(now)
  const pad = value => String(value).padStart(2, '0')
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('')
}
