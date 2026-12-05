import {
  asFiniteNumber,
  asString,
  errorMessage,
  isObject,
  textFromContent,
} from './util.js'
import {
  firstUserPrompt,
  lastAssistantContent,
  matchCatalogsToCalls,
  parseCatalog,
  parseDescriptor,
  parseSettlements,
  parseSubagentToolCalls,
  parseTitle,
} from './catalog.js'
import { isWithinWorkspace, normalizeCwd } from './workspace.js'

/** Model-safe reason codes for a session that cannot be audited. */
export const READ_FAILURES = {
  'service-unavailable': 'session log service is unavailable',
  'session-unavailable': 'session log is unavailable',
  'unauthorized': 'session target is outside the caller workspace',
  'limit-exceeded': 'session audit limit exceeded',
}

/** @param {string} id @param {keyof typeof READ_FAILURES} code */
function failed(id, code) {
  return { id, error: READ_FAILURES[code], errorCode: code }
}

const EMPTY_INPUT = Object.freeze({
  prompt: null,
  provider: null,
  llmProvider: null,
  llmProviderSource: null,
  requestedProvider: null,
  model: null,
  modelSource: null,
  modelRequested: null,
  modelResolved: null,
  reasoningEffort: null,
  cwd: null,
  agentPreset: null,
  name: null,
  description: null,
  toolCallId: null,
  correlation: null,
  source: null,
})

const EMPTY_OUTPUT = Object.freeze({
  content: [],
  text: '',
  stopReason: null,
  source: null,
  structured: null,
  diagnostic: null,
})

/**
 * Build an offline/online audit tree from durable session logs plus live
 * lifecycle records.
 *
 * Every read is scoped to the caller's recorded working directory. The root
 * outside it is a hard error; a child outside it is reported without any
 * content or live data. Fork children are parsed only from their own event
 * suffix. The walk is bounded by session/event/depth limits and validates the
 * cancellation signal between steps.
 *
 * @param {{
 *   getSessionQuery: () => any,
 *   config: ReturnType<typeof import('./config.js').resolveConfig>,
 *   store: import('./store.js').JsonlStore,
 *   logger?: { warn?: (message: string) => void },
 * }} options
 */
