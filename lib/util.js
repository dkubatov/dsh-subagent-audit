/** Small, dependency-free helpers shared by the audit modules. */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value @returns {string | undefined} */
export function asString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** @param {unknown} value @returns {number | undefined} */
export function asFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** @param {string} text @returns {unknown} */
export function safeJsonParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** @param {unknown} content @returns {Array<Record<string, unknown>>} */
export function contentArray(content) {
  return Array.isArray(content) ? content.filter(isObject) : []
}

/** Concatenate visible text blocks, preserving their order. */
export function textFromContent(content) {
  const parts = []
  for (const block of contentArray(content)) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n\n')
}

/** Concatenate reasoning blocks. */
export function reasoningFromContent(content) {
  const parts = []
  for (const block of contentArray(content)) {
    if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n\n')
}

/** True when an assistant message carries at least one executable block. */
export function hasToolCallContent(content) {
  return contentArray(content).some(block => block.type === 'tool-call')
}

/**
 * Truncate a string and report the cut.
 * @param {unknown} value
 * @param {number} max
 * @returns {{ text: string, truncated: boolean }}
 */
export function truncate(value, max) {
  const text = typeof value === 'string' ? value : ''
  if (!Number.isFinite(max) || max <= 0 || text.length <= max) return { text, truncated: false }
  return { text: text.slice(0, max), truncated: true }
}

/** Fence text with enough backticks for its contents. */
export function fence(value, language = '') {
  const text = typeof value === 'string' ? value : String(value ?? '')
  let ticks = '```'
  while (text.includes(ticks)) ticks += '`'
  return `${ticks}${language}\n${text}\n${ticks}`
}

/** Quote text as a Markdown blockquote. */
export function quote(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (text === '') return '>'
  return text.split(/\r?\n/u).map(line => `> ${line}`).join('\n')
}

/** Collapse whitespace for one-line labels. */
export function oneLine(value, max = 160) {
  const text = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
  return truncate(text, max).text
}

/** Render one timestamp as ISO 8601, or `unknown`. */
export function formatTime(value) {
  const ms = asFiniteNumber(value)
  return ms === undefined ? 'unknown' : new Date(ms).toISOString()
}

/** Make a value safe as one path segment. */
export function safeFilePart(value) {
  const text = String(value ?? '').replace(/[^A-Za-z0-9._-]/gu, '_')
  if (text === '' || text === '.' || text === '..') return '_'
  return text
}

/** Render an error without leaking a stack trace. */
export function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Test a tool name against the configured subagent-tool pattern. */
export function isSubagentToolName(name, pattern) {
  return typeof name === 'string' && name.length > 0 && pattern.test(name)
}
