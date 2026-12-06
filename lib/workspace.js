import path from 'node:path'
import { realpath } from 'node:fs/promises'

/**
 * Normalize a recorded session working directory without trimming valid
 * pathname characters. Relative and malformed values are rejected so a
 * missing or forged cwd can never widen the scope.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function normalizeCwd(value) {
  if (typeof value !== 'string') return undefined
  if (value === '' || value.includes('\0')) return undefined
  if (!path.isAbsolute(value) && !isWindowsAbsolute(value)) return undefined
  return path.normalize(path.resolve(value))
}

/**
 * Cross-platform absolute-path test. `path.isAbsolute` alone does not reject a
 * Windows drive or UNC path when running on POSIX.
 * @param {unknown} value
 */
export function isAbsolutePath(value) {
  if (typeof value !== 'string' || value === '' || value.includes('\0')) return false
  return path.isAbsolute(value) || isWindowsAbsolute(value)
}

/** @param {string} value */
function isWindowsAbsolute(value) {
  return /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\/u.test(value)
}

/**
 * Test whether `target` is the root or lies underneath it. Uses `path.relative`
 * so `/workspace-other` is not accepted for `/workspace`; Windows comparisons
 * are case-insensitive.
 * @param {unknown} root
 * @param {unknown} target
 */
export function isWithinWorkspace(root, target) {
  const normalizedRoot = normalizeCwd(root)
  const normalizedTarget = normalizeCwd(target)
  if (normalizedRoot === undefined || normalizedTarget === undefined) return false
  const from = process.platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot
  const to = process.platform === 'win32' ? normalizedTarget.toLowerCase() : normalizedTarget
  const relative = path.relative(from, to)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Validate a user/model supplied export directory. It must stay relative:
 * absolute paths are refused even when they point inside the working
 * directory, and parent traversal is rejected before resolution.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function safeRelativeDirectory(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.includes('\0') || isAbsolutePath(text)) return undefined
  const segments = text.split(/[\\/]+/u)
  if (segments.some(segment => segment === '..')) return undefined
  return text
}


/**
 * Real-path containment check for an effective working directory whose
 * lexical path is inside the caller but whose symlink may escape it.
 * Missing paths fall back to the lexical normalized value (fail closed when
 * neither side is usable).
 * @param {unknown} root
 * @param {unknown} target
 */
export async function isRealPathWithin(root, target) {
  const lexicalRoot = normalizeCwd(root)
  const lexicalTarget = normalizeCwd(target)
  if (lexicalRoot === undefined || lexicalTarget === undefined) return false
  const realRoot = await realpath(lexicalRoot).catch(() => lexicalRoot)
  const realTarget = await realpath(lexicalTarget).catch(() => lexicalTarget)
  return isWithinWorkspace(realRoot, realTarget)
}


/**
 * Resolve the canonical path of a recorded cwd. A missing or unresolvable
 * path is `undefined`, never a lexical proof of authorization.
 * @param {unknown} value
 */
export async function canonicalCwd(value) {
  const normalized = normalizeCwd(value)
  if (normalized === undefined) return undefined
  try {
    return await realpath(normalized)
  } catch {
    return undefined
  }
}

/**
 * Authorize a target against an already-canonical caller directory.
 * Missing canonical data is `unknown`; the caller must fail closed.
 * @param {string | undefined} callerCanonical
 * @param {unknown} targetCwd
 * @returns {Promise<'authorized' | 'denied' | 'unknown'>}
 */
export async function authorizeCwd(callerCanonical, targetCwd) {
  if (typeof callerCanonical !== 'string' || callerCanonical === '') return 'unknown'
  const targetCanonical = await canonicalCwd(targetCwd)
  if (targetCanonical === undefined) return 'unknown'
  return isWithinWorkspace(callerCanonical, targetCanonical) ? 'authorized' : 'denied'
}