export function createIndexer({ getSessionQuery, config, store, logger = console }) {
  /**
   * @param {string} rootId
   * @param {{ maxDepth?: number, callerCwd: string, signal?: AbortSignal }} [options]
   */
  async function buildTree(rootId, options = {}) {
    const callerCwd = normalizeCwd(options.callerCwd)
    if (callerCwd === undefined) {
      throw new Error('subagent-audit: callerCwd is required so sessions can be scoped to the caller workspace')
    }
    const signal = options.signal
    signal?.throwIfAborted()

    const sessions = new Map()
    const sessionQuery = getSessionQuery()
    const maxDepth = Math.min(options.maxDepth ?? config.maxDepth, config.maxDepth)
    const limits = {
      sessions: config.maxSessions,
      eventsPerSession: config.maxEventsPerSession,
      depth: maxDepth,
      liveStore: null,
      depthTruncated: false,
      liveStoreTruncated: false,
      duplicateChildren: 0,
      cycleChildren: 0,
    }

    /** @param {string} id */
    const read = async (id) => {
      if (sessions.has(id)) return sessions.get(id)
      signal?.throwIfAborted()
      let value
      if (sessions.size >= config.maxSessions) {
        logger?.warn?.(`subagent-audit: session limit ${config.maxSessions} reached before "${id}"`)
        value = failed(id, 'limit-exceeded')
      } else if (!sessionQuery || typeof sessionQuery.readSession !== 'function') {
        value = failed(id, 'service-unavailable')
      } else {
        sessions.set(id, failed(id, 'session-unavailable'))
        try {
          const snapshot = await sessionQuery.readSession(id)
          signal?.throwIfAborted()
          if (!snapshot || !Array.isArray(snapshot.events)) throw new Error('session snapshot has no event log')
          const header = isObject(snapshot.session) ? snapshot.session : null
          if (!isWithinWorkspace(callerCwd, header?.cwd)) {
            value = failed(id, 'unauthorized')
          } else if (snapshot.events.length > config.maxEventsPerSession) {
            logger?.warn?.(`subagent-audit: session "${id}" has ${snapshot.events.length} events, limit is ${config.maxEventsPerSession}`)
            value = failed(id, 'limit-exceeded')
          } else {
            const inheritedEventCount = Math.max(0, asFiniteNumber(snapshot.inheritedEventCount) ?? 0)
            value = {
              id,
              header,
              events: snapshot.events,
              inheritedEventCount,
              ownEvents: snapshot.events.slice(inheritedEventCount),
            }
          }
        } catch (error) {
          if (error?.name === 'AbortError') throw error
          logger?.warn?.(`subagent-audit: cannot read session "${id}": ${errorMessage(error)}`)
          value = failed(id, 'session-unavailable')
        }
      }
      sessions.set(id, value)
      return value
    }

    const live = await readLiveStore(store, config, signal, logger)
    limits.liveStore = live.meta
    limits.liveStoreTruncated = live.truncated
    const liveByChild = groupLive(live.records)

    const rootSnapshot = await read(rootId)
    if (rootSnapshot.error !== undefined) {
      throw new Error(`cannot read session "${rootId}": ${rootSnapshot.error}`)
    }

    const root = {
      id: rootId,
      header: rootSnapshot.header,
      title: parseTitle(rootSnapshot.ownEvents) ?? null,
      events: rootSnapshot.events,
      ownEventCount: rootSnapshot.ownEvents.length,
      inheritedEventCount: rootSnapshot.inheritedEventCount,
      children: [],
      createdAt: asFiniteNumber(rootSnapshot.header?.createdAt) ?? null,
      cwd: asString(rootSnapshot.header?.cwd) ?? null,
      counts: { runs: 0, native: 0, external: 0, untraced: 0, activations: 0 },
      limits,
    }

    const state = {
      read,
      liveByChild,
      maxDepth,
      signal,
      limits,
      seen: new Set([rootId]),
      ancestors: new Set([rootId]),
      callerCwd,
    }
    root.children = await buildChildren(rootSnapshot, 0, state)
    root.counts = countRuns(root)
    return root
  }

  /**
   * @param {Record<string, any>} parentSnapshot
   * @param {number} depth
   * @param {Record<string, any>} state
   */
  async function buildChildren(parentSnapshot, depth, state) {
    state.signal?.throwIfAborted()
    if (depth >= state.maxDepth) {
      state.limits.depthTruncated = true
      return []
    }

    const ownEvents = parentSnapshot.ownEvents
    const catalogs = parseCatalog(ownEvents)
    const calls = parseSubagentToolCalls(ownEvents, config.subagentToolRegex, config.excludedToolNames)
    const settlements = new Map(parseSettlements(ownEvents).map(item => [item.childId, item]))
    const liveByChild = new Map()
    for (const catalog of catalogs) {
      const entry = liveForParent(state.liveByChild.get(catalog.childId), parentSnapshot.id)
      if (entry !== undefined) liveByChild.set(catalog.childId, { toolCallId: entry.toolCallId })
    }
    const matches = matchCatalogsToCalls({ catalogs, calls, liveByChild })

    const nodes = []

    for (const catalog of catalogs) {
      state.signal?.throwIfAborted()
      const childId = catalog.childId

      if (state.ancestors.has(childId)) {
        state.limits.cycleChildren += 1
        nodes.push(blockedRun({ parentId: parentSnapshot.id, depth, catalog, reason: 'cycle' }))
        continue
      }
      if (state.seen.has(childId)) {
        state.limits.duplicateChildren += 1
        continue
      }
      state.seen.add(childId)

      const childSnapshot = catalog.mode === 'external' ? null : await state.read(childId)
      const foreign = childSnapshot?.errorCode === 'unauthorized'
      const liveEntry = foreign ? undefined : liveForParent(state.liveByChild.get(childId), parentSnapshot.id)

      const node = makeRun({
        parentId: parentSnapshot.id,
        depth,
        catalog,
        childSnapshot,
        settlement: foreign ? undefined : settlements.get(childId),
        live: liveEntry,
        match: foreign ? undefined : matches.get(childId),
        foreign,
      })

      if (childSnapshot !== null && childSnapshot.error === undefined) {
        if (depth + 1 < state.maxDepth) {
          state.ancestors.add(childId)
          node.children = await buildChildren(childSnapshot, depth + 1, state)
          state.ancestors.delete(childId)
        } else if (childSnapshot.ownEvents.some(event => event?.type === 'subagent/catalog')) {
          state.limits.depthTruncated = true
        }
      }
      nodes.push(node)
    }

    // Live runs can exist without a durable catalog row (for example when the
    // plugin was loaded after the parent catalog was compacted). They are still
    // accepted only when their own parentSessionId equals this authorized parent.
    for (const [childId, entry] of state.liveByChild) {
      const liveEntry = liveForParent(entry, parentSnapshot.id)
      if (liveEntry === undefined || state.seen.has(childId)) continue
      state.seen.add(childId)
      const childSnapshot = liveEntry.local === false ? null : await state.read(childId)
      const foreign = childSnapshot?.errorCode === 'unauthorized'
      if (foreign) {
        nodes.push(blockedRun({
          parentId: parentSnapshot.id,
          depth,
          catalog: { childId, mode: liveEntry.local === false ? 'external' : 'unknown', name: null, label: null, createdAt: liveEntry.startedAt, seq: null, time: null },
          reason: 'unauthorized',
        }))
        continue
      }
      nodes.push(makeRun({
        parentId: parentSnapshot.id,
        depth,
        catalog: {
          childId,
          createdAt: liveEntry.startedAt,
          mode: liveEntry.local === false ? 'external' : 'unknown',
          label: null,
          name: null,
          seq: null,
          time: null,
        },
        childSnapshot,
        settlement: settlements.get(childId),
        live: liveEntry,
        match: undefined,
        foreign: false,
      }))
    }

    return nodes
  }

  return { buildTree }
}

