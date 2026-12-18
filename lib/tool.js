import path from 'node:path'
import { asFiniteNumber, asString, errorMessage, isObject, truncate } from './util.js'
import { isRealPathWithin, isWithinWorkspace, normalizeCwd } from './workspace.js'
import { flattenRuns } from './indexer.js'
import { exportAudit } from './export.js'
import { renderRead, renderTree } from './render.js'

const ACTIONS = ['tree', 'read', 'export']

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: 'tree lists subagents; read returns one transcript or external boundary; export writes an audit bundle.',
    },
    session_id: {
      type: 'string',
      description: 'Root session id to audit. Defaults to the current session.',
    },
    child_id: {
      type: 'string',
      description: 'Child session id for action=read.',
    },
    name: {
      type: 'string',
      description: 'Child name for action=read, as an alternative to child_id.',
    },
    out_dir: {
      type: 'string',
      description: 'Export directory relative to the working directory. Defaults to a timestamped subdirectory.',
    },
    max_chars: {
      type: 'integer',
      minimum: 1_000,
      maximum: 200_000,
      description: 'Maximum Markdown characters returned by action=read.',
    },
  },
}

/**
 * Register the model-facing `subagent_audit` tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{
 *   config: ReturnType<typeof import('./config.js').resolveConfig>,
 *   indexer: { buildTree: (id: string, options?: { maxDepth?: number }) => Promise<Record<string, any>> },
 *   logger?: { warn?: (message: string) => void },
 * }} options
 */
export function registerAuditTool(ctx, { config, indexer, logger = console }) {
  ctx.effect(() => ctx.tools.register({
    name: config.toolName,
    description: 'Audit subagent runs for a session. `tree` lists native and external children; `read` returns one native trace or an external boundary; `export` writes a JSONL/Markdown audit bundle inside the working directory. Only sessions of the current working directory can be audited. External providers expose only their input and final answer, never internal reasoning or tool calls.',
    parameters: PARAMETERS,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
    },
    timeoutMs: 120_000,
    execute: async (args, exec) => {
      const parsed = isObject(args) ? args : {}
      const action = asString(parsed.action)
      if (action === undefined || !ACTIONS.includes(action)) {
        throw new Error(`subagent_audit: action must be one of ${ACTIONS.join(', ')}`)
      }

      const sessionId = asString(parsed.session_id) ?? asString(exec?.agent?.id)
      if (sessionId === undefined) {
        throw new Error('subagent_audit: session_id is required when the caller has no current session')
      }
      // Sessions are scoped to the calling session's recorded working directory; a caller
      // without one cannot authorize any target.
      const callerCwd = asString(exec?.agent?.session?.header?.cwd)
      if (callerCwd === undefined) {
        throw new Error('subagent_audit: the calling session has no working directory, so no session can be audited')
      }
      const signal = exec?.signal

      const root = await indexer.buildTree(sessionId, { maxDepth: config.maxDepth, callerCwd, signal })
      signal?.throwIfAborted()

      if (action === 'tree') return renderTree(root, config.maxTreeChars)

      if (action === 'read') {
        const run = findRun(root, parsed)
        if (run === undefined) {
          throw new Error('subagent_audit: child not found; run action=tree to list child ids and names')
        }
        const requested = asFiniteNumber(parsed.max_chars) ?? config.maxReadChars
        const maxChars = Math.min(200_000, Math.max(1_000, Math.trunc(requested)))
        const notices = incompleteNotices(root.limits)
        const prefix = notices.length ? `Audit incomplete: ${notices.join('; ')}.\n\n` : ''
        return prefix + renderRead(run, Math.max(1, maxChars - prefix.length))
      }

      const cwd = resolveWorkingDirectory(ctx, exec)
      if (!isWithinWorkspace(callerCwd, cwd) || !(await isRealPathWithin(callerCwd, cwd))) {
        throw new Error('subagent-audit: the effective working directory is outside the caller workspace')
      }
      const outDir = asString(parsed.out_dir)
      let result
      try {
        result = await exportAudit({ root, cwd, outDir, config, signal, workspace: callerCwd })
      } catch (error) {
        logger?.warn?.(`subagent-audit: export failed: ${errorMessage(error)}`)
        if (isSafeExportMessage(errorMessage(error))) throw error
        throw new Error('subagent-audit: audit export failed')
      }
      return exportSummary(root, result, cwd)
    },
  }), 'subagent-audit: tool')
}

