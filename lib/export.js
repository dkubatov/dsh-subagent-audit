import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises'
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
  // Retain the identity of the already-authorized parent. A realpath string
  // alone cannot detect a directory replaced at the same pathname.
  const workspaceReal = await realpath(cwd)
  const targetParent = path.dirname(directory)
  const parentReal = await realpath(targetParent)
  if (!isWithinWorkspace(workspaceReal, parentReal)) throw new Error('out_dir resolves outside the working directory')
  const parentIdentity = await directoryIdentity(targetParent)
  const exclusiveFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  signal?.throwIfAborted()

  try {
    await mkdir(directory, { recursive: false, mode: 0o700 })
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error('out_dir already exists; choose a new directory')
    throw new Error('cannot create the export directory')
  }
  const createdFiles = []
  const createdDirs = []
  let rootIdentity
  let directoryReal

  try {
    // On mismatch do not even chmod or clean up the new path: it may now
    // belong to a different directory tree.
    await assertDirectoryIdentity(targetParent, parentReal, parentIdentity)
    rootIdentity = await directoryIdentity(directory)
    directoryReal = await realpath(directory)
    if (!isWithinWorkspace(workspaceReal, directoryReal)) {
      rootIdentity = undefined
      throw new Error('out_dir resolves outside the working directory')
    }
    await ensurePrivateDirectory(directory, rootIdentity)
    await assertDirectoryIdentity(directory, directoryReal, rootIdentity)

    /** @param {string} relative @returns {string} */
    const absolute = (relative) => {
      const value = path.join(directory, relative)
      if (!isWithinWorkspace(directory, value) || value === directory) {
        throw new Error('export path escaped the bundle directory')
      }
      return value
    }

    /** @param {string} relative @param {string} text */
    const writeExclusive = async (relative, text) => {
      signal?.throwIfAborted()
      await assertDirectoryIdentity(targetParent, parentReal, parentIdentity)
      await assertDirectoryIdentity(directory, directoryReal, rootIdentity)
      const target = absolute(relative)
      const parent = path.dirname(target)
      if (parent !== directory) {
        const entry = createdDirs.find(dir => dir.path === parent)
        if (!entry || !sameIdentity(await directoryIdentity(parent), entry.identity)) {
          throw new Error('export directory changed during the export')
        }
      }
      const handle = await open(target, exclusiveFlags, 0o600)
      try {
        const identity = await handle.stat({ bigint: true })
        createdFiles.push({ path: target, identity })
        await requireHandleMode(handle, 0o600)
        await handle.writeFile(text, 'utf8')
      } finally {
        await handle.close()
      }
    }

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
      budget(files.parentEnriched, jsonl(enrichParentEvents(root.events, runs, root.id))),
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
      await assertDirectoryIdentity(directory, directoryReal, rootIdentity)
      await mkdir(subagentsDir, { recursive: false, mode: 0o700 })
      const subagentsIdentity = await directoryIdentity(subagentsDir)
      createdDirs.push({ path: subagentsDir, identity: subagentsIdentity })
      await ensurePrivateDirectory(subagentsDir, subagentsIdentity)
      const subagentsReal = await realpath(subagentsDir)
      for (const [relative, text] of childFiles) {
        await assertDirectoryIdentity(directory, directoryReal, rootIdentity)
        await assertDirectoryIdentity(subagentsDir, subagentsReal, subagentsIdentity)
        await writeExclusive(relative, text)
      }
    }

    return { directory, files, counts, runs }
  } catch (error) {
    await cleanupCreated(createdFiles, createdDirs, directory, directoryReal, rootIdentity)
    throw error
  }
}

/**
 * Add machine-readable audit links to the parent's raw events.
 * @param {readonly Record<string, any>[]} events
 * @param {readonly Record<string, any>[]} runs
 * @param {string | null} [parentId]
 */