/**
 * Read the bounded live store. A failure is non-fatal for offline audit but is
 * reported in the model-safe root limits instead of silently passing.
 * @param {import('./store.js').JsonlStore} store
 * @param {ReturnType<typeof import('./config.js').resolveConfig>} config
 * @param {AbortSignal | undefined} signal
 * @param {{ warn?: (message: string) => void }} logger
 */
async function readLiveStore(store, config, signal, logger) {
  try {
    if (typeof store?.read === 'function') {
      const result = await store.read({
        signal,
        maxBytes: config.maxStoreBytes,
        maxRecords: config.maxStoreRecords,
      })
      return {
        records: result.records,
        truncated: result.truncated === true,
        meta: {
          bytesRead: result.bytesRead,
          corrupt: result.corrupt,
          truncated: result.truncated === true,
          reasons: result.reasons,
        },
      }
    }
    if (typeof store?.readAll === 'function') {
      const records = await store.readAll()
      return { records, truncated: false, meta: { bytesRead: null, corrupt: 0, truncated: false, reasons: [] } }
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    logger?.warn?.(`subagent-audit: cannot read the live store: ${errorMessage(error)}`)
  }
  return { records: [], truncated: true, meta: { bytesRead: 0, corrupt: 0, truncated: true, reasons: ['read-failed'] } }
}

/**
 * Collapse live start/end records into per-child run history. Runs are joined
 * by runId, so a second activation of the same continuable child never reuses
 * the first run's input or output.
 * @param {readonly Record<string, any>[]} records
 */
export function groupLive(records) {
  const byChild = new Map()
  for (const record of records) {
    if (!isObject(record) || typeof record.childId !== 'string') continue
    if (record.kind !== 'start' && record.kind !== 'end') continue
    let entry = byChild.get(record.childId)
    if (entry === undefined) {
      entry = { childId: record.childId, runs: [] }
      byChild.set(record.childId, entry)
    }
    const runId = asString(record.runId) ?? null
    if (record.kind === 'start') {
      entry.runs.push({
        runId,
        parentSessionId: asString(record.parentSessionId) ?? null,
        provider: asString(record.provider) ?? null,
        local: typeof record.local === 'boolean' ? record.local : null,
        start: record,
        end: null,
      })
      continue
    }
    const open = [...entry.runs].reverse().find(run => run.end === null
      && run.runId === runId
      && run.parentSessionId === (asString(record.parentSessionId) ?? null))
    if (open !== undefined) {
      open.end = record
    } else {
      entry.runs.push({
        runId,
        parentSessionId: asString(record.parentSessionId) ?? null,
        provider: asString(record.provider) ?? null,
        local: typeof record.local === 'boolean' ? record.local : null,
        start: null,
        end: record,
      })
    }
  }
  for (const entry of byChild.values()) entry.runs.sort(compareRuns)
  return byChild
}

/** @param {Record<string, any>} a @param {Record<string, any>} b */
function compareRuns(a, b) {
  const at = asFiniteNumber(a.start?.at) ?? asFiniteNumber(a.end?.at) ?? 0
  const bt = asFiniteNumber(b.start?.at) ?? asFiniteNumber(b.end?.at) ?? 0
  return at - bt
}

/**
 * Keep only runs that belong to this authorized parent and expose the latest
 * exact tool-call id.
 * @param {{ runs: Record<string, any>[] } | undefined} entry
 * @param {string} parentId
 */
function liveForParent(entry, parentId) {
  if (entry === undefined) return undefined
  const runs = entry.runs.filter(run => run.parentSessionId === parentId)
  if (runs.length === 0) return undefined
  const latest = runs.at(-1)
  const toolCallId = asString(latest?.start?.input?.toolCallId) ?? null
  return {
    childId: entry.childId,
    runs,
    latest,
    toolCallId,
    provider: asString(latest?.start?.provider) ?? asString(latest?.end?.provider) ?? null,
    local: typeof latest?.start?.local === 'boolean'
      ? latest.local
      : typeof latest?.end?.local === 'boolean'
        ? latest.end.local
        : null,
    startedAt: asFiniteNumber(runs[0]?.start?.at) ?? null,
  }
}

/**
 * @param {{ parentId: string, depth: number, catalog: Record<string, any>, reason: string }} input
 */
function blockedRun({ parentId, depth, catalog, reason }) {
  return {
    id: catalog.childId,
    childId: catalog.childId,
    parentId,
    depth,
    runId: null,
    name: catalog.name ?? null,
    label: null,
    mode: catalog.mode ?? 'unknown',
    local: false,
    provider: null,
    providerSource: null,
    status: reason === 'unauthorized' ? 'unauthorized' : 'unavailable',
    createdAt: asFiniteNumber(catalog.createdAt) ?? null,
    startedAt: null,
    endedAt: null,
    toolCall: null,
    input: { ...EMPTY_INPUT },
    output: { ...EMPTY_OUTPUT },
    trace: {
      available: false,
      reason,
      error: null,
      eventCount: 0,
      ownEventCount: 0,
      inheritedEventCount: 0,
    },
    session: null,
    runs: [],
    children: [],
  }
}

/**
 * @param {{
 *   parentId: string,
 *   depth: number,
 *   catalog: Record<string, any>,
 *   childSnapshot: Record<string, any> | null,
 *   settlement: Record<string, any> | undefined,
 *   live: Record<string, any> | undefined,
 *   match: { call: Record<string, any>, confidence: string } | undefined,
 *   foreign: boolean,
 * }} input
 */
function makeRun({ parentId, depth, catalog, childSnapshot, settlement, live, match, foreign }) {
  if (foreign || childSnapshot?.errorCode === 'unauthorized') {
    return blockedRun({ parentId, depth, catalog, reason: 'unauthorized' })
  }

  const traceAvailable = childSnapshot !== null && childSnapshot.error === undefined
  const inheritedEventCount = traceAvailable ? childSnapshot.inheritedEventCount : 0
  const ownEvents = traceAvailable ? childSnapshot.ownEvents : []
  const descriptor = traceAvailable ? parseDescriptor(ownEvents) : undefined
  const liveRuns = live?.runs ?? []
  const runs = liveRuns.map((run, index) => runView(
    run,
    index === liveRuns.length - 1 ? settlement : undefined,
  ))
  const latest = runs.at(-1)
  const local = latest?.local
    ?? (catalog.mode === 'external'
      ? false
      : catalog.mode === 'one-shot' || catalog.mode === 'continuable'
        ? true
        : traceAvailable)

  const call = match?.call ?? syntheticCall(latest)
  const args = isObject(latest?.input?.args)
    ? latest.input.args
    : isObject(call?.args)
      ? call.args
      : {}

  const requestedProvider = asString(args.provider) ?? null
  const liveProvider = asString(latest?.provider) ?? null
  const descriptorProvider = asString(descriptor?.provider) ?? null
  const inferredProvider = inferProvider(call?.toolName)
  const provider = liveProvider ?? descriptorProvider ?? inferredProvider ?? null
  const providerSource = liveProvider !== null
    ? 'live'
    : descriptorProvider !== null
      ? 'descriptor'
      : inferredProvider !== undefined
        ? 'tool-name-inferred'
        : null
  const llmProvider = asString(descriptor?.agentProvider) ?? requestedProvider ?? null
  const llmProviderSource = asString(descriptor?.agentProvider) !== undefined
    ? 'descriptor'
    : requestedProvider !== null
      ? 'tool-call'
      : null

  const prompt = asString(args.prompt)
    ?? (traceAvailable ? firstUserPrompt(ownEvents) : undefined)
    ?? null
  const modelResolved = asString(descriptor?.agentModel) ?? null
  const modelRequested = asString(args.model) ?? null
  const model = modelResolved ?? modelRequested
  const modelSource = modelResolved !== null ? 'resolved' : modelRequested !== null ? 'requested' : null
  const reasoningEffort = asString(descriptor?.agentReasoningEffort)
    ?? asString(args.reasoning_effort)
    ?? asString(args.reasoningEffort)
    ?? null

  const output = latest !== undefined
    ? latest.output
    : buildOutput({ settlement, ownEvents, traceAvailable })
  const status = latest?.status
    ?? output.stopReason
    ?? deriveSessionStatus(ownEvents)
    ?? 'unknown'

  const traceReason = traceAvailable
    ? null
    : childSnapshot?.errorCode === 'limit-exceeded'
      ? 'limit-exceeded'
      : childSnapshot?.errorCode === 'unauthorized'
        ? 'unauthorized'
        : catalog.mode === 'external' || local === false
          ? 'external-provider'
          : 'session-unavailable'

  return {
    id: catalog.childId,
    childId: catalog.childId,
    parentId,
    depth,
    runId: latest?.runId ?? null,
    name: catalog.name ?? asString(args.name) ?? null,
    label: catalog.label ?? asString(args.description) ?? asString(descriptor?.label) ?? null,
    mode: catalog.mode ?? 'unknown',
    local,
    provider,
    providerSource,
    status,
    createdAt: asFiniteNumber(catalog.createdAt) ?? null,
    startedAt: latest !== undefined
      ? latest.startedAt
      : asFiniteNumber(childSnapshot?.header?.createdAt)
        ?? asFiniteNumber(catalog.createdAt)
        ?? null,
    endedAt: latest !== undefined
      ? latest.endedAt
      : asFiniteNumber(settlement?.time)
        ?? lastEventTime({ events: ownEvents })
        ?? null,
    toolCall: call === null
      ? null
      : {
          callId: call.callId,
          toolName: call.toolName,
          seq: call.seq ?? null,
          time: call.time ?? null,
          confidence: match?.confidence ?? (call.synthetic === true ? 'live-record' : 'heuristic'),
          args: call.args,
        },
    input: {
      prompt,
      provider,
      llmProvider,
      llmProviderSource,
      requestedProvider,
      model,
      modelSource,
      modelRequested,
      modelResolved,
      reasoningEffort,
      cwd: asString(args.cwd) ?? asString(childSnapshot?.header?.cwd) ?? null,
      agentPreset: asString(args.agent_preset)
        ?? asString(args.agentPreset)
        ?? asString(childSnapshot?.header?.agentPreset)
        ?? null,
      name: catalog.name ?? asString(args.name) ?? null,
      description: catalog.label ?? asString(args.description) ?? asString(descriptor?.label) ?? null,
      toolCallId: call?.callId ?? null,
      correlation: latest?.input?.correlation ?? null,
      source: isObject(latest?.input?.args)
        ? 'live-record'
        : call?.synthetic === true
          ? 'live-record'
          : call === null
            ? null
            : 'tool-call',
    },
    output,
    trace: {
      available: traceAvailable,
      reason: traceReason,
      error: childSnapshot?.error ?? null,
      eventCount: traceAvailable ? childSnapshot.events.length : 0,
      ownEventCount: ownEvents.length,
      inheritedEventCount,
    },
    session: childSnapshot,
    runs,
    children: [],
  }
}

/**
 * Build one run view from a live start/end pair.
 * @param {Record<string, any>} run
 * @param {Record<string, any> | undefined} settlement
 */
function runView(run, settlement) {
  const start = run.start
  const end = run.end
  const content = Array.isArray(end?.output) ? end.output : []
  let output
  if (content.length > 0) {
    output = {
      content,
      text: textFromContent(content),
      stopReason: asString(end?.stopReason) ?? null,
      source: 'live',
      structured: null,
      diagnostic: null,
    }
  } else if (settlement !== undefined && end !== null) {
    output = {
      content: Array.isArray(settlement.content) ? settlement.content : [],
      text: settlement.text !== '' ? settlement.text : textFromContent(settlement.content),
      stopReason: asString(settlement.stopReason) ?? null,
      source: 'settlement',
      structured: null,
      diagnostic: null,
    }
  } else {
    output = { ...EMPTY_OUTPUT }
  }

  return {
    runId: run.runId,
    parentSessionId: run.parentSessionId,
    provider: run.provider,
    local: run.local,
    startedAt: asFiniteNumber(start?.at) ?? null,
    endedAt: asFiniteNumber(end?.at) ?? null,
    status: asString(end?.stopReason) ?? (start !== null && end === null ? 'running' : 'unknown'),
    input: {
      toolName: asString(start?.input?.toolName) ?? null,
      toolCallId: asString(start?.input?.toolCallId) ?? null,
      correlation: asString(start?.input?.correlation) ?? null,
      args: isObject(start?.input?.args) ? start.input.args : null,
    },
    output,
  }
}

/** @param {Record<string, any> | undefined} latest */
function syntheticCall(latest) {
  if (latest === undefined) return null
  const toolCallId = asString(latest.input?.toolCallId) ?? null
  const toolName = asString(latest.input?.toolName) ?? null
  if (toolCallId === null && toolName === null) return null
  return {
    callId: toolCallId ?? '',
    toolName: toolName ?? 'subagent',
    args: isObject(latest.input?.args) ? latest.input.args : {},
    seq: null,
    time: latest.startedAt,
    synthetic: true,
  }
}

/**
 * @param {{
 *   settlement: Record<string, any> | undefined,
 *   ownEvents: readonly Record<string, any>[],
 *   traceAvailable: boolean,
 * }} input
 */
function buildOutput({ settlement, ownEvents, traceAvailable }) {
  if (settlement !== undefined) {
    return {
      content: Array.isArray(settlement.content) ? settlement.content : [],
      text: settlement.text !== '' ? settlement.text : textFromContent(settlement.content),
      stopReason: asString(settlement.stopReason) ?? null,
      source: 'settlement',
      structured: null,
      diagnostic: null,
    }
  }
  if (traceAvailable) {
    const content = lastAssistantContent(ownEvents)
    if (content.length > 0) {
      return {
        content,
        text: textFromContent(content),
        stopReason: null,
        source: 'session',
        structured: null,
        diagnostic: null,
      }
    }
  }
  return { ...EMPTY_OUTPUT }
}

/**
 * Derive a terminal status from a native child's last closed turn.
 * @param {readonly Record<string, any>[]} events
 */
function deriveSessionStatus(events) {
  if (!Array.isArray(events)) return null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'turn/end') continue
    switch (event.data?.reason?.kind) {
      case 'completed': return 'completed'
      case 'aborted':
      case 'interrupted': return 'aborted'
      case 'blocked': return 'refusal'
      case 'error': return 'error'
      case 'max-tokens': return 'max-tokens'
      case 'forked': return 'completed'
      default: return null
    }
  }
  return null
}

