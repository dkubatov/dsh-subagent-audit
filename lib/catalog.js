import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import {
  asDateMilliseconds,
  asFiniteNumber,
  asString,
  contentArray,
  isObject,
  safeJsonParse,
  textFromContent,
} from './util.js'
import {
  DEFAULT_MAX_CORRELATION_COMPARISONS,
  MAX_CORRELATION_COMPARISONS,
} from './config.js'

const CORRELATION_YIELD_INTERVAL = 2_048

/**
 * Read the durable parent catalog: one row per direct child.
 * Later facts for the same child replace earlier ones, preserving first-seen order.
 * @param {readonly Record<string, any>[]} events
 */
export function parseCatalog(events) {
  const byChild = new Map()
  const order = []
  for (const event of events) {
    if (event?.type !== 'subagent/catalog' || !isObject(event.data)) continue
    const childId = asString(event.data.childId)
    if (childId === undefined) continue
    if (!byChild.has(childId)) order.push(childId)
    byChild.set(childId, {
      childId,
      createdAt: asDateMilliseconds(event.data.childCreatedAt)
        ?? asDateMilliseconds(event.time)
        ?? null,
      mode: asString(event.data.mode) ?? 'unknown',
      label: asString(event.data.label) ?? null,
      name: asString(event.data.name) ?? null,
      seq: asFiniteNumber(event.seq) ?? null,
      time: asFiniteNumber(event.time) ?? null,
    })
  }
  return order.map(childId => byChild.get(childId))
}

/**
 * Read model-facing delegation calls that started a subagent.
 * Invalid argument JSON is kept as an empty object and never fails the index.
 * @param {readonly Record<string, any>[]} events
 * @param {RegExp} pattern
 * @param {readonly string[]} [excluded]
 */
export function parseSubagentToolCalls(events, pattern, excluded = []) {
  const calls = []
  const excludedNames = new Set(excluded)
  for (const event of events) {
    if (event?.type !== 'tool/call' || !isObject(event.data)) continue
    const toolName = asString(event.data.name)
    if (toolName === undefined || excludedNames.has(toolName) || !pattern.test(toolName)) continue
    const parsed = safeJsonParse(event.data.arguments ?? '')
    calls.push({
      callId: String(event.data.callId ?? ''),
      toolName,
      args: isObject(parsed) ? parsed : {},
      rawArguments: typeof event.data.arguments === 'string' ? event.data.arguments : '',
      seq: asFiniteNumber(event.seq) ?? null,
      time: asFiniteNumber(event.time) ?? null,
    })
  }
  return calls
}

/**
 * Read settlement notices delivered to the parent by the subagent runtime.
 * @param {readonly Record<string, any>[]} events
 */
export function parseSettlements(events) {
  const settlements = []
  for (const event of events) {
    if (event?.type !== 'user/message' || !isObject(event.data)) continue
    const source = event.data.source
    if (!isObject(source) || source.kind !== 'subagent-settled') continue
    const childId = asString(source.senderSessionId)
    if (childId === undefined) continue
    const content = contentArray(event.data.content)
    settlements.push({
      childId,
      stopReason: asString(source.stopReason) ?? null,
      summary: asString(source.summary) ?? null,
      content,
      text: settlementText(content),
      seq: asFiniteNumber(event.seq) ?? null,
      time: asFiniteNumber(event.time) ?? null,
    })
  }
  return settlements
}

/**
 * Extract the child's closing text from a settlement notice.
 * The runtime writes the marker before the closing text blocks.
 * @param {readonly Record<string, any>[]} content
 */
export function settlementText(content) {
  const blocks = contentArray(content)
  const marker = blocks.findIndex(block => block.type === 'text'
    && typeof block.text === 'string'
    && block.text.trim() === 'Its closing message:')
  if (marker < 0) return ''
  const parts = []
  for (const block of blocks.slice(marker + 1)) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n\n')
}

/**
 * Read the first child descriptor. A descriptor is immutable once appended.
 * @param {readonly Record<string, any>[]} events
 */
