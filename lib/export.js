import { access, mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isObject, safeFilePart } from './util.js'
import { flattenRuns } from './indexer.js'
import { renderChildMarkdown, renderParentMarkdown } from './render.js'

/**
 * Resolve an export directory and require it to stay inside the working
 * directory. The check is lexical first and then follows the nearest existing
 * ancestor so a symlinked parent cannot escape the workspace.
 *
 * @param {string} cwd
 * @param {string | undefined} outDir
 * @param {ReturnType<typeof import('./config.js').resolveConfig>} config
 * @param {number} now
 */
export async function resolveExportDir(cwd, outDir, config, now = Date.now()) {
  const root = path.resolve(cwd)
  const name = outDir ?? `${config.exportDirName}-${timestamp(now)}`
  const target = path.resolve(root, name)
  if (target === root) throw new Error('out_dir must be a subdirectory of the working directory')
  if (!target.startsWith(`${root}${path.sep}`)) {
    throw new Error('out_dir must stay inside the working directory')
  }

  const realRoot = await realpath(root).catch(() => root)
  let probe = target
  for (;;) {
    try {
      await access(probe)
      break
    } catch {
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
  }
  const realProbe = await realpath(probe).catch(() => probe)
  if (realProbe !== realRoot && !realProbe.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error('out_dir resolves outside the working directory')
  }
  return target
}

/**
 * Write the audit bundle for one root session.
 *
 * An existing `out_dir` is accepted only when it already holds an audit
 * bundle; other existing content is never overwritten. The bundle carries its
 * own `.gitignore` so raw session logs are not committed by accident.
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
  const directory = await resolveExportDir(cwd, outDir, config, now)
  await assertExportTarget(directory)
  signal?.throwIfAborted()
  await mkdir(directory, { recursive: true })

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

  /** @param {string} name @param {string} text */
  const write = async (name, text) => {
    signal?.throwIfAborted()
    await writeFile(path.join(directory, name), text, 'utf8')
  }

  await write(files.gitignore, '*\n')
  await write(files.parentRaw, jsonl(root.events))
  await write(files.parentEnriched, jsonl(enrichParentEvents(root.events, runs)))
  await write(files.parentChat, renderParentMarkdown(root, runs))
  await write(files.subagents, jsonl(runs.map(serializeRun)))

  for (const run of runs) {
    if (!run.trace.available || !Array.isArray(run.session?.events)) continue
    const part = safeFilePart(run.id)
    const subagentsDir = path.join(directory, 'subagents')
    signal?.throwIfAborted()
    await mkdir(subagentsDir, { recursive: true })
    await write(`subagents/${part}.raw.jsonl`, jsonl(run.session.events))
    await write(`subagents/${part}.chat.md`, renderChildMarkdown(run))
  }

  const counts = root.counts ?? {
    runs: runs.length,
    native: runs.filter(run => run.trace.available).length,
    external: runs.filter(run => run.trace.reason === 'external-provider').length,
    untraced: runs.filter(run => !run.trace.available && run.trace.reason !== 'external-provider').length,
  }
  const manifest = {
    format: 'dsh-subagent-audit/v1',
    generatedAt: new Date(now).toISOString(),
    root: {
      sessionId: root.id,
      title: root.title ?? null,
      cwd: root.cwd ?? root.header?.cwd ?? null,
      events: root.events.length,
    },
    counts,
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
    })),
  }
  await write(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`)

  return { directory, files, counts, runs }
}

/**
 * Refuse to write into an existing directory that is not a previous audit
 * bundle, so a chosen `out_dir` can never replace project files.
 * @param {string} directory
 */
export async function assertExportTarget(directory) {
  let entries
  try {
    entries = await readdir(directory)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (entries.length === 0) return
  let manifest
  try {
    manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'))
  } catch {
    manifest = null
  }
  if (!isObject(manifest) || manifest.format !== 'dsh-subagent-audit/v1') {
    throw new Error('out_dir already exists and is not an audit export; choose an empty or new directory')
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
    if (typeof run.toolCall?.callId === 'string' && run.toolCall.callId !== '') {
      byCall.set(run.toolCall.callId, run)
    }
  }

  return events.map((event) => {
    let audit
    if (event?.type === 'tool/call') {
      const run = byCall.get(String(event.data?.callId ?? ''))
      if (run !== undefined) {
        audit = {
          kind: 'tool-call',
          childId: run.id,
          runId: run.runId,
          name: run.name,
          label: run.label,
          mode: run.mode,
          local: run.local,
          traceAvailable: run.trace.available,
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
        }
      }
    } else if (event?.type === 'user/message' && event.data?.source?.kind === 'subagent-settled') {
      const run = byChild.get(String(event.data.source.senderSessionId ?? ''))
      if (run !== undefined) {
        audit = {
          kind: 'settlement',
          childId: run.id,
          stopReason: run.output?.stopReason ?? null,
          traceAvailable: run.trace.available,
        }
      }
    }
    return audit === undefined ? event : { ...event, audit }
  })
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
