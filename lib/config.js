import os from 'node:os'
import path from 'node:path'
import { asFiniteNumber, asString, isObject } from './util.js'

/** Default pattern matching the `subagent` tool and its provider-suffixed variants. */
export const DEFAULT_SUBAGENT_TOOL_PATTERN = '^subagent(?:_|$)'

/** Default export directory name prefix. */
export const DEFAULT_EXPORT_DIR_NAME = 'subagent-audit-export'

/** Default maximum number of nested child levels read by the indexer. */
export const DEFAULT_MAX_DEPTH = 12

/** Default maximum characters returned by one `read` action. */
export const DEFAULT_MAX_READ_CHARS = 20_000

/**
 * Resolve plugin configuration with conservative defaults.
 * @param {Record<string, unknown>} raw
 * @param {NodeJS.ProcessEnv} env
 */
export function resolveConfig(raw = {}, env = process.env) {
  if (!isObject(raw)) throw new Error('subagent-audit: config must be an object')

  const patternText = asString(raw.subagentToolPattern) ?? DEFAULT_SUBAGENT_TOOL_PATTERN
  let subagentToolRegex
  try {
    subagentToolRegex = new RegExp(patternText)
  } catch (error) {
    throw new Error(`subagent-audit: invalid subagentToolPattern "${patternText}": ${error.message}`)
  }

  const home = asString(env.DSH_HOME) ?? path.join(os.homedir(), '.dsh')
  const dataDir = path.resolve(asString(raw.dataDir) ?? path.join(home, 'state', 'subagent-audit'))

  return {
    dataDir,
    subagentToolPattern: patternText,
    subagentToolRegex,
    maxDepth: clampInteger(raw.maxDepth, DEFAULT_MAX_DEPTH, 1, 64),
    maxReadChars: clampInteger(raw.maxReadChars, DEFAULT_MAX_READ_CHARS, 1_000, 500_000),
    exportDirName: asString(raw.exportDirName) ?? DEFAULT_EXPORT_DIR_NAME,
    recordLive: raw.recordLive !== false,
    toolName: asString(raw.toolName) ?? 'subagent_audit',
  }
}

function clampInteger(value, fallback, min, max) {
  const number = asFiniteNumber(value)
  if (number === undefined) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}
