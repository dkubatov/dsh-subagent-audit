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

/** @param {unknown} value @returns {number | undefined} */
export function asDateMilliseconds(value) {
  const ms = asFiniteNumber(value)
  return ms !== undefined && Number.isFinite(new Date(ms).getTime()) ? ms : undefined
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
export function textFromContent(content, maxChars = Number.POSITIVE_INFINITY) {
  return textBlocks(content, 'text', maxChars)
}

/** Concatenate reasoning blocks. */
export function reasoningFromContent(content, maxChars = Number.POSITIVE_INFINITY) {
  return textBlocks(content, 'reasoning', maxChars)
}

function textBlocks(content, type, maxChars) {
  if (!Array.isArray(content)) return ''
  const limit = Number.isFinite(maxChars) && maxChars >= 0 ? Math.trunc(maxChars) : Number.POSITIVE_INFINITY
  let text = ''
  for (const block of content) {
    if (!isObject(block)) continue
    if (block.type !== type || typeof block.text !== 'string' || block.text.length === 0) continue
    const separator = text === '' ? '' : '\n\n'
    const remaining = limit - text.length
    if (separator.length + block.text.length <= remaining) {
      text += separator + block.text
      continue
    }
    // Keep one extra character so the caller's truncation helper can report
    // that the source block was longer without joining the omitted content.
    text += (separator + block.text).slice(0, Math.max(0, remaining + 1))
    break
  }
  return text
}

/**
 * Measure the JSON representation without first materializing it.
 *
 * Session snapshots and live records are plain JSON data. Rejecting custom
 * object prototypes and `toJSON` hooks keeps the preflight authoritative: a
 * later `JSON.stringify()` cannot replace a small inspected object with an
 * attacker-controlled large value.
 *
 * @param {unknown} value
 * @param {{ maxBytes: number, maxStringBytes?: number, maxDepth?: number, maxNodes?: number }} options
 * @returns {{ ok: true, bytes: number } | { ok: false, bytes: number, reason: string }}
 */
export function measureJsonValue(value, options) {
  const maxBytes = Number.isFinite(options?.maxBytes) ? Math.max(0, Math.trunc(options.maxBytes)) : 0
  const maxStringBytes = Number.isFinite(options?.maxStringBytes)
    ? Math.max(0, Math.trunc(options.maxStringBytes))
    : maxBytes
  const maxDepth = Number.isFinite(options?.maxDepth) ? Math.max(1, Math.trunc(options.maxDepth)) : 128
  const maxNodes = Number.isFinite(options?.maxNodes)
    ? Math.max(1, Math.trunc(options.maxNodes))
    : Math.min(2_000_000, Math.max(1, maxBytes))
  const active = new WeakSet()
  let bytes = 0
  let nodes = 0
  let failure = null

  const add = (count) => {
    bytes += count
    if (bytes > maxBytes) failure = 'byte-limit'
    return failure === null
  }

  const addString = (text) => {
    let rawBytes = 0
    if (!add(2)) return false
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index)
      let raw = 1
      let encoded = 1
      if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09
        || code === 0x0a || code === 0x0c || code === 0x0d) {
        encoded = 2
      } else if (code < 0x20) {
        encoded = 6
      } else if (code < 0x80) {
        // ASCII is one byte in both source UTF-8 and JSON.
      } else if (code < 0x800) {
        raw = 2
        encoded = 2
      } else if (code >= 0xd800 && code <= 0xdbff
        && index + 1 < text.length
        && text.charCodeAt(index + 1) >= 0xdc00
        && text.charCodeAt(index + 1) <= 0xdfff) {
        raw = 4
        encoded = 4
        index += 1
      } else if (code >= 0xd800 && code <= 0xdfff) {
        raw = 3
        encoded = 6
      } else {
        raw = 3
        encoded = 3
      }
      rawBytes += raw
      if (rawBytes > maxStringBytes) {
        failure = 'field-limit'
        return false
      }
      if (!add(encoded)) return false
    }
    return true
  }

  const visit = (current, depth, arrayItem = false) => {
    nodes += 1
    if (nodes > maxNodes) {
      failure = 'node-limit'
      return false
    }
    if (current === null) return add(4)
    if (typeof current === 'string') return addString(current)
    if (typeof current === 'boolean') return add(current ? 4 : 5)
    if (typeof current === 'number') {
      return add(Number.isFinite(current) ? String(current).length : 4)
    }
    if (typeof current === 'undefined' || typeof current === 'function' || typeof current === 'symbol') {
      if (arrayItem) return add(4)
      failure = 'unsupported'
      return false
    }
    if (typeof current === 'bigint') {
      failure = 'unsupported'
      return false
    }
    if (depth > maxDepth || active.has(current)) {
      failure = depth > maxDepth ? 'depth-limit' : 'circular'
      return false
    }
    const prototype = Object.getPrototypeOf(current)
    if (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null) {
      failure = 'unsupported'
      return false
    }
    if (typeof current.toJSON === 'function') {
      failure = 'unsupported'
      return false
    }

    active.add(current)
    if (Array.isArray(current)) {
      if (!add(2)) return false
      for (let index = 0; index < current.length; index += 1) {
        if (index > 0 && !add(1)) return false
        if (!visit(current[index], depth + 1, true)) return false
      }
    } else {
      if (!add(2)) return false
      let entries = 0
      for (const key in current) {
        if (!Object.hasOwn(current, key)) continue
        const item = current[key]
        if (typeof item === 'undefined' || typeof item === 'function' || typeof item === 'symbol') continue
        if (entries > 0 && !add(1)) return false
        if (!addString(key) || !add(1) || !visit(item, depth + 1)) return false
        entries += 1
      }
    }
    active.delete(current)
    return failure === null
  }

  return visit(value, 0)
    ? { ok: true, bytes }
    : { ok: false, bytes, reason: failure ?? 'unsupported' }
}

/** True when an assistant message carries at least one executable block. */
export function hasToolCallContent(content) {
  if (!Array.isArray(content)) return false
  return content.some(block => isObject(block) && block.type === 'tool-call')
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
  let longest = 0
  let current = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 0x60) {
      current += 1
      if (current > longest) longest = current
    } else {
      current = 0
    }
  }
  const ticks = '`'.repeat(Math.max(3, longest + 1))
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
  const ms = asDateMilliseconds(value)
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
