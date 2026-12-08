import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_EXPORT_DIR_NAME,
  DEFAULT_MAX_CORRELATION_COMPARISONS,
  DEFAULT_MAX_DEPTH,
  DEFAULT_SUBAGENT_TOOL_PATTERN,
  MAX_CORRELATION_COMPARISONS,
  resolveConfig,
} from '../lib/config.js'

test('defaults come from the documented constants', () => {
  const config = resolveConfig({}, {})
  assert.equal(config.subagentToolPattern, DEFAULT_SUBAGENT_TOOL_PATTERN)
  assert.equal(config.exportDirName, DEFAULT_EXPORT_DIR_NAME)
  assert.equal(config.maxDepth, DEFAULT_MAX_DEPTH)
  assert.equal(config.maxReadChars, 20_000)
  assert.equal(config.maxTreeChars, 100_000)
  assert.equal(config.recordLive, true)
  assert.equal(config.toolName, 'subagent_audit')
  assert.equal(config.dataDir, path.join(os.homedir(), '.dsh', 'state', 'subagent-audit'))
})

test('dataDir honours DSH_HOME and accepts an explicit override', () => {
  const envConfig = resolveConfig({}, { DSH_HOME: '/example/dsh-home' })
  assert.equal(envConfig.dataDir, path.join('/example/dsh-home', 'state', 'subagent-audit'))
  const explicit = resolveConfig({ dataDir: '/example/state/audit' }, { DSH_HOME: '/example/dsh-home' })
  assert.equal(explicit.dataDir, '/example/state/audit')
})

test('numeric options are clamped to their documented ranges', () => {
  const low = resolveConfig({ maxDepth: 0, maxReadChars: 10 })
  assert.equal(low.maxDepth, 1)
  assert.equal(low.maxReadChars, 1_000)
  const high = resolveConfig({ maxDepth: 999, maxReadChars: 1e9 })
  assert.equal(high.maxDepth, 64)
  assert.equal(high.maxReadChars, 500_000)
  const fraction = resolveConfig({ maxDepth: 3.9 })
  assert.equal(fraction.maxDepth, 3)
  const text = resolveConfig({ maxDepth: '5', maxReadChars: 'x' })
  assert.equal(text.maxDepth, DEFAULT_MAX_DEPTH)
  assert.equal(text.maxReadChars, 20_000)
})

test('string options are kept and the regex is compiled from the pattern', () => {
  const config = resolveConfig({
    subagentToolPattern: '^delegate$',
    exportDirName: 'audit-out',
    toolName: 'audit',
    recordLive: false,
  }, {})
  assert.equal(config.subagentToolRegex.test('delegate'), true)
  assert.equal(config.subagentToolRegex.test('subagent'), false)
  assert.equal(config.exportDirName, 'audit-out')
  assert.equal(config.toolName, 'audit')
  assert.equal(config.recordLive, false)
})

test('an invalid configuration fails loudly', () => {
  assert.throws(() => resolveConfig(null), /config must be an object/)
  assert.throws(() => resolveConfig([]), /config must be an object/)
  assert.throws(() => resolveConfig({ subagentToolPattern: '(' }), /invalid subagentToolPattern "\("/)
})

test('resource limits have documented defaults and clamps', () => {
  const config = resolveConfig({}, {})
  assert.equal(config.maxStoreBytes, 10 * 1024 * 1024)
  assert.equal(config.maxStoreRecords, 50_000)
  assert.equal(config.maxSessions, 200)
  assert.equal(config.maxEventsPerSession, 200_000)
  assert.equal(config.maxExportBytes, 50 * 1024 * 1024)
  assert.equal(config.maxFieldBytes, 1024 * 1024)
  assert.equal(config.maxSessionBytes, 16 * 1024 * 1024)
  assert.equal(config.maxTotalSessionBytes, 64 * 1024 * 1024)
  assert.equal(config.maxCorrelationComparisons, DEFAULT_MAX_CORRELATION_COMPARISONS)
  assert.deepEqual(config.excludedToolNames, ['subagent_audit'])
  assert.equal(resolveConfig({ maxSessions: 0 }).maxSessions, 1)
  assert.equal(resolveConfig({ maxExportBytes: 1 }).maxExportBytes, 256 * 1024)
  assert.equal(resolveConfig({ maxFieldBytes: 1 }).maxFieldBytes, 4 * 1024)
  assert.equal(resolveConfig({ maxSessionBytes: 1e9 }).maxSessionBytes, 32 * 1024 * 1024)
  assert.equal(resolveConfig({ maxTotalSessionBytes: 1e9 }).maxTotalSessionBytes, 64 * 1024 * 1024)
  assert.equal(resolveConfig({ maxCorrelationComparisons: 0 }).maxCorrelationComparisons, 1)
  assert.equal(resolveConfig({ maxCorrelationComparisons: 1e9 }).maxCorrelationComparisons, MAX_CORRELATION_COMPARISONS)
})

test('exportDirName cannot escape the working directory', () => {
  for (const value of ['..', '.', '../x', 'a/b', 'a\\b', '/abs']) {
    assert.throws(() => resolveConfig({ exportDirName: value }), /single safe path segment/, value)
  }
})