export function parseDescriptor(events) {
  for (const event of events) {
    if (event?.type === 'subagent/descriptor' && isObject(event.data)) return event.data
  }
  return undefined
}

/**
 * Read the latest session title from a log.
 * @param {readonly Record<string, any>[]} events
 */
export function parseTitle(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'session/title' && typeof event.data?.title === 'string') return event.data.title
  }
  return undefined
}

/**
 * Select the last non-empty assistant message content.
 * @param {readonly Record<string, any>[]} events
 */
export function lastAssistantContent(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message' || !isObject(event.data)) continue
    const content = contentArray(event.data.message?.content)
    if (content.length > 0) return content
  }
  return []
}

/**
 * Find the first human user prompt in a child log.
 * @param {readonly Record<string, any>[]} events
 */
export function firstUserPrompt(events) {
  for (const event of events) {
    if (event?.type !== 'user/message' || event.surfaceOp === 'replace' || !isObject(event.data)) continue
    if (event.data.source?.kind !== 'user') continue
    const text = textFromContent(event.data.content)
    if (text !== '') return text
  }
  return undefined
}

/**
 * Pair each catalog child with its delegation tool call.
 *
 * Exact live records win through `toolCallId`. Otherwise the match prefers an
 * explicit child name, then the creation label, then temporal proximity; a call
 * is assigned at most once.
 *
 * @param {{
 *   catalogs: ReturnType<typeof parseCatalog>,
 *   calls: ReturnType<typeof parseSubagentToolCalls>,
 *   liveByChild?: Map<string, { toolCallId?: string }>,
 *   maxComparisons?: number,
 *   signal?: AbortSignal,
 * }} input
 * @returns {Promise<{
 *   matches: Map<string, { call: Record<string, any>, confidence: 'exact' | 'name' | 'label' | 'heuristic' }>,
 *   comparisons: number,
 *   truncated: boolean,
 * }>}
 */
