import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rmdir, stat, unlink } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { measureJsonValue, safeFilePart } from './util.js'
import { flattenRuns } from './indexer.js'
import { renderChildMarkdownSections, renderParentMarkdownSections } from './render.js'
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
 *   workspace?: string,
 * }} input
 */
export async function exportAudit({ root, cwd, outDir, config, now = Date.now(), signal, workspace = cwd }) {
  signal?.throwIfAborted()
  const directory = await resolveExportDir(cwd, outDir, config, now)
  const targetParent = path.dirname(directory)
  const exclusiveFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  signal?.throwIfAborted()

  const createdFiles = []
  const createdDirs = []
  let parentHandle
  let directoryHandle
  let subagentsHandle
  let parentReal
  let parentIdentity
  let rootIdentity
  let directoryReal

  try {
    const retainedParent = await retainExportParent(workspace, targetParent)
    parentHandle = retainedParent.handle
    parentReal = retainedParent.real
    parentIdentity = retainedParent.identity
    const directoryName = path.basename(directory)
    try {
      await mkdir(descriptorEntry(parentHandle, directoryName), { recursive: false, mode: 0o700 })
    } catch (error) {
      if (error?.code === 'EEXIST') throw new Error('out_dir already exists; choose a new directory')
      throw new Error('cannot create the export directory')
    }

    directoryHandle = await openDirectoryAt(parentHandle, directoryName)
    rootIdentity = await directoryHandle.stat({ bigint: true })
    directoryReal = await realpath(descriptorPath(directoryHandle))
    await assertDirectoryIdentity(targetParent, parentReal, parentIdentity)
    if (!isWithinWorkspace(retainedParent.workspaceReal, directoryReal)) {
      throw new Error('out_dir resolves outside the working directory')
    }
    await ensurePrivateDirectory(directoryHandle, rootIdentity)
    await assertDirectoryIdentity(directory, directoryReal, rootIdentity)
    let totalBytes = 0

    /** @param {string} relative @returns {string} */
    const absolute = (relative) => {
      const value = path.join(directory, relative)
      if (!isWithinWorkspace(directory, value) || value === directory) {
        throw new Error('export path escaped the bundle directory')
      }
      return value
    }

    /** @param {string} relative @param {(writer: Record<string, any>) => Promise<void>} write */
    const writeExclusive = async (relative, write) => {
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
      const parentEntry = parent === directory
        ? { handle: directoryHandle }
        : createdDirs.find(dir => dir.path === parent)
      if (parentEntry?.handle === undefined) throw new Error('export directory changed during the export')
      const handle = await open(descriptorEntry(parentEntry.handle, path.basename(target)), exclusiveFlags, 0o600)
      try {
        const identity = await handle.stat({ bigint: true })
        createdFiles.push({ path: target, name: path.basename(target), parent: parentEntry.handle, identity })
        await requireHandleMode(handle, 0o600)
        const writer = {
          get remainingBytes() {
            return Math.max(0, config.maxExportBytes - totalBytes)
          },
          async write(text) {
            signal?.throwIfAborted()
            const bytes = Buffer.byteLength(text)
            if (bytes > this.remainingBytes) throw new Error('audit bundle exceeds the export size limit')
            totalBytes += bytes
            await handle.writeFile(text, 'utf8')
          },
        }
        await write(writer)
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
    const childFiles = []
    for (const run of runs) {
      if (!run.trace.available || !Array.isArray(run.session?.events)) continue
      const part = safeFilePart(run.id)
      childFiles.push({
        run,
        raw: `subagents/${part}.raw.jsonl`,
        chat: `subagents/${part}.chat.md`,
      })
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
    const enrich = createParentEventEnricher(runs, root.id, root.events)
    await writeExclusive(files.gitignore, writer => writer.write('*\n'))
    await writeExclusive(files.parentRaw, writer => writeJsonl(writer, root.events))
    await writeExclusive(files.parentEnriched, writer => writeJsonl(writer, root.events, enrich))
    await writeExclusive(files.parentChat, writer => writeMarkdown(writer, renderParentMarkdownSections(root, runs)))
    await writeExclusive(files.subagents, writer => writeJsonl(writer, runs, serializeRun))
    await writeExclusive(files.manifest, writer => writeJsonLine(writer, manifest))

    if (childFiles.length > 0) {
      const subagentsDir = path.join(directory, 'subagents')
      await assertDirectoryIdentity(directory, directoryReal, rootIdentity)
      await mkdir(descriptorEntry(directoryHandle, 'subagents'), { recursive: false, mode: 0o700 })
      subagentsHandle = await openDirectoryAt(directoryHandle, 'subagents')
      const subagentsIdentity = await subagentsHandle.stat({ bigint: true })
      createdDirs.push({
        path: subagentsDir,
        name: 'subagents',
        parent: directoryHandle,
        handle: subagentsHandle,
        identity: subagentsIdentity,
      })
      await ensurePrivateDirectory(subagentsHandle, subagentsIdentity)
      const subagentsReal = await realpath(descriptorPath(subagentsHandle))
      for (const childFile of childFiles) {
        await assertDirectoryIdentity(directory, directoryReal, rootIdentity)
        await assertDirectoryIdentity(subagentsDir, subagentsReal, subagentsIdentity)
        await writeExclusive(childFile.raw, writer => writeJsonl(writer, childFile.run.session.events))
        await writeExclusive(childFile.chat, writer => writeMarkdown(writer, renderChildMarkdownSections(childFile.run)))
      }
    }

    return { directory, files, counts, runs }
  } catch (error) {
    if (parentHandle !== undefined) {
      await cleanupCreated(
        createdFiles,
        createdDirs,
        parentHandle,
        path.basename(directory),
        directory,
        directoryReal,
        rootIdentity,
      )
    }
    throw error
  } finally {
    await closeQuietly(subagentsHandle)
    await closeQuietly(directoryHandle)
    await closeQuietly(parentHandle)
  }
}

/**
 * Add machine-readable audit links to the parent's raw events.
 * @param {readonly Record<string, any>[]} events
 * @param {readonly Record<string, any>[]} runs
 * @param {string | null} [parentId]
 */
export function enrichParentEvents(events, runs, parentId = runs[0]?.parentId ?? null) {
  const enrich = createParentEventEnricher(runs, parentId, events)
  return events.map(enrich)
}

function createParentEventEnricher(runs, parentId, events) {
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

  return (event) => {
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
  }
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

async function retainExportParent(workspace, targetParent) {
  if (process.platform !== 'linux' || constants.O_DIRECTORY === undefined || constants.O_NOFOLLOW === undefined) {
    throw new Error('secure descriptor-relative export is unavailable')
  }
  const workspaceReal = await realpath(workspace)
  const parentReal = await realpath(targetParent)
  if (!isWithinWorkspace(workspaceReal, parentReal)) {
    throw new Error('out_dir resolves outside the working directory')
  }

  const relative = path.relative(workspaceReal, parentReal)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('out_dir resolves outside the working directory')
  }
  const segments = relative === '' ? [] : relative.split(path.sep)
  let handle = await open(workspaceReal, directoryFlags())
  try {
    await requireAnchoredDirectory(handle, workspaceReal)
    for (const segment of segments) {
      const next = await openDirectoryAt(handle, segment)
      const previous = handle
      handle = next
      await closeQuietly(previous)
    }
    const identity = await requireAnchoredDirectory(handle, parentReal)
    const pathIdentity = await directoryIdentity(targetParent)
    if (!sameIdentity(pathIdentity, identity)) {
      throw new Error('export directory changed during the export')
    }
    return { handle, identity, real: parentReal, workspaceReal }
  } catch (error) {
    await closeQuietly(handle)
    throw error
  }
}

function directoryFlags() {
  return constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
}

async function openDirectoryAt(parent, name) {
  const handle = await open(descriptorEntry(parent, name), directoryFlags())
  try {
    await requireAnchoredDirectory(handle)
    return handle
  } catch (error) {
    await closeQuietly(handle)
    throw error
  }
}

async function requireAnchoredDirectory(handle, expectedReal) {
  const info = await handle.stat({ bigint: true })
  if (!info.isDirectory()) throw new Error('export directory changed during the export')
  const anchor = descriptorPath(handle)
  const anchored = await stat(anchor, { bigint: true })
  if (!anchored.isDirectory() || !sameIdentity(anchored, info)) {
    throw new Error('secure descriptor-relative export is unavailable')
  }
  if (expectedReal !== undefined && await realpath(anchor) !== expectedReal) {
    throw new Error('export directory changed during the export')
  }
  return info
}

function descriptorPath(handle) {
  if (!Number.isInteger(handle?.fd) || handle.fd < 0) {
    throw new Error('secure descriptor-relative export is unavailable')
  }
  return `/proc/self/fd/${handle.fd}`
}

function descriptorEntry(handle, name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
    throw new Error('export path escaped the bundle directory')
  }
  return `${descriptorPath(handle)}/${name}`
}

async function cleanupCreated(files, dirs, rootParent, rootName, rootPath, rootReal, rootIdentity) {
  const rootMatches = async () => {
    await assertDirectoryIdentity(rootPath, rootReal, rootIdentity)
  }
  for (const file of [...files].reverse()) {
    try {
      await rootMatches()
      const target = descriptorEntry(file.parent, file.name)
      const actual = await lstat(target, { bigint: true })
      if (actual.isFile() && sameIdentity(actual, file.identity)) await unlink(target)
    } catch {
      // Never recurse or deliberately remove an object of uncertain identity.
    }
  }
  for (const dir of [...dirs].reverse()) {
    try {
      await rootMatches()
      const target = descriptorEntry(dir.parent, dir.name)
      const actual = await lstat(target, { bigint: true })
      if (actual.isDirectory() && sameIdentity(actual, dir.identity)) await rmdir(target)
    } catch {
      // Leave non-empty or substituted directories for the operator.
    }
  }
  try {
    await rootMatches()
    const root = descriptorEntry(rootParent, rootName)
    const actual = await lstat(root, { bigint: true })
    if (actual.isDirectory() && sameIdentity(actual, rootIdentity)) await rmdir(root)
  } catch {
    // Leave a non-empty or substituted directory for the operator.
  }
}

async function ensurePrivateDirectory(handle, expected) {
  const info = await requireAnchoredDirectory(handle)
  if (!sameIdentity(info, expected)) {
    throw new Error('export directory changed during the export')
  }
  await requireHandleMode(handle, 0o700)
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

async function closeQuietly(handle) {
  if (handle === undefined) return
  try {
    await handle.close()
  } catch {
    // The operation has already completed or failed; closing must not replace it.
  }
}

async function writeJsonLine(writer, value) {
  const budget = measureJsonValue(value, { maxBytes: Math.max(0, writer.remainingBytes - 1) })
  if (!budget.ok) {
    if (['byte-limit', 'field-limit', 'node-limit'].includes(budget.reason)) {
      throw new Error('audit bundle exceeds the export size limit')
    }
    throw new Error('audit bundle contains unsupported JSON data')
  }
  const text = JSON.stringify(value)
  if (typeof text !== 'string') throw new Error('audit bundle contains unsupported JSON data')
  await writer.write(text)
  await writer.write('\n')
}

async function writeJsonl(writer, records, transform = value => value) {
  for (const record of records) await writeJsonLine(writer, transform(record))
}

async function writeMarkdown(writer, sections) {
  let pending
  for (const section of sections) {
    if (pending !== undefined) {
      await writer.write(pending)
      await writer.write('\n\n')
    }
    pending = section
  }
  if (pending !== undefined) await writer.write(pending.trimEnd())
  await writer.write('\n')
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