export function enrichParentEvents(events, runs, parentId = runs[0]?.parentId ?? null) {
  const byCall = new Map()
  const byChild = new Map()
  for (const run of runs) {
    if (parentId === null || run.parentId !== parentId) continue
    byChild.set(run.id, byChild.has(run.id) ? null : run)
    const activations = Array.isArray(run.runs) ? run.runs : []
    for (const activation of activations) {
      const callId = activation.input?.toolCallId
      if (activation.input?.correlation === 'exact' && typeof callId === 'string' && callId !== '') {
        byCall.set(callId, byCall.has(callId) ? null : { run, activation })
      }
    }
    if (activations.length === 0 && typeof run.toolCall?.callId === 'string' && run.toolCall.callId !== '') {
      const callId = run.toolCall.callId
      byCall.set(callId, byCall.has(callId) ? null : { run, activation: null })
    }
  }

  const eventCalls = new Set()
  for (const event of events) {
    if (event?.type !== 'tool/call') continue
    const callId = event.data?.callId
    if (typeof callId !== 'string' || callId === '') continue
    if (eventCalls.has(callId) && byCall.has(callId)) byCall.set(callId, null)
    eventCalls.add(callId)
  }

  return events.map((event) => {
    let audit
    if (event?.type === 'tool/call') {
      const entry = byCall.get(String(event.data?.callId ?? ''))
      if (entry != null) {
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
      if (run != null) {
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
      if (run != null) {
        const activation = activationForSettlement(run, event)
        audit = {
          kind: 'settlement',
          childId: run.id,
          runId: activation?.runId ?? null,
          stopReason: event.data.source.stopReason ?? null,
          uncertainty: activation === null ? 'settlement-run-unresolved' : null,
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
  // The DSH settlement source carries senderSessionId, not a run identifier.
  // Neither timestamp nor stop reason proves which activation sent the notice.
  return null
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

/** Compare filesystem object identity, not merely its pathname. */
function sameIdentity(actual, expected) {
  return expected !== undefined && actual.dev === expected.dev && actual.ino === expected.ino
}

async function directoryIdentity(directory) {
  const info = await lstat(directory, { bigint: true })
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('export directory changed during the export')
  }
  return info
}

async function cleanupCreated(files, dirs, root, rootReal, rootIdentity) {
  // If any identity cannot be established, leave the affected objects untouched.
  const rootMatches = async () => {
    await assertDirectoryIdentity(root, rootReal, rootIdentity)
  }
  for (const file of [...files].reverse()) {
    try {
      await rootMatches()
      const parent = path.dirname(file.path)
      if (parent !== root) {
        const dir = dirs.find(entry => entry.path === parent)
        if (!dir || !sameIdentity(await directoryIdentity(parent), dir.identity)) continue
      }
      const actual = await lstat(file.path, { bigint: true })
      if (actual.isFile() && sameIdentity(actual, file.identity)) await unlink(file.path)
    } catch {
      // Never recurse or deliberately remove an object of uncertain identity.
    }
  }
  for (const dir of [...dirs].reverse()) {
    try {
      await rootMatches()
      if (sameIdentity(await directoryIdentity(dir.path), dir.identity)) await rmdir(dir.path)
    } catch {
      // Leave non-empty or substituted directories for the operator.
    }
  }
  try {
    await rootMatches()
    await rmdir(root)
  } catch {
    // Leave a non-empty or substituted directory for the operator.
  }
}

async function ensurePrivateDirectory(directory, expected) {
  const flags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0)
  const handle = await open(directory, flags)
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isDirectory() || !sameIdentity(info, expected)) {
      throw new Error('export directory changed during the export')
    }
    await requireHandleMode(handle, 0o700)
  } finally {
    await handle.close()
  }
}

async function assertDirectoryIdentity(directory, expectedReal, expected) {
  const info = await directoryIdentity(directory)
  if (!sameIdentity(info, expected) || await realpath(directory) !== expectedReal) {
    throw new Error('export directory changed during the export')
  }
}

async function requireHandleMode(handle, mode) {
  if (process.platform === 'win32') return
  try {
    await handle.chmod(mode)
    const info = await handle.stat()
    if ((info.mode & 0o077) !== 0) throw new Error('insecure mode')
  } catch {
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