export async function matchCatalogsToCalls({
  catalogs,
  calls,
  liveByChild = new Map(),
  maxComparisons = DEFAULT_MAX_CORRELATION_COMPARISONS,
  signal,
}) {
  signal?.throwIfAborted()
  const matches = new Map()
  const used = new Set()
  const callsById = new Map()
  const callsByName = new Map()
  const callsByLabel = new Map()
  const callsByTimeBucket = new Map()
  const allCallIndexes = []
  let workUnits = 0

  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index]
    allCallIndexes.push(index)
    if (!callsById.has(call.callId)) callsById.set(call.callId, call)
    if (typeof call.args?.name === 'string') appendIndex(callsByName, call.args.name, index)
    if (typeof call.args?.description === 'string') appendIndex(callsByLabel, call.args.description, index)
    appendIndex(callsByTimeBucket, timeBucket(call.time), index)
    workUnits += 1
    if (workUnits % CORRELATION_YIELD_INTERVAL === 0) await correlationCheckpoint(signal)
  }

  // Reserve every reliable live correlation before any heuristic runs, so a
  // later exact match cannot lose its call to an earlier approximate one.
  for (const catalog of catalogs) {
    const liveCallId = liveByChild.get(catalog.childId)?.toolCallId
    if (typeof liveCallId === 'string' && liveCallId !== '') {
      const exact = callsById.get(liveCallId)
      if (exact !== undefined && !used.has(exact.callId)) {
        matches.set(catalog.childId, { call: exact, confidence: 'exact' })
        used.add(exact.callId)
      }
    }
    workUnits += 1
    if (workUnits % CORRELATION_YIELD_INTERVAL === 0) await correlationCheckpoint(signal)
  }

  if (calls.length === 0) {
    signal?.throwIfAborted()
    return { matches, comparisons: 0, truncated: false }
  }

  const requestedLimit = Number.isSafeInteger(maxComparisons)
    ? maxComparisons
    : DEFAULT_MAX_CORRELATION_COMPARISONS
  const comparisonLimit = Math.min(MAX_CORRELATION_COMPARISONS, Math.max(0, requestedLimit))
  let comparisons = 0
  let truncated = false

  catalogLoop:
  for (const catalog of catalogs) {
    workUnits += 1
    if (workUnits % CORRELATION_YIELD_INTERVAL === 0) await correlationCheckpoint(signal)
    if (matches.has(catalog.childId)) continue

    let best
    let bestScore = -Infinity
    let bestIndex = Infinity
    let complete = false
    const visited = new Set()
    const nameCandidates = catalog.name === null ? undefined : callsByName.get(catalog.name)
    const labelCandidates = catalog.label === null ? undefined : callsByLabel.get(catalog.label)

    if (nameCandidates !== undefined) {
      const result = await scoreCandidates(nameCandidates)
      if (result === 'budget') break catalogLoop
      if (bestScore >= 100) complete = true
    }
    if (!complete && labelCandidates !== undefined) {
      const result = await scoreCandidates(labelCandidates)
      if (result === 'budget') break catalogLoop
      if (bestScore >= 40) complete = true
    }

    if (!complete) {
      const bucket = timeBucket(catalog.time)
      for (let offset = -20; offset <= 20; offset += 1) {
        const candidates = callsByTimeBucket.get(bucket + offset)
        if (candidates === undefined) continue
        const result = await scoreCandidates(candidates)
        if (result === 'budget') break catalogLoop
      }
      // Calls outside the temporal window can score at most ten sequence
      // points after the indexed name and label candidates are exhausted.
      if (bestScore > 10) complete = true
    }

    if (!complete && visited.size < calls.length) {
      const result = await scoreCandidates(allCallIndexes)
      if (result === 'budget') break catalogLoop
    }

    if (best !== undefined && bestScore > 0) {
      const confidence = bestScore >= 100 ? 'name' : bestScore >= 40 ? 'label' : 'heuristic'
      matches.set(catalog.childId, { call: best, confidence })
      used.add(best.callId)
    }

    /**
     * Score one bounded candidate group while preserving original call-order
     * tie breaking. Returning `budget` omits the current partial match.
     * @param {readonly number[]} candidateIndexes
     */
    async function scoreCandidates(candidateIndexes) {
      for (const callIndex of candidateIndexes) {
        if (comparisons >= comparisonLimit) {
          truncated = true
          return 'budget'
        }
        comparisons += 1
        workUnits += 1
        if (workUnits % CORRELATION_YIELD_INTERVAL === 0) await correlationCheckpoint(signal)
        if (visited.has(callIndex)) continue
        visited.add(callIndex)

        const call = calls[callIndex]
        if (used.has(call.callId)) continue
        if (catalog.seq !== null && call.seq !== null && call.seq > catalog.seq) continue

        let score = 0
        if (catalog.name !== null && call.args?.name === catalog.name) score += 100
        if (catalog.label !== null && call.args?.description === catalog.label) score += 40

        const catalogTime = catalog.time ?? 0
        const callTime = call.time ?? 0
        const distance = Math.abs(catalogTime - callTime)
        score += Math.max(0, 20 - Math.min(20, Math.floor(distance / 1_000)))
        if (catalog.seq !== null && call.seq !== null) {
          score += Math.min(10, Math.max(0, (catalog.seq - call.seq) / 1_000))
        }

        if (score > bestScore || (score === bestScore && callIndex < bestIndex)) {
          bestScore = score
          bestIndex = callIndex
          best = call
        }
      }
      return 'complete'
    }
  }

  signal?.throwIfAborted()
  return { matches, comparisons, truncated }
}

/** @param {Map<any, number[]>} index @param {string | number} key @param {number} callIndex */
function appendIndex(index, key, callIndex) {
  const entries = index.get(key)
  if (entries === undefined) index.set(key, [callIndex])
  else entries.push(callIndex)
}

/** @param {unknown} value */
function timeBucket(value) {
  return Math.floor((typeof value === 'number' && Number.isFinite(value) ? value : 0) / 1_000)
}

/** @param {AbortSignal | undefined} signal */
async function correlationCheckpoint(signal) {
  signal?.throwIfAborted()
  await yieldToEventLoop()
  signal?.throwIfAborted()
}
