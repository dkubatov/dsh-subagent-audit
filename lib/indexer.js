import {
  asFiniteNumber,
  asString,
  errorMessage,
  isObject,
  measureJsonValue,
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
import { authorizeCwd, canonicalCwd, normalizeCwd } from './workspace.js'
import { isLifecycleRecord } from './store.js'

/** Model-safe reason codes for a session that cannot be audited. */
export const READ_FAILURES = {
  'service-unavailable': 'session log service is unavailable',
  'session-unavailable': 'session log is unavailable',
  'unauthorized': 'session target is outside the caller workspace',
  'limit-exceeded': 'session audit limit exceeded',
}

/** Uniform model-facing failure for an arbitrary root selection. */
const ROOT_READ_FAILURE = 'cannot audit requested session: session is unavailable or not authorized'

/** Stable reason code for durable records that cannot identify an activation. */
export const OFFLINE_ACTIVATION_AMBIGUOUS = 'offline-activation-ambiguous'

/** @param {string} id @param {keyof typeof READ_FAILURES} code */
function failed(id, code) {
  return {
    id,
    error: READ_FAILURES[code],
    errorCode: code,
    auth: code === 'unauthorized' ? 'denied' : 'unknown',
  }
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
  unavailableReason: null,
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
    const callerCanonical = await canonicalCwd(callerCwd)
    if (callerCwd === undefined || callerCanonical === undefined) {
      throw new Error('subagent-audit: the caller workspace cannot be resolved, so no session can be audited')
    }
    const signal = options.signal
    signal?.throwIfAborted()

    const sessions = new Map()
    const sessionQuery = getSessionQuery()
    const maxDepth = Math.min(options.maxDepth ?? config.maxDepth, config.maxDepth)
    const limits = {
      sessions: config.maxSessions,
      eventsPerSession: config.maxEventsPerSession,
      fieldBytes: config.maxFieldBytes,
      sessionBytes: 0,
      maxSessionBytes: config.maxSessionBytes,
      maxTotalSessionBytes: config.maxTotalSessionBytes,
      depth: maxDepth,
      liveStore: null,
      depthTruncated: false,
      liveStoreTruncated: false,
      liveStoreDegraded: null,
      duplicateChildren: 0,
      cycleChildren: 0,
      maxRuns: config.maxRuns,
      runCount: 0,
      runsTruncated: false,
      maxCorrelationComparisons: config.maxCorrelationComparisons,
      correlationComparisons: 0,
      correlationTruncated: false,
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
        logger?.warn?.(`subagent-audit: session log service is unavailable while reading "${id}"`)
        value = failed(id, 'service-unavailable')
      } else {
        sessions.set(id, failed(id, 'session-unavailable'))
        try {
          const snapshot = await sessionQuery.readSession(id)
          signal?.throwIfAborted()
          if (!snapshot || !Array.isArray(snapshot.events)) throw new Error('session snapshot has no event log')
          const header = isObject(snapshot.session) ? snapshot.session : null
          const remainingTotal = config.maxTotalSessionBytes - limits.sessionBytes
          const headerBudget = measureJsonValue(header, {
            maxBytes: Math.min(config.maxSessionBytes, remainingTotal),
            maxStringBytes: config.maxFieldBytes,
          })
          const authorization = headerBudget.ok
            ? await authorizeCwd(callerCanonical, header?.cwd)
            : 'unknown'
          if (!headerBudget.ok) {
            logger?.warn?.(`subagent-audit: session "${id}" header exceeds the configured byte limits`)
            value = failed(id, 'limit-exceeded')
          } else if (authorization !== 'authorized') {
            logger?.warn?.(`subagent-audit: session "${id}" authorization failed: ${authorization}`)
            value = failed(id, 'unauthorized')
          } else if (snapshot.events.length > config.maxEventsPerSession) {
            logger?.warn?.(`subagent-audit: session "${id}" has ${snapshot.events.length} events, limit is ${config.maxEventsPerSession}`)
            value = failed(id, 'limit-exceeded')
          } else {
            const eventsBudget = measureJsonValue(snapshot.events, {
              maxBytes: Math.min(
                config.maxSessionBytes - headerBudget.bytes,
                remainingTotal - headerBudget.bytes,
              ),
              maxStringBytes: config.maxFieldBytes,
            })
            if (!eventsBudget.ok) {
              logger?.warn?.(`subagent-audit: session "${id}" events exceed the configured byte limits`)
              value = failed(id, 'limit-exceeded')
            } else {
              limits.sessionBytes += headerBudget.bytes + eventsBudget.bytes
              const inheritedEventCount = Math.max(0, asFiniteNumber(snapshot.inheritedEventCount) ?? 0)
              value = {
                id,
                auth: 'authorized',
                header,
                events: snapshot.events,
                inheritedEventCount,
                ownEvents: inheritedEventCount > 0
                  ? snapshot.events.slice(inheritedEventCount)
                  : snapshot.events,
              }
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
    limits.liveStoreDegraded = live.degraded ?? null
    const liveByChild = groupLive(live.records)
    const liveParents = new Set()
    for (const entry of liveByChild.values()) {
      signal?.throwIfAborted()
      for (const run of entry.runs) {
        if (typeof run.parentSessionId === 'string') liveParents.add(run.parentSessionId)
      }
    }

    const rootSnapshot = await read(rootId)
    if (rootSnapshot.error !== undefined) {
      throw new Error(ROOT_READ_FAILURE)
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
      liveParents,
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
    const parsedCalls = parseSubagentToolCalls(ownEvents, config.subagentToolRegex, config.excludedToolNames)
    const callCounts = new Map()
    // Any duplicated tool-call id is ambiguous, including collisions with a
    // non-subagent call in the same parent session.
    for (const event of ownEvents) {
      if (event?.type !== 'tool/call' || typeof event.data?.callId !== 'string') continue
      const id = event.data.callId
      callCounts.set(id, (callCounts.get(id) ?? 0) + 1)
    }
    const calls = parsedCalls.filter(call => callCounts.get(call.callId) === 1)
    const liveCallClaims = countExactLiveCallClaims(state.liveByChild, parentSnapshot.id)
    const settlements = new Map()
    for (const item of parseSettlements(ownEvents)) {
      const list = settlements.get(item.childId)
      if (list === undefined) settlements.set(item.childId, [item])
      else list.push(item)
    }
    const liveByChild = new Map()
    for (const catalog of catalogs) {
      const entry = liveForParent(state.liveByChild.get(catalog.childId), parentSnapshot.id)
      if (entry !== undefined) liveByChild.set(catalog.childId, { toolCallId: entry.toolCallId })
    }
    const correlation = await matchCatalogsToCalls({
      catalogs,
      calls,
      liveByChild,
      maxComparisons: Math.max(
        0,
        state.limits.maxCorrelationComparisons - state.limits.correlationComparisons,
      ),
      signal: state.signal,
    })
    state.limits.correlationComparisons += correlation.comparisons
    if (correlation.truncated) state.limits.correlationTruncated = true
    const matches = correlation.matches

    const nodes = []

    for (const catalog of catalogs) {
      state.signal?.throwIfAborted()
      if (state.limits.runCount >= state.limits.maxRuns) {
        state.limits.runsTruncated = true
        break
      }
      const childId = catalog.childId

      if (state.ancestors.has(childId)) {
        state.limits.cycleChildren += 1
        state.limits.runCount += 1
        nodes.push(blockedRun({ parentId: parentSnapshot.id, depth, catalog, reason: 'cycle' }))
        continue
      }
      if (state.seen.has(childId)) {
        state.limits.duplicateChildren += 1
        continue
      }
      state.seen.add(childId)
      state.limits.runCount += 1

      const childSnapshot = catalog.mode === 'external' ? null : await state.read(childId)
      const rawLive = state.liveByChild.get(childId)
      const liveEntry = liveForParent(rawLive, parentSnapshot.id)
      const liveLocal = liveEntry?.local ?? null
      const match = matches.get(childId)

      let blockedReason = liveHistoryUnsafe(rawLive, parentSnapshot.id) ? 'unconfirmed' : null
      if (catalog.mode !== 'external') {
        if (childSnapshot === null || childSnapshot.auth !== 'authorized') {
          blockedReason = childSnapshot?.errorCode ?? 'session-unavailable'
        } else if (liveEntry !== undefined && liveLocal === false) {
          blockedReason = 'unconfirmed'
        }
      } else if (liveEntry !== undefined) {
        if (liveLocal !== false
          || !externalLiveConfirmed(liveEntry, calls, match, liveCallClaims)) {
          blockedReason = 'unconfirmed'
        }
      }

      if (blockedReason !== null) {
        nodes.push(blockedRun({ parentId: parentSnapshot.id, depth, catalog, reason: blockedReason }))
        continue
      }

      const node = makeRun({
        parentId: parentSnapshot.id,
        depth,
        catalog,
        childSnapshot,
        settlements: settlements.get(childId) ?? [],
        live: liveEntry,
        match,
        authorized: true,
      })
      await attachChildren(node, childSnapshot, depth, state)
      nodes.push(node)
    }

    // Local live runs can be recovered without a catalog only after authorizing
    // their child session. External records have no child session to authorize,
    // so catalog-free rows remain visible only as a content-free blocked entry.
    for (const [childId, entry] of state.liveByChild) {
      state.signal?.throwIfAborted()
      if (state.limits.runCount >= state.limits.maxRuns) {
        state.limits.runsTruncated = true
        break
      }
      const liveEntry = liveForParent(entry, parentSnapshot.id)
      if (liveEntry === undefined || state.seen.has(childId)) continue
      state.seen.add(childId)
      state.limits.runCount += 1
      const childSnapshot = liveEntry.local === false ? null : await state.read(childId)
      const syntheticCatalog = {
        childId,
        createdAt: liveEntry.local === false ? null : liveEntry.startedAt,
        mode: liveEntry.local === false ? 'external' : 'unknown',
        label: null,
        name: null,
        seq: null,
        time: null,
      }

      if (liveEntry.local === false) {
        nodes.push(blockedRun({
          parentId: parentSnapshot.id,
          depth,
          catalog: syntheticCatalog,
          reason: 'unconfirmed',
        }))
        continue
      }

      if (liveHistoryUnsafe(entry, parentSnapshot.id)
        || childSnapshot === null || childSnapshot.auth !== 'authorized') {
        nodes.push(blockedRun({
          parentId: parentSnapshot.id,
          depth,
          catalog: syntheticCatalog,
          reason: childSnapshot?.errorCode ?? 'unconfirmed',
        }))
        continue
      }

      const node = makeRun({
        parentId: parentSnapshot.id,
        depth,
        catalog: syntheticCatalog,
        childSnapshot,
        settlements: settlements.get(childId) ?? [],
        live: liveEntry,
        match: undefined,
        authorized: true,
      })
      await attachChildren(node, childSnapshot, depth, state)
      nodes.push(node)
    }

    return nodes
  }


  /**
   * Recurse into an authorized child snapshot, keeping the same cycle/limit
   * state for catalog and live-only branches.
   * @param {Record<string, any>} node
   * @param {Record<string, any> | null} childSnapshot
   * @param {number} depth
   * @param {Record<string, any>} state
   */
  async function attachChildren(node, childSnapshot, depth, state) {
    if (childSnapshot === null || childSnapshot.auth !== 'authorized') return
    if (depth + 1 < state.maxDepth) {
      state.ancestors.add(node.id)
      node.children = await buildChildren(childSnapshot, depth + 1, state)
      state.ancestors.delete(node.id)
    } else if (childSnapshot.ownEvents.some(event => event?.type === 'subagent/catalog')
      || state.liveParents.has(childSnapshot.id)) {
      state.limits.depthTruncated = true
    }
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
        validateRecord: isLifecycleRecord,
      })
      const returned = Array.isArray(result.records) ? result.records : []
      const records = returned.filter(isLifecycleRecord)
      const rejected = returned.length - records.length
      const reportedInvalid = Number.isSafeInteger(result.schemaInvalid) && result.schemaInvalid >= 0
        ? result.schemaInvalid
        : 0
      const schemaInvalid = reportedInvalid + rejected
      const reasons = Array.isArray(result.reasons) ? [...result.reasons] : []
      if (schemaInvalid > 0 && !reasons.includes('schema-invalid')) reasons.push('schema-invalid')
      if (rejected > 0) logger?.warn?.(`subagent-audit: skipped ${rejected} schema-invalid record(s) returned by the live store`)
      const truncated = result.truncated === true || schemaInvalid > 0
      return {
        records,
        truncated,
        meta: {
          bytesRead: result.bytesRead,
          corrupt: result.corrupt,
          schemaInvalid,
          truncated,
          reasons,
          degraded: result.degraded ?? null,
        },
        degraded: result.degraded ?? null,
      }
    }
    if (typeof store?.readAll === 'function') {
      const returned = await store.readAll()
      const source = Array.isArray(returned) ? returned : []
      const records = source.filter(isLifecycleRecord)
      const schemaInvalid = source.length - records.length
      if (schemaInvalid > 0) logger?.warn?.(`subagent-audit: skipped ${schemaInvalid} schema-invalid record(s) returned by the live store`)
      return {
        records,
        truncated: schemaInvalid > 0,
        meta: {
          bytesRead: null,
          corrupt: 0,
          schemaInvalid,
          truncated: schemaInvalid > 0,
          reasons: schemaInvalid > 0 ? ['schema-invalid'] : [],
          degraded: null,
        },
        degraded: null,
      }
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    logger?.warn?.(`subagent-audit: cannot read the live store: ${errorMessage(error)}`)
  }
  return { records: [], truncated: true, meta: { bytesRead: 0, corrupt: 0, schemaInvalid: 0, truncated: true, reasons: ['read-failed'], degraded: { reason: 'read-failed', at: null } }, degraded: { reason: 'read-failed', at: null } }
}

/**
 * Collapse schema-validated live records into per-child run history. Runs are
 * joined by runId, so a second activation of the same continuable child never
 * reuses the first run's input or output.
 * @param {readonly Record<string, any>[]} records
 */
export function groupLive(records) {
  const byChild = new Map()
  const identities = new Map()
  const openRuns = new Map()
  for (const record of records) {
    if (!isObject(record) || typeof record.childId !== 'string') continue
    if (record.kind !== 'start' && record.kind !== 'end') continue
    let entry = byChild.get(record.childId)
    if (entry === undefined) {
      entry = { childId: record.childId, runs: [] }
      byChild.set(record.childId, entry)
    }
    const runId = asString(record.runId) ?? null
    const parentId = asString(record.parentSessionId) ?? null
    if (runId === null || parentId === null || typeof record.local !== 'boolean') entry.unsafe = true
    if (runId !== null) {
      const identity = identities.get(runId)
      if (identity === undefined) {
        identities.set(runId, { childId: record.childId, parentId, kinds: new Set([record.kind]), firstEntry: entry, unsafe: false })
      } else {
        if (identity.childId !== record.childId || identity.parentId !== parentId
          || identity.kinds.has(record.kind) || (record.kind === 'start' && identity.kinds.has('end'))) {
          identity.unsafe = true
          identity.firstEntry.unsafe = true
        }
        if (identity.unsafe) entry.unsafe = true
        identity.kinds.add(record.kind)
      }
    }
    const key = JSON.stringify([record.childId, parentId, runId])
    if (record.kind === 'start') {
      const run = {
        runId,
        parentSessionId: parentId,
        provider: asString(record.provider) ?? null,
        local: typeof record.local === 'boolean' ? record.local : null,
        start: record,
        end: null,
      }
      entry.runs.push(run)
      openRuns.set(key, run)
      continue
    }
    const open = openRuns.get(key)
    if (open !== undefined) {
      openRuns.delete(key)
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

/** Reject a whole history rather than expose any ambiguous activation. */
function liveHistoryUnsafe(entry, parentId) {
  if (entry === undefined) return false
  if (entry.unsafe) return true
  let mode
  for (const run of entry.runs) {
    if (run.parentSessionId !== parentId || run.runId === null) return true
    for (const record of [run.start, run.end]) {
      if (record === null) continue
      if (record.childId !== entry.childId || record.parentSessionId !== parentId
        || record.runId !== run.runId || typeof record.local !== 'boolean') return true
      if (mode !== undefined && mode !== record.local) return true
      mode = record.local
    }
    if (run.start && run.end && run.start.provider !== run.end.provider) return true
  }
  return false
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
 * Count exact lifecycle starts claiming each durable parent tool-call id.
 * A call claimed by multiple starts cannot uniquely authorize external content.
 * @param {Map<string, { runs: Record<string, any>[] }>} liveByChild
 * @param {string} parentId
 */
function countExactLiveCallClaims(liveByChild, parentId) {
  const claims = new Map()
  for (const entry of liveByChild.values()) {
    const live = liveForParent(entry, parentId)
    for (const run of live?.runs ?? []) {
      const toolCallId = exactLiveToolCallId(run)
      if (toolCallId !== null) claims.set(toolCallId, (claims.get(toolCallId) ?? 0) + 1)
    }
  }
  return claims
}

/** @param {Record<string, any>} run */
function exactLiveToolCallId(run) {
  if (run.start?.input?.correlation !== 'exact') return null
  return asString(run.start.input.toolCallId) ?? null
}

/**
 * External lifecycle data is content-bearing only when every activation has a
 * one-to-one link to a unique durable call in this parent's current suffix.
 * @param {Record<string, any>} live
 * @param {Record<string, any>[]} calls
 * @param {{ call: Record<string, any>, confidence: string } | undefined} match
 * @param {Map<string, number>} liveCallClaims
 */
function externalLiveConfirmed(live, calls, match, liveCallClaims) {
  if (live.runs.length === 0 || match?.confidence !== 'exact') return false
  const durableCallIds = new Set(calls.map(call => call.callId))
  const latestToolCallId = exactLiveToolCallId(live.latest)
  if (latestToolCallId === null || match.call.callId !== latestToolCallId) return false

  for (const run of live.runs) {
    const toolCallId = exactLiveToolCallId(run)
    if (toolCallId === null
      || !durableCallIds.has(toolCallId)
      || liveCallClaims.get(toolCallId) !== 1) return false
  }
  return true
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
 *   settlements: Record<string, any>[],
 *   live: Record<string, any> | undefined,
 *   match: { call: Record<string, any>, confidence: string } | undefined,
 *   authorized: boolean,
 * }} input
 */
function makeRun({ parentId, depth, catalog, childSnapshot, settlements, live, match, authorized }) {
  const traceAuthorized = childSnapshot === null || childSnapshot.auth === 'authorized'
  if (!authorized || !traceAuthorized) {
    return blockedRun({
      parentId,
      depth,
      catalog,
      reason: childSnapshot?.errorCode ?? 'unauthorized',
    })
  }

  const traceAvailable = childSnapshot !== null && childSnapshot.error === undefined
  const inheritedEventCount = traceAvailable ? childSnapshot.inheritedEventCount : 0
  const ownEvents = traceAvailable ? childSnapshot.ownEvents : []
  const descriptor = traceAvailable ? parseDescriptor(ownEvents) : undefined
  const liveRuns = live?.runs ?? []
  // Settlement notices do not carry the lifecycle runId; timestamps and
  // stop reasons cannot establish which activation delivered the notice.
  const runs = liveRuns.map(run => runView(run))
  const latest = runs.at(-1)
  const offlineActivationAmbiguous = latest === undefined && settlements.length > 1
  const local = latest?.local
    ?? (catalog.mode === 'external'
      ? false
      : catalog.mode === 'one-shot' || catalog.mode === 'continuable'
        ? true
        : traceAvailable)

  const durableCall = match?.call ?? null
  const confirmedCall = latest?.input?.correlation === 'exact'
    && latest?.input?.toolCallId !== null
    && latest?.input?.toolCallId !== undefined
    && durableCall?.callId === latest.input.toolCallId
    ? durableCall
    : null
  const latestArgs = isObject(latest?.input?.args) ? latest.input.args : null

  let args = {}
  let inputSource = null
  if (latest !== undefined) {
    if (confirmedCall !== null) {
      args = { ...(isObject(confirmedCall.args) ? confirmedCall.args : {}), ...(latestArgs ?? {}) }
      inputSource = latestArgs !== null ? 'live-record' : 'tool-call'
    } else if (latestArgs !== null) {
      args = latestArgs
      inputSource = 'live-record'
    }
  } else if (!offlineActivationAmbiguous && durableCall !== null) {
    args = isObject(durableCall.args) ? durableCall.args : {}
    inputSource = 'tool-call'
  }

  const requestedProvider = asString(args.provider) ?? null
  const liveProvider = asString(latest?.provider) ?? null
  const descriptorProvider = asString(descriptor?.provider) ?? null
  const inferredProvider = inferProvider((latest === undefined
    ? offlineActivationAmbiguous ? null : durableCall
    : confirmedCall)?.toolName)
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

  const prompt = offlineActivationAmbiguous
    ? null
    : asString(args.prompt)
      ?? (latest === undefined && traceAvailable ? firstUserPrompt(ownEvents) : undefined)
      ?? null
  const modelResolved = asString(descriptor?.agentModel) ?? null
  const modelRequested = asString(args.model) ?? null
  const model = modelResolved ?? modelRequested
  const modelSource = modelResolved !== null ? 'resolved' : modelRequested !== null ? 'requested' : null
  const reasoningEffort = asString(descriptor?.agentReasoningEffort)
    ?? asString(args.reasoning_effort)
    ?? asString(args.reasoningEffort)
    ?? null

  const output = offlineActivationAmbiguous
    ? { ...EMPTY_OUTPUT, diagnostic: OFFLINE_ACTIVATION_AMBIGUOUS }
    : latest !== undefined
      ? latest.output
      : buildOutput({ settlements, ownEvents, traceAvailable })
  const status = offlineActivationAmbiguous
    ? 'unknown'
    : latest?.status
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

  const synthetic = syntheticCall(latest)
  const topCall = offlineActivationAmbiguous
    ? null
    : confirmedCall ?? synthetic ?? (latest === undefined ? durableCall : null)
  const topToolCallId = topCall?.callId ?? latest?.input?.toolCallId ?? null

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
    endedAt: offlineActivationAmbiguous
      ? null
      : latest !== undefined
        ? latest.endedAt
        : asFiniteNumber(settlements.at(-1)?.time)
          ?? lastEventTime({ events: ownEvents })
          ?? null,
    toolCall: topCall === null
      ? null
      : {
          callId: topCall.callId,
          toolName: topCall.toolName,
          seq: topCall.seq ?? null,
          time: topCall.time ?? null,
          confidence: topCall.synthetic === true ? 'live-record' : match?.confidence ?? 'heuristic',
          args: topCall.args,
        },
    input: offlineActivationAmbiguous
      ? { ...EMPTY_INPUT, unavailableReason: OFFLINE_ACTIVATION_AMBIGUOUS }
      : {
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
          toolCallId: topToolCallId,
          correlation: latest?.input?.correlation ?? null,
          source: inputSource,
          unavailableReason: latest !== undefined && inputSource === null ? 'no-correlated-live-input' : null,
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
 * Build a synthetic tool-call record from a live correlation frame.
 * @param {Record<string, any> | undefined} latest
 */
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
 * Build one run view from a verified live start/end pair.
 * @param {Record<string, any>} run
 */
function runView(run) {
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
  } else {
    output = { ...EMPTY_OUTPUT, stopReason: asString(end?.stopReason) ?? null, unavailableReason: 'no-correlated-live-output' }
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
      unavailableReason: isObject(start?.input?.args) ? null : 'no-correlated-live-input',
    },
    output,
  }
}

/**
 * @param {{
 *   settlements: readonly Record<string, any>[],
 *   ownEvents: readonly Record<string, any>[],
 *   traceAvailable: boolean,
 * }} input
 */
function buildOutput({ settlements, ownEvents, traceAvailable }) {
  const settlement = settlements.at(-1)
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
