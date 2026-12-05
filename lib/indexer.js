import path from 'node:path'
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

/** Model-safe reason codes for a session that cannot be audited. */
export const READ_FAILURES = {
  'service-unavailable': 'session log service is unavailable',
  'session-unavailable': 'session log is unavailable',
  'unauthorized': 'session target is outside the caller workspace',
}

/** @param {string} id @param {keyof typeof READ_FAILURES} code */
function failed(id, code) {
  return { id, error: READ_FAILURES[code], errorCode: code }
}

/**
 * Build an offline/online audit tree from durable session logs plus live
 * lifecycle records. The session log is authoritative; live records add exact
 * tool-call correlation and a fallback terminal result.
 *
 * Every session is scoped to the caller's working directory (the directory
 * itself or a subfolder): a root outside it is a hard error and a child
 * outside it is reported without any content.
 * Underlying failures are logged in full and reported with a model-safe code.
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
   * @param {{ maxDepth?: number, callerCwd: string }} [options]
   */
  async function buildTree(rootId, options = {}) {
    const callerCwd = asString(options.callerCwd)
    if (callerCwd === undefined) {
      throw new Error('subagent-audit: callerCwd is required so sessions can be scoped to the caller workspace')
    }
    const sessions = new Map()
    const sessionQuery = getSessionQuery()
    const maxDepth = Math.min(options.maxDepth ?? config.maxDepth, config.maxDepth)

    /**
     * A session belongs to the caller workspace when its recorded directory is
     * the caller's or lives underneath it (children may start in a subfolder).
     * @param {Record<string, any> | null} header
     */
    const authorized = (header) => {
      const cwd = asString(header?.cwd)
      return cwd !== undefined && (cwd === callerCwd || cwd.startsWith(`${callerCwd}${path.sep}`))
    }

    /** @param {string} id */
    const read = async (id) => {
      if (sessions.has(id)) return sessions.get(id)
      let value
      if (!sessionQuery || typeof sessionQuery.readSession !== 'function') {
        value = failed(id, 'service-unavailable')
      } else {
        try {
          const snapshot = await sessionQuery.readSession(id)
          if (!snapshot || !Array.isArray(snapshot.events)) throw new Error('session snapshot has no event log')
          const header = isObject(snapshot.session) ? snapshot.session : null
          if (!authorized(header)) {
            value = failed(id, 'unauthorized')
          } else {
            value = {
              id,
              header,
              events: snapshot.events,
              inheritedEventCount: asFiniteNumber(snapshot.inheritedEventCount) ?? 0,
            }
          }
        } catch (error) {
          logger?.warn?.(`subagent-audit: cannot read session "${id}": ${errorMessage(error)}`)
          value = failed(id, 'session-unavailable')
        }
      }
      sessions.set(id, value)
      return value
    }

    const liveByChild = groupLive(await store.readAll())
    const rootSnapshot = await read(rootId)
    if (rootSnapshot.error !== undefined) {
      throw new Error(`cannot read session "${rootId}": ${rootSnapshot.error}`)
    }

    const root = {
      id: rootId,
      header: rootSnapshot.header,
      title: parseTitle(rootSnapshot.events) ?? null,
      events: rootSnapshot.events,
      children: [],
      createdAt: asFiniteNumber(rootSnapshot.header?.createdAt) ?? null,
      cwd: asString(rootSnapshot.header?.cwd) ?? null,
      counts: { runs: 0, native: 0, external: 0, untraced: 0 },
    }

    root.children = await buildChildren(rootSnapshot, 0, { read, liveByChild, maxDepth })
    root.counts = countRuns(root)
    return root
  }

  /**
   * @param {Record<string, any>} parentSnapshot
   * @param {number} depth
   * @param {{
   *   read: (id: string) => Promise<Record<string, any>>,
   *   liveByChild: Map<string, Record<string, any>>,
   *   maxDepth: number,
   * }} state
   */
  async function buildChildren(parentSnapshot, depth, state) {
    if (depth >= state.maxDepth) return []

    const catalogs = parseCatalog(parentSnapshot.events)
    const calls = parseSubagentToolCalls(parentSnapshot.events, config.subagentToolRegex)
    const settlements = new Map(parseSettlements(parentSnapshot.events).map(item => [item.childId, item]))
    const matches = matchCatalogsToCalls({ catalogs, calls, liveByChild: state.liveByChild })

    const nodes = []
    const seen = new Set()

    for (const catalog of catalogs) {
      seen.add(catalog.childId)
      // Live records are host-global; a child outside the caller workspace must not
      // contribute its recorded input or output even when the parent lists it.
      const live = state.liveByChild.get(catalog.childId)
      const childSnapshot = catalog.mode === 'external'
        ? null
        : await state.read(catalog.childId)
      const foreign = childSnapshot?.errorCode === 'unauthorized'

      const node = makeRun({
        parentId: parentSnapshot.id,
        depth,
        catalog,
        childSnapshot,
        settlement: foreign ? undefined : settlements.get(catalog.childId),
        live: foreign ? undefined : live,
        match: foreign ? undefined : matches.get(catalog.childId),
      })

      if (childSnapshot !== null && childSnapshot.error === undefined && depth + 1 < state.maxDepth) {
        node.children = await buildChildren(childSnapshot, depth + 1, state)
      }
      nodes.push(node)
    }

    // A live run can exist without a durable catalog row (for example when the
    // plugin was loaded after the parent catalog was already compacted).
    for (const [childId, live] of state.liveByChild) {
      if (seen.has(childId) || live.parentSessionId !== parentSnapshot.id) continue
      const childSnapshot = live.local === false ? null : await state.read(childId)
      nodes.push(makeRun({
        parentId: parentSnapshot.id,
        depth,
        catalog: {
          childId,
          createdAt: asFiniteNumber(live.start?.at) ?? null,
          mode: live.local === false ? 'external' : 'unknown',
          label: null,
          name: null,
          seq: null,
          time: null,
        },
        childSnapshot,
        settlement: settlements.get(childId),
        live,
        match: undefined,
      }))
    }

    return nodes
  }

  return { buildTree }
}