/**
 * @param {Record<string, any>} root
 * @param {Record<string, unknown>} args
 */
function findRun(root, args) {
  const childId = asString(args.child_id)
  const name = asString(args.name)
  if (childId === undefined && name === undefined) return undefined
  const runs = flattenRuns(root)
  if (childId !== undefined) {
    return runs.find(run => run.id === childId) ?? runs.find(run => run.name === childId)
  }
  return runs.find(run => run.name === name)
    ?? runs.find(run => run.label === name)
    ?? runs.find(run => run.id === name)
}

/** @param {import('@deepseek-ai/cordis').Context} ctx @param {any} exec */
export function resolveWorkingDirectory(ctx, exec) {
  const workingDirectory = ctx.get('workingDirectory')
  const session = exec?.agent?.session
  if (workingDirectory !== undefined && session !== undefined) {
    try {
      const directory = workingDirectory.get(session)
      if (typeof directory === 'string' && directory !== '') return directory
    } catch {
      // Fall back to the session header / process directory.
    }
  }
  const headerCwd = exec?.agent?.session?.header?.cwd
  if (typeof headerCwd === 'string' && headerCwd !== '') return headerCwd
  return process.cwd()
}

/**
 * @param {Record<string, any>} root
 * @param {{ directory: string, counts: Record<string, number> }} result
 * @param {string} cwd
 */
function exportSummary(root, result, cwd) {
  const relative = value => {
    const next = path.relative(cwd, value)
    return next === '' ? value : next
  }
  const directory = relative(result.directory)
  const counts = result.counts
  const lines = [
    `Exported subagent audit for session ${root.id}.`,
    `Runs: ${counts.runs} (native ${counts.native}, external ${counts.external}, untraced ${counts.untraced}).`,
    `Directory: ${directory}`,
    `Manifest: ${relative(path.join(result.directory, 'manifest.json'))}`,
    `Parent chat: ${relative(path.join(result.directory, 'parent.chat.md'))}`,
    `Enriched JSONL: ${relative(path.join(result.directory, 'parent.enriched.jsonl'))}`,
    `Runs JSONL: ${relative(path.join(result.directory, 'subagents.jsonl'))}`,
  ]
  const notices = incompleteNotices(root.limits)
  if (notices.length) lines.push(`Audit incomplete: ${notices.join('; ')}.`)
  if (counts.native > 0) lines.push('Native child traces are under subagents/<childId>.chat.md and .raw.jsonl.')
  if (counts.external > 0) lines.push('External children have no internal trace by design; their input and final answer are in the bundle.')
  const cut = truncate(lines.join('\n'), 8_000)
  return cut.text
}


/** Model-safe completeness summary shared by read and export. */
function incompleteNotices(limits) {
  const notices = []
  if (limits?.depthTruncated) notices.push('depth limit reached')
  if (limits?.runsTruncated) notices.push('run limit reached')
  if (limits?.correlationTruncated) notices.push('delegation correlation limit reached')
  if (limits?.liveStoreTruncated) {
    const reasons = Array.isArray(limits.liveStore?.reasons) ? limits.liveStore.reasons : []
    const allowed = reasons.filter(reason => ['bytes', 'records', 'corrupt', 'schema-invalid', 'degraded', 'read-failed'].includes(reason))
    notices.push(`live store incomplete: ${allowed.join(', ') || 'unknown'}`)
  }
  return notices
}

/** @param {string} message */
function isSafeExportMessage(message) {
  return message.startsWith('out_dir ')
    || message.startsWith('export working directory')
    || message.startsWith('audit bundle exceeds')
    || message.startsWith('export path escaped')
    || message.startsWith('cannot create the export directory')
}
