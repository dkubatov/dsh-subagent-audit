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

/** Default maximum characters returned by one `tree` action. */
export const DEFAULT_MAX_TREE_CHARS = 100_000

/** Default maximum UTF-8 bytes in one untrusted session or lifecycle field. */
export const DEFAULT_MAX_FIELD_BYTES = 1024 * 1024

/** Default maximum measured JSON bytes admitted from one session snapshot. */
export const DEFAULT_MAX_SESSION_BYTES = 16 * 1024 * 1024

/** Default maximum measured JSON bytes retained across one tree walk. */
export const DEFAULT_MAX_TOTAL_SESSION_BYTES = 64 * 1024 * 1024

/** Default bound for the host-global live store read by one audit. */
export const DEFAULT_MAX_STORE_BYTES = 10 * 1024 * 1024

/** Default bound for live-store records consumed by one audit. */
export const DEFAULT_MAX_STORE_RECORDS = 50_000

/** Default bound for sessions read during one tree walk. */
export const DEFAULT_MAX_SESSIONS = 200

/** Default bound for events in one session before the audit fails closed. */
export const DEFAULT_MAX_EVENTS_PER_SESSION = 200_000

/** Default bound for the serialized audit bundle. */
export const DEFAULT_MAX_EXPORT_BYTES = 50 * 1024 * 1024

/** Default bound for generated tree nodes. */
export const DEFAULT_MAX_RUNS = 5_000

/** Default bound for heuristic catalog-to-call candidate comparisons. */
export const DEFAULT_MAX_CORRELATION_COMPARISONS = 100_000

/** Hard ceiling for configured catalog-to-call candidate comparisons. */
export const MAX_CORRELATION_COMPARISONS = 1_000_000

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
  const exportDirName = asString(raw.exportDirName) ?? DEFAULT_EXPORT_DIR_NAME
  if (!/^[A-Za-z0-9._-]+$/u.test(exportDirName) || exportDirName === '.' || exportDirName === '..') {
    throw new Error('subagent-audit: exportDirName must be a single safe path segment')
  }

  const toolName = asString(raw.toolName) ?? 'subagent_audit'
  const extraExcluded = Array.isArray(raw.excludedToolNames)
    ? raw.excludedToolNames.filter(value => typeof value === 'string' && value.length > 0)
    : []

  return {
    dataDir,
    subagentToolPattern: patternText,
    subagentToolRegex,
    excludedToolNames: [...new Set([toolName, ...extraExcluded])],
    maxDepth: clampInteger(raw.maxDepth, DEFAULT_MAX_DEPTH, 1, 64),
    maxReadChars: clampInteger(raw.maxReadChars, DEFAULT_MAX_READ_CHARS, 1_000, 500_000),
    maxTreeChars: clampInteger(raw.maxTreeChars, DEFAULT_MAX_TREE_CHARS, 1_000, 500_000),
    maxFieldBytes: clampInteger(raw.maxFieldBytes, DEFAULT_MAX_FIELD_BYTES, 4 * 1024, 4 * 1024 * 1024),
    maxSessionBytes: clampInteger(raw.maxSessionBytes, DEFAULT_MAX_SESSION_BYTES, 64 * 1024, 32 * 1024 * 1024),
    maxTotalSessionBytes: clampInteger(
      raw.maxTotalSessionBytes,
      DEFAULT_MAX_TOTAL_SESSION_BYTES,
      256 * 1024,
      64 * 1024 * 1024,
    ),
    maxStoreBytes: clampInteger(raw.maxStoreBytes, DEFAULT_MAX_STORE_BYTES, 64 * 1024, 256 * 1024 * 1024),
    maxStoreRecords: clampInteger(raw.maxStoreRecords, DEFAULT_MAX_STORE_RECORDS, 1_000, 1_000_000),
    maxSessions: clampInteger(raw.maxSessions, DEFAULT_MAX_SESSIONS, 1, 5_000),
    maxEventsPerSession: clampInteger(raw.maxEventsPerSession, DEFAULT_MAX_EVENTS_PER_SESSION, 1_000, 10_000_000),
    maxExportBytes: clampInteger(raw.maxExportBytes, DEFAULT_MAX_EXPORT_BYTES, 256 * 1024, 512 * 1024 * 1024),
    maxRuns: clampInteger(raw.maxRuns, DEFAULT_MAX_RUNS, 1, 100_000),
    maxCorrelationComparisons: clampInteger(
      raw.maxCorrelationComparisons,
      DEFAULT_MAX_CORRELATION_COMPARISONS,
      1,
      MAX_CORRELATION_COMPARISONS,
    ),
    exportDirName,
    recordLive: raw.recordLive !== false,
    toolName,
  }
}

function clampInteger(value, fallback, min, max) {
  const number = asFiniteNumber(value)
  if (number === undefined) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}