/**
 * Collapse live start/end records into one entry per child.
 * @param {readonly Record<string, any>[]} records
 */
export function groupLive(records) {
  const byChild = new Map()
  for (const record of records) {
    if (!isObject(record) || typeof record.childId !== 'string') continue
    let entry = byChild.get(record.childId)
    if (entry === undefined) {
      entry = { childId: record.childId }
      byChild.set(record.childId, entry)
    }
    if (record.kind === 'start') {
      entry.start = record
      entry.runId = record.runId
      entry.parentSessionId = record.parentSessionId
      entry.provider = record.provider
      entry.local = record.local
      if (typeof record.input?.toolCallId === 'string') entry.toolCallId = record.input.toolCallId
    } else if (record.kind === 'end') {
      entry.end = record
    }
  }
  return byChild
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
 * }} input
 */
function makeRun({ parentId, depth, catalog, childSnapshot, settlement, live, match }) {
  const call = match?.call ?? null
  const traceAvailable = childSnapshot !== null && childSnapshot.error === undefined
  const inheritedEventCount = traceAvailable
    ? Math.max(0, asFiniteNumber(childSnapshot.inheritedEventCount) ?? 0)
    : 0
  const ownEvents = traceAvailable ? childSnapshot.events.slice(inheritedEventCount) : []
  const descriptor = traceAvailable ? parseDescriptor(childSnapshot.events) : undefined
  const local = typeof live?.local === 'boolean'
    ? live.local
    : catalog.mode === 'external'
      ? false
      : catalog.mode === 'one-shot' || catalog.mode === 'continuable'
        ? true
        : traceAvailable

  const args = isObject(call?.args) ? call.args : {}
  const requestedProvider = asString(args.provider) ?? null
  const liveProvider = asString(live?.provider) ?? null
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
  const model = asString(descriptor?.agentModel) ?? asString(args.model) ?? null
  const reasoningEffort = asString(descriptor?.agentReasoningEffort)
    ?? asString(args.reasoning_effort)
    ?? asString(args.reasoningEffort)
    ?? null

  const output = buildOutput({ live, settlement, ownEvents, traceAvailable })
  const status = output.stopReason
    ?? (live?.start !== undefined && live?.end === undefined
      ? 'running'
      : deriveSessionStatus(ownEvents) ?? 'unknown')

  const traceReason = traceAvailable
    ? null
    : childSnapshot?.errorCode === 'unauthorized'
      ? 'unauthorized'
      : local === false || catalog.mode === 'external'
        ? 'external-provider'
        : 'session-unavailable'

  return {
    id: catalog.childId,
    childId: catalog.childId,
    parentId,
    depth,
    runId: asString(live?.runId) ?? null,
    name: catalog.name ?? asString(args.name) ?? null,
    label: catalog.label ?? asString(args.description) ?? asString(descriptor?.label) ?? null,
    mode: catalog.mode ?? (descriptor?.mode !== undefined ? String(descriptor.mode) : 'unknown'),
    local,
    provider,
    providerSource,
    status,
    createdAt: asFiniteNumber(catalog.createdAt) ?? null,
    startedAt: asFiniteNumber(live?.start?.at)
      ?? asFiniteNumber(childSnapshot?.header?.createdAt)
      ?? asFiniteNumber(catalog.createdAt)
      ?? null,
    endedAt: asFiniteNumber(live?.end?.at)
      ?? asFiniteNumber(settlement?.time)
      ?? lastEventTime(childSnapshot)
      ?? null,
    toolCall: call === null
      ? null
      : {
          callId: call.callId,
          toolName: call.toolName,
          seq: call.seq,
          time: call.time,
          confidence: match?.confidence ?? 'heuristic',
          args: call.args,
        },
    input: {
      prompt,
      provider,
      llmProvider,
      llmProviderSource,
      requestedProvider,
      model,
      reasoningEffort,
      cwd: asString(args.cwd) ?? asString(childSnapshot?.header?.cwd) ?? null,
      agentPreset: asString(args.agent_preset)
        ?? asString(args.agentPreset)
        ?? asString(childSnapshot?.header?.agentPreset)
        ?? null,
      name: catalog.name ?? asString(args.name) ?? null,
      description: catalog.label ?? asString(args.description) ?? asString(descriptor?.label) ?? null,
      toolCallId: call?.callId ?? null,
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
    children: [],
  }
}

/**
 * @param {{
 *   live: Record<string, any> | undefined,
 *   settlement: Record<string, any> | undefined,
 *   childSnapshot: Record<string, any> | null,
 *   traceAvailable: boolean,
 * }} input
 */
function buildOutput({ live, settlement, ownEvents, traceAvailable }) {
  const liveContent = Array.isArray(live?.end?.output) ? live.end.output : []
  if (liveContent.length > 0) {
    return {
      content: liveContent,
      text: textFromContent(liveContent),
      stopReason: asString(live?.end?.stopReason) ?? null,
      source: 'live',
      structured: null,
      diagnostic: null,
    }
  }

  if (settlement !== undefined) {
    const content = Array.isArray(settlement.content) ? settlement.content : []
    return {
      content,
      text: settlement.text !== '' ? settlement.text : textFromContent(content),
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

  return {
    content: [],
    text: '',
    stopReason: asString(live?.end?.stopReason) ?? null,
    source: null,
    structured: null,
    diagnostic: null,
  }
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
  const counts = { runs: 0, native: 0, external: 0, untraced: 0 }
  const walk = (node) => {
    for (const child of node.children ?? []) {
      counts.runs += 1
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