/** @param {Record<string, any> | null | undefined} snapshot */
function lastEventTime(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.events)) return null
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const time = asFiniteNumber(snapshot.events[index]?.time)
    if (time !== undefined) return time
  }
  return null
}

/** @param {string | undefined} toolName */
function inferProvider(toolName) {
  if (typeof toolName !== 'string') return undefined
  const match = /^subagent_(.+)$/u.exec(toolName)
  if (match !== null) return match[1]
  return toolName === 'subagent' ? 'subagent' : undefined
}

/** @param {Record<string, any>} root */
export function countRuns(root) {
  const counts = { runs: 0, native: 0, external: 0, untraced: 0, activations: 0 }
  const walk = (node) => {
    for (const child of node.children ?? []) {
      counts.runs += 1
      counts.activations += Array.isArray(child.runs) ? child.runs.length : 0
      if (child.trace?.available === true) counts.native += 1
      else if (child.trace?.reason === 'external-provider') counts.external += 1
      else counts.untraced += 1
      walk(child)
    }
  }
  walk(root)
  return counts
}

/** @param {Record<string, any>} root */
export function flattenRuns(root) {
  const runs = []
  const walk = (node) => {
    for (const child of node.children ?? []) {
      runs.push(child)
      walk(child)
    }
  }
  walk(root)
  return runs
}
