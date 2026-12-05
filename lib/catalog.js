import {
  asFiniteNumber,
  asString,
  contentArray,
  isObject,
  safeJsonParse,
  textFromContent,
} from './util.js'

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
      createdAt: asFiniteNumber(event.data.childCreatedAt) ?? event.time ?? null,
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
 * }} input
 * @returns {Map<string, { call: Record<string, any>, confidence: 'exact' | 'name' | 'label' | 'heuristic' }>}
 */
export function matchCatalogsToCalls({ catalogs, calls, liveByChild = new Map() }) {
  const matches = new Map()
  const used = new Set()

  // Reserve every reliable live correlation before any heuristic runs, so a
  // later exact match cannot lose its call to an earlier approximate one.
  for (const catalog of catalogs) {
    const liveCallId = liveByChild.get(catalog.childId)?.toolCallId
    if (typeof liveCallId !== 'string' || liveCallId === '') continue
    const exact = calls.find(call => call.callId === liveCallId)
    if (exact !== undefined && !used.has(exact.callId)) {
      matches.set(catalog.childId, { call: exact, confidence: 'exact' })
      used.add(exact.callId)
    }
  }

  for (const catalog of catalogs) {
    if (matches.has(catalog.childId)) continue

    let best
    let bestScore = -Infinity
    for (const call of calls) {
      if (used.has(call.callId)) continue
      if (catalog.seq !== null && call.seq !== null && call.seq > catalog.seq) continue

      let score = 0
      if (catalog.name !== null && call.args.name === catalog.name) score += 100
      if (catalog.label !== null && call.args.description === catalog.label) score += 40

      const catalogTime = catalog.time ?? 0
      const callTime = call.time ?? 0
      const distance = Math.abs(catalogTime - callTime)
      score += Math.max(0, 20 - Math.min(20, Math.floor(distance / 1_000)))
      if (catalog.seq !== null && call.seq !== null) {
        score += Math.min(10, Math.max(0, (catalog.seq - call.seq) / 1_000))
      }

      if (score > bestScore) {
        bestScore = score
        best = call
      }
    }

    if (best !== undefined && bestScore > 0) {
      const confidence = bestScore >= 100 ? 'name' : bestScore >= 40 ? 'label' : 'heuristic'
      matches.set(catalog.childId, { call: best, confidence })
      used.add(best.callId)
    }
  }

  return matches
}
