import {
  formatTime,
  fence,
  hasToolCallContent,
  oneLine,
  quote,
  reasoningFromContent,
  textFromContent,
  truncate,
} from './util.js'
import { countRuns, OFFLINE_ACTIVATION_AMBIGUOUS } from './indexer.js'

const OFFLINE_AMBIGUITY_NOTICE = '_Input/output attribution is unavailable: multiple offline settlement notices have no run identifiers. Durable calls and settlement notices remain separate in the parent log._'

/** @param {string} value */
function code(value) {
  const source = String(value ?? '')
  const text = `${source.slice(0, 300)}${source.length > 300 ? '…' : ''}`.replace(/`/gu, "'")
  return text === '' ? '—' : `\`${text}\``
}

/** @param {Array<string | false | null | undefined>} items */
function metaList(items) {
  return items.filter(item => typeof item === 'string' && item !== '').map(item => `- ${item}`).join('\n')
}

/** @param {Record<string, any>} run */
function kindLabel(run) {
  if (run.trace?.reason === 'unauthorized') return 'unauthorized'
  if (run.trace?.reason === 'cycle' || run.trace?.reason === 'duplicate') return 'unavailable'
  return run.trace?.available === true ? 'native' : 'external'
}

/** @param {Record<string, any>} run */
function routeLabel(run) {
  const provider = run.input?.llmProvider ?? null
  const model = run.input?.model ?? null
  const effort = run.input?.reasoningEffort ?? null
  const requested = run.input?.modelSource === 'requested' ? ' (requested)' : ''
  const route = provider !== null && model !== null
    ? `${provider}/${model}${requested}`
    : provider ?? (model === null ? null : `${model}${requested}`)
  if (route === null && effort === null) return '—'
  return oneLine([route, effort === null ? null : `effort ${effort}`].filter(Boolean).join(', '), 300)
}

/**
 * Render the parent chat with subagent delegation calls expanded inline.
 * By default no block is shortened; the caller may cap a block explicitly and
 * the cut is then visible.
 * @param {Record<string, any>} root
 * @param {readonly Record<string, any>[]} runs
 * @param {{ maxBlock?: number }} [options]
 */
export function renderParentMarkdown(root, runs, options = {}) {
  return markdownFromSections(renderParentMarkdownSections(root, runs, options))
}

/** Yield parent Markdown one bounded event/run section at a time. */
export function* renderParentMarkdownSections(root, runs, options = {}) {
  const maxBlock = options.maxBlock ?? 0
  const byCall = new Map()
  for (const run of runs) {
    if (run.parentId !== root.id) continue
    for (const activation of Array.isArray(run.runs) ? run.runs : []) {
      const callId = activation.input?.toolCallId
      if (activation.input?.correlation === 'exact' && typeof callId === 'string' && callId !== '') {
        byCall.set(callId, byCall.has(callId) ? null : { run, activation })
      }
    }
    if ((!Array.isArray(run.runs) || run.runs.length === 0)
      && typeof run.toolCall?.callId === 'string' && run.toolCall.callId !== '') {
      const callId = run.toolCall.callId
      byCall.set(callId, byCall.has(callId) ? null : { run, activation: null })
    }
  }

  const eventCalls = new Set()
  for (const event of root.events) {
    if (event?.type !== 'tool/call') continue
    const callId = event.data?.callId
    if (typeof callId !== 'string' || callId === '') continue
    if (eventCalls.has(callId) && byCall.has(callId)) byCall.set(callId, null)
    eventCalls.add(callId)
  }

  const renderedRuns = new Set()
  const renderedActivations = new Set()
  const title = typeof root.title === 'string' && root.title !== '' ? root.title : `Session ${root.id}`
  const counts = root.counts ?? countRuns(root)
  yield `# ${oneLine(title, 300)} — subagent audit`
  yield metaList([
      `Session: ${code(root.id)}`,
      root.cwd ? `Working directory: ${code(root.cwd)}` : null,
      `Events: ${root.events.length}`,
      `Subagents: ${counts.runs} (native ${counts.native}, external ${counts.external}, untraced ${counts.untraced})`,
      counts.activations > 0 ? `Recorded activations: ${counts.activations}` : null,
      root.limits?.depthTruncated ? 'Depth limit reached; deeper children are omitted.' : null,
      root.limits?.liveStoreTruncated ? `Live store is incomplete (${(root.limits.liveStore?.reasons ?? ['unknown']).join(', ')}).` : null,
      root.limits?.liveStoreDegraded ? `Live store is degraded: ${root.limits.liveStoreDegraded.reason ?? 'unknown reason'}.` : null,
      root.limits?.runsTruncated ? 'Run limit reached; remaining children are omitted.' : null,
      root.limits?.correlationTruncated ? 'Correlation limit reached; some delegation links are omitted.' : null,
    ])
  yield '## Conversation'

  for (const event of root.events) {
    const rendered = renderParentEvent(event, { byCall, renderedRuns, renderedActivations, maxBlock })
    if (rendered !== '') yield rendered
  }

  let unmatched = false
  for (const run of runs) {
    if (run.parentId !== root.id) continue
    if (!renderedRuns.has(run.id)) {
      if (!unmatched) yield '## Subagent runs'
      unmatched = true
      if (Array.isArray(run.runs) && run.runs.length > 1) {
        for (const activation of run.runs) yield renderRunInline(run, { maxBlock, activation })
      } else {
        yield renderRunInline(run, { maxBlock })
      }
    } else if (Array.isArray(run.runs)) {
      for (const activation of run.runs) {
        if (!renderedActivations.has(`${run.id}\0${activation.runId ?? ''}`)) {
          if (!unmatched) yield '## Subagent runs'
          unmatched = true
          yield renderRunInline(run, { maxBlock, activation })
        }
      }
    }
  }
}

/**
 * @param {Record<string, any>} event
 * @param {{
 *   byCall: Map<string, Record<string, any>>,
 *   renderedRuns: Set<string>,
 *   renderedActivations: Set<string>,
 *   maxBlock: number,
 * }} state
 */
function renderParentEvent(event, state) {
  if (event?.type === 'user/message') {
    const source = event.data?.source
    if (source?.kind === 'subagent-settled') {
      const summary = typeof source.summary === 'string' ? source.summary : ''
      return summary === '' ? '' : `**Subagent settled**\n\n${quote(formatBlock(summary, state.maxBlock))}`
    }
    if (source?.kind !== 'user') return ''
    const text = textFromContent(event.data?.content, sourceBlockLimit(state.maxBlock))
    if (text === '') return ''
    return `**User**\n\n${quote(formatBlock(text, state.maxBlock))}`
  }

  if (event?.type === 'assistant/message') {
    if (event.surfaceOp === 'replace') return ''
    const content = event.data?.message?.content
    const text = textFromContent(content, sourceBlockLimit(state.maxBlock))
    const reasoning = reasoningFromContent(content, sourceBlockLimit(state.maxBlock))
    if (text === '' && reasoning === '' && !hasToolCallContent(content)) return ''
    const parts = ['**Assistant**']
    if (text !== '') parts.push(formatBlock(text, state.maxBlock))
    if (reasoning !== '') {
      parts.push(`<details><summary>Reasoning</summary>\n\n${fence(formatBlock(reasoning, state.maxBlock))}\n\n</details>`)
    }
    return parts.join('\n\n')
  }

  if (event?.type === 'tool/call') {
    const callId = String(event.data?.callId ?? '')
    const entry = state.byCall.get(callId)
    if (entry != null) {
      state.renderedRuns.add(entry.run.id)
      if (entry.activation) state.renderedActivations.add(`${entry.run.id}\0${entry.activation.runId ?? ''}`)
      return renderRunInline(entry.run, { maxBlock: state.maxBlock, activation: entry.activation })
    }
    const name = typeof event.data?.name === 'string' ? event.data.name : 'unknown'
    const args = typeof event.data?.arguments === 'string' ? event.data.arguments : ''
    return `**Tool: ${code(name)}**\n\n${fence(formatBlock(args, state.maxBlock), 'json')}`
  }

  if (event?.type === 'tool/result') {
    // A matched call does not prove that the rendered activation reproduces
    // every tool result (duplicates and partial logs are possible).
    const isError = event.data?.message?.isError === true
    const text = textFromContent(event.data?.message?.content, sourceBlockLimit(state.maxBlock))
    return `**Result${isError ? ' (error)' : ''}**\n\n${text === '' ? '_(no output)_' : fence(formatBlock(text, state.maxBlock))}`
  }

  return ''
}

/**
 * @param {string} value
 * @param {number} max
 */
function formatBlock(value, max) {
  if (!Number.isFinite(max) || max <= 0) return value
  const cut = truncate(value, max)
  if (!cut.truncated) return cut.text
  return `${cut.text}\n\n_[block truncated at ${max} characters; full data is in the raw log]_`
}

function sourceBlockLimit(max) {
  return Number.isFinite(max) && max > 0 ? Math.trunc(max) + 1 : Number.POSITIVE_INFINITY
}

/**
 * Render one subagent run as an inline Markdown section.
 * @param {Record<string, any>} run
 * @param {{ maxBlock?: number }} [options]
 */
export function renderRunInline(run, options = {}) {
  const maxBlock = options.maxBlock ?? 0
  if (options.activation) {
    return renderActivation(run, options.activation, Array.isArray(run.runs) ? run.runs.indexOf(options.activation) : undefined, maxBlock)
  }
  if (Array.isArray(run.runs) && run.runs.length > 1) {
    return run.runs.map((activation, index) => renderActivation(run, activation, index, maxBlock)).join('\n\n')
  }
  const name = run.name ?? run.id
  const heading = `### Subagent ${code(name)}${run.label ? ` — ${oneLine(run.label, 120)}` : ''}`

  if (run.trace?.reason === 'unauthorized') {
    return [
      heading,
      metaList([
        `Child: ${code(run.id)}`,
        'Status: unauthorized',
        'Trace: unavailable (outside the caller workspace)',
      ]),
      '_Content is unavailable because this child session belongs to another workspace._',
    ].join('\n\n')
  }
  if (run.trace?.reason === 'cycle' || run.trace?.reason === 'duplicate') {
    return [
      heading,
      metaList([
        `Child: ${code(run.id)}`,
        `Status: ${run.status ?? 'unavailable'}`,
        `Trace: unavailable (${run.trace.reason})`,
      ]),
      '_This catalog row was not traversed because the child would repeat or cycle._',
    ].join('\n\n')
  }

  const trace = run.trace?.available === true
    ? `Trace: ${run.trace.ownEventCount ?? run.trace.eventCount} own events`
    : run.trace?.reason === 'external-provider'
      ? 'Trace: unavailable (external provider)'
      : `Trace: unavailable${run.trace?.error ? ` (${oneLine(run.trace.error, 120)})` : ''}`
  const providerNote = run.providerSource === 'tool-name-inferred' ? ' (inferred)' : ''
  const kind = kindLabel(run)
  const mode = run.mode ?? 'unknown'
  const meta = metaList([
    `Child: ${code(run.id)}`,
    `Kind: ${kind}${mode === kind ? '' : ` · mode: ${mode}`}`,
    `Provider: ${run.provider ? `${code(run.provider)}${providerNote}` : '—'}`,
    `LLM route: ${routeLabel(run)}`,
    `Status: ${run.status ?? 'unknown'}`,
    trace,
    Array.isArray(run.runs) && run.runs.length > 1 ? `Activations: ${run.runs.length}` : null,
  ])

  const parts = [heading, meta]
  if (run.input?.unavailableReason === OFFLINE_ACTIVATION_AMBIGUOUS) {
    parts.push(OFFLINE_AMBIGUITY_NOTICE)
  }
  if (typeof run.input?.prompt === 'string' && run.input.prompt !== '') {
    parts.push(`**Input**\n\n${quote(formatBlock(run.input.prompt, maxBlock))}`)
  } else {
    parts.push('**Input**\n\n_(prompt not recorded)_')
  }
  if (typeof run.output?.text === 'string' && run.output.text !== '') {
    parts.push(`**Output**\n\n${quote(formatBlock(run.output.text, maxBlock))}`)
  } else {
    parts.push('**Output**\n\n_(no closing message recorded)_')
  }
  if (run.trace?.available === true) {
    const chat = run.trace.chatPath
    const raw = run.trace.rawPath
    const links = [chat ? `[chat](${chat})` : null, raw ? `[raw](${raw})` : null].filter(Boolean)
    if (links.length > 0) parts.push(`**Trace:** ${links.join(' · ')}`)
  } else if (run.trace?.reason === 'external-provider') {
    parts.push('_Internal reasoning and tool calls are unavailable: the external provider did not expose them to DSH._')
  }
  return parts.join('\n\n')
}

/**
 * Render one activation of a child without mixing input/output from another run.
 * @param {Record<string, any>} run
 * @param {Record<string, any>} activation
 * @param {number | undefined} index
 * @param {number} maxBlock
 */
function renderActivation(run, activation, index, maxBlock) {
  const name = run.name ?? run.id
  const total = Array.isArray(run.runs) ? run.runs.length : 0
  const suffix = total > 1 ? ` — activation ${(index ?? 0) + 1}/${total}` : ''
  const heading = `### Subagent ${code(name)}${run.label ? ` — ${oneLine(run.label, 120)}` : ''}${suffix}`
  const trace = run.trace?.available === true
    ? `Trace: ${run.trace.ownEventCount ?? run.trace.eventCount} own events`
    : run.trace?.reason === 'external-provider'
      ? 'Trace: unavailable (external provider)'
      : `Trace: unavailable${run.trace?.error ? ` (${oneLine(run.trace.error, 120)})` : ''}`
  const kind = kindLabel(run)
  const mode = run.mode ?? 'unknown'
  const args = activation.input?.args
  const requestedRoute = {
    input: {
      llmProvider: typeof args?.provider === 'string' ? args.provider : null,
      model: typeof args?.model === 'string' ? args.model : null,
      modelSource: 'requested',
      reasoningEffort: args?.reasoning_effort ?? args?.reasoningEffort ?? null,
    },
  }
  const meta = metaList([
    `Child: ${code(run.id)}`,
    activation.runId ? `Run: ${code(activation.runId)}` : null,
    `Kind: ${kind}${mode === kind ? '' : ` · mode: ${mode}`}`,
    `Provider: ${activation.provider ? code(activation.provider) : '—'}`,
    `LLM route: ${routeLabel(requestedRoute)}`,
    `Status: ${activation.status ?? 'unknown'}`,
    trace,
  ])
  const prompt = args !== null && typeof args === 'object' && typeof args.prompt === 'string'
    ? args.prompt
    : null
  const output = activation.output?.text
  const parts = [heading, meta]
  parts.push(`**Input**\n\n${prompt === null || prompt === '' ? '_(prompt not recorded for this run)_' : quote(formatBlock(prompt, maxBlock))}`)
  parts.push(`**Output**\n\n${typeof output === 'string' && output !== '' ? quote(formatBlock(output, maxBlock)) : '_(no closing message recorded for this run)_'}`)
  if (run.trace?.available === true) {
    const chat = run.trace.chatPath
    const raw = run.trace.rawPath
    const links = [chat ? `[chat](${chat})` : null, raw ? `[raw](${raw})` : null].filter(Boolean)
    if (links.length > 0) parts.push(`**Trace:** ${links.join(' · ')}`)
  } else if (run.trace?.reason === 'external-provider') {
    parts.push('_Internal reasoning and tool calls are unavailable: the external provider did not expose them to DSH._')
  }
  return parts.join('\n\n')
}

/**
 * Render a native child's full transcript.
 * @param {Record<string, any>} run
 * @param {{ maxBlock?: number }} [options]
 */
export function renderChildMarkdown(run, options = {}) {
  return markdownFromSections(renderChildMarkdownSections(run, options))
}

/** Yield child Markdown without building the complete transcript string. */
export function* renderChildMarkdownSections(run, options = {}) {
  const maxBlock = options.maxBlock ?? 0
  const name = run.name ?? run.id
  const inherited = run.trace?.inheritedEventCount ?? 0
  const allEvents = Array.isArray(run.session?.events) ? run.session.events : []
  const raw = run.trace?.rawPath
  yield `# Subagent ${oneLine(name, 120)}${run.label ? ` — ${oneLine(run.label, 160)}` : ''}`
  yield metaList([
      `Child: ${code(run.id)}`,
      `Parent: ${code(run.parentId ?? '—')}`,
      `Provider: ${run.provider ? code(run.provider) : '—'}`,
      `Mode: ${oneLine(run.mode ?? 'unknown', 120)}`,
      `Status: ${oneLine(run.status ?? 'unknown', 120)}`,
      `Created: ${formatTime(run.createdAt)}`,
      `Events: ${run.trace?.ownEventCount ?? Math.max(0, allEvents.length - inherited)}`
        + (inherited ? ` own, ${inherited} inherited` : ''),
      raw ? `Full raw log: [${raw}](${raw})` : null,
    ])
  if (run.input?.unavailableReason === OFFLINE_ACTIVATION_AMBIGUOUS) {
    yield OFFLINE_AMBIGUITY_NOTICE
  }
  yield '## Trace'

  if (inherited > 0) {
    yield `_Inherited prefix: ${inherited} event(s) omitted${raw ? `; full log: [raw](${raw})` : ''}._`
  }
  if (allEvents.length <= inherited) yield '_(child event log is empty or unavailable)_'

  for (let index = inherited; index < allEvents.length; index += 1) {
    const rendered = renderChildEvent(allEvents[index], maxBlock)
    if (rendered !== '') yield rendered
  }
}

/**
 * @param {Record<string, any>} event
 * @param {number} maxBlock
 */
function renderChildEvent(event, maxBlock) {
  if (event?.type === 'user/message') {
    if (event.surfaceOp === 'replace') return ''
    const source = event.data?.source
    if (source?.kind === 'subagent-settled') {
      return `**Subagent settled**\n\n${quote(formatBlock(source.summary ?? '', maxBlock))}`
    }
    if (source?.kind !== 'user') return ''
    const text = textFromContent(event.data?.content, sourceBlockLimit(maxBlock))
    return text === '' ? '' : `**User**\n\n${quote(formatBlock(text, maxBlock))}`
  }

  if (event?.type === 'assistant/message') {
    if (event.surfaceOp === 'replace') return ''
    const content = event.data?.message?.content
    const text = textFromContent(content, sourceBlockLimit(maxBlock))
    const reasoning = reasoningFromContent(content, sourceBlockLimit(maxBlock))
    const parts = []
    if (text !== '') parts.push(`**Assistant**\n\n${formatBlock(text, maxBlock)}`)
    if (reasoning !== '') {
      parts.push(`<details><summary>Reasoning</summary>\n\n${fence(formatBlock(reasoning, maxBlock))}\n\n</details>`)
    }
    return parts.join('\n\n')
  }

  if (event?.type === 'tool/call') {
    const name = typeof event.data?.name === 'string' ? event.data.name : 'unknown'
    const args = typeof event.data?.arguments === 'string' ? event.data.arguments : ''
    return `**Tool: ${code(name)}**\n\n${fence(formatBlock(args, maxBlock), 'json')}`
  }

  if (event?.type === 'tool/result') {
    const isError = event.data?.message?.isError === true
    const text = textFromContent(event.data?.message?.content, sourceBlockLimit(maxBlock))
    return `**Result${isError ? ' (error)' : ''}**\n\n${text === '' ? '_(no output)_' : fence(formatBlock(text, maxBlock))}`
  }

  if (event?.type === 'subagent/catalog' && event.data?.childId) {
    return `**Nested subagent:** ${code(event.data.childId)} (${event.data.mode ?? 'unknown'})`
  }

  return ''
}

/**
 * Render the `read` action for one run. The whole result is bounded by
 * `maxChars`; every cut is announced and points at the export action.
 * @param {Record<string, any>} run
 * @param {number} maxChars
 */
export function renderRead(run, maxChars) {
  if (run.trace?.reason === 'unauthorized') {
    return [
      `# Subagent ${code(run.name ?? run.id)} — unavailable`,
      `Child: ${code(run.id)}`,
      'Status: unauthorized',
      '_Content is unavailable because this child session belongs to another workspace._',
      '',
    ].join('\n\n')
  }

  const sections = run.trace?.available === true
    ? renderChildMarkdownSections(run, { maxBlock: maxChars })
    : renderExternalBoundarySections(run, { maxBlock: maxChars })
  return renderBoundedMarkdown(sections, maxChars)
}

/** @param {Record<string, any>} run @param {{ maxBlock?: number }} [options] */
export function renderExternalBoundary(run, options = {}) {
  return markdownFromSections(renderExternalBoundarySections(run, options))
}

function* renderExternalBoundarySections(run, options = {}) {
  const maxBlock = options.maxBlock ?? 0
  const name = run.name ?? run.id
  yield `# External subagent ${oneLine(name, 120)}${run.label ? ` — ${oneLine(run.label, 160)}` : ''}`
  yield metaList([
      `Child: ${code(run.id)}`,
      `Parent: ${code(run.parentId ?? '—')}`,
      `Provider: ${run.provider ? code(run.provider) : '—'}`,
      `Mode: ${oneLine(run.mode ?? 'external', 120)}`,
      `Status: ${oneLine(run.status ?? 'unknown', 120)}`,
      `LLM route: ${routeLabel(run)}`,
    ])
  if (run.input?.unavailableReason === OFFLINE_ACTIVATION_AMBIGUOUS) {
    yield OFFLINE_AMBIGUITY_NOTICE
  }
  yield '## Input'
  yield typeof run.input?.prompt === 'string' && run.input.prompt !== ''
    ? quote(formatBlock(run.input.prompt, maxBlock))
    : '_(prompt not recorded)_'
  yield '## Output'
  yield typeof run.output?.text === 'string' && run.output.text !== ''
    ? quote(formatBlock(run.output.text, maxBlock))
    : '_(no closing message recorded)_'
  yield '## Trace'
  yield 'Internal reasoning and tool calls are unavailable: the external provider did not expose them to DSH. Only the boundary input and final answer are recorded.'
  if (run.trace?.error) yield `Boundary error: ${oneLine(run.trace.error, 300)}`
}

/**
 * Render the subagent tree as Markdown.
 * @param {Record<string, any>} root
 */
export function renderTree(root, maxChars = 100_000) {
  return renderBoundedLines(treeLines(root), maxChars)
}

function* treeLines(root) {
  const counts = root.counts ?? countRuns(root)
  yield '# Subagent tree'
  yield ''
  yield `Root: ${code(root.id)}${root.title ? ` — ${oneLine(root.title, 200)}` : ''}`
  yield `Runs: ${counts.runs} (native ${counts.native}, external ${counts.external}, untraced ${counts.untraced})`
  if (counts.activations > 0) yield `Recorded activations: ${counts.activations}`
  if (root.limits?.depthTruncated) yield 'Depth limit reached; deeper children are omitted.'
  if (root.limits?.liveStoreTruncated) yield `Live store is incomplete (${(root.limits.liveStore?.reasons ?? ['unknown']).join(', ')}).`
  if (root.limits?.liveStoreDegraded) yield `Live store is degraded: ${root.limits.liveStoreDegraded.reason ?? 'unknown reason'}.`
  if (root.limits?.runsTruncated) yield 'Run limit reached; remaining children are omitted.'
  if (root.limits?.correlationTruncated) yield 'Correlation limit reached; some delegation links are omitted.'
  yield ''
  if (!Array.isArray(root.children) || root.children.length === 0) {
    yield '_No subagents recorded for this session._'
    return
  }
  for (let index = 0; index < root.children.length; index += 1) {
    yield* renderTreeNode(root.children[index], '', index === root.children.length - 1)
  }
}

/**
 * @param {Record<string, any>} node
 * @param {string} prefix
 * @param {boolean} last
 */
function* renderTreeNode(node, prefix, last) {
  const connector = last ? '└─' : '├─'
  const kind = kindLabel(node)
  const trace = node.trace?.available === true
    ? `${node.trace.ownEventCount ?? node.trace.eventCount} events`
    : node.trace?.reason === 'external-provider'
      ? 'no trace (external)'
      : node.trace?.reason === 'unauthorized'
        ? 'no trace (unauthorized)'
        : `no trace (${oneLine(node.trace?.reason ?? 'unavailable', 120)})`
  const label = node.label ? ` — ${oneLine(node.label, 100)}` : ''
  const mode = oneLine(node.mode ?? 'unknown', 120)
  const tags = mode === kind ? kind : `${kind}, ${mode}`
  const activations = Array.isArray(node.runs) && node.runs.length > 1 ? `, ${node.runs.length} activations` : ''
  yield `${prefix}${connector} ${oneLine(node.name ?? node.id, 160)} [${tags}]${label} — ${oneLine(node.status ?? 'unknown', 120)}, ${trace}${activations}`
  const childPrefix = `${prefix}${last ? '   ' : '│  '}`
  const children = Array.isArray(node.children) ? node.children : []
  for (let index = 0; index < children.length; index += 1) {
    yield* renderTreeNode(children[index], childPrefix, index === children.length - 1)
  }
}

function markdownFromSections(sections) {
  return `${[...sections].join('\n\n').trimEnd()}\n`
}

function renderBoundedMarkdown(sections, maxChars) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : 1
  const marker = `_… output truncated at ${limit} characters; use action=export for the full bundle._`
  let text = ''
  let first = true
  for (const section of sections) {
    const chunk = `${first ? '' : '\n\n'}${section}`
    first = false
    if (text.length + chunk.length <= limit) {
      text += chunk
      continue
    }
    const suffixLength = marker.length + 3
    if (suffixLength >= limit) return `${marker}\n`.slice(0, limit)
    const candidate = (text + chunk).slice(0, Math.max(0, limit - suffixLength - 4))
    const boundary = candidate.lastIndexOf('\n')
    const body = closeUnfinishedFence(boundary > 0 ? candidate.slice(0, boundary) : candidate)
    return `${body}\n\n${marker}\n`.slice(0, limit)
  }
  return `${text.trimEnd()}\n`.slice(0, limit)
}

function renderBoundedLines(lines, maxChars) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : 1
  const marker = `_… tree output truncated at ${limit} characters._`
  let text = ''
  let first = true
  for (const line of lines) {
    const chunk = `${first ? '' : '\n'}${line}`
    first = false
    if (text.length + chunk.length <= limit) {
      text += chunk
      continue
    }
    const suffix = `\n\n${marker}\n`
    const body = (text + chunk).slice(0, Math.max(0, limit - suffix.length)).trimEnd()
    return `${body}${body === '' ? '' : '\n\n'}${marker}\n`
  }
  return `${text.trimEnd()}\n`.slice(0, limit)
}


/** Close a code fence left open by the overall read cut. */
function closeUnfinishedFence(text) {
  const fences = text.match(/^\s*```/gmu)
  return fences !== null && fences.length % 2 === 1 ? `${text}\n\`\`\`` : text
}
