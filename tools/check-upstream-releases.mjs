#!/usr/bin/env node
/**
 * Check npm dist-tags recorded in compatibility.json.
 *
 * Exit codes:
 *   0 - tracked dist-tags match
 *   1 - tracked dist-tag drift detected
 *   2 - invalid input, network failure, or registry error
 *
 * Usage:
 *   node tools/check-upstream-releases.mjs
 *   node tools/check-upstream-releases.mjs --json --report report.md
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const DEFAULT_MATRIX = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'compatibility.json')

export function parseArgs(argv) {
  const options = { json: false, report: undefined, matrix: DEFAULT_MATRIX }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--report') options.report = argv[++index]
    else if (arg === '--matrix') options.matrix = argv[++index]
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (argv.includes('--report') && (options.report === undefined || options.report.startsWith('--'))) {
    throw new Error('--report requires a path')
  }
  if (argv.includes('--matrix') && (options.matrix === undefined || options.matrix.startsWith('--'))) {
    throw new Error('--matrix requires a path')
  }
  return options
}

function packageUrl(name) {
  return `https://registry.npmjs.org/${encodeURIComponent(name).replace('%2F', '/')}`
}

async function readPackument(name, fetchImpl) {
  const response = await fetchImpl(packageUrl(name), {
    headers: { accept: 'application/json', 'user-agent': 'dsh-subagent-audit-upstream-watch/1' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
  const body = await response.json()
  if (!isRecord(body) || !isRecord(body['dist-tags'])) {
    throw new Error(`${name}: response has no dist-tags map`)
  }
  for (const [tag, version] of Object.entries(body['dist-tags'])) {
    if (tag.length === 0 || typeof version !== 'string' || version.length === 0) {
      throw new Error(`${name}: response has an invalid dist-tag`)
    }
  }
  return body
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateMatrix(matrix) {
  if (!isRecord(matrix) || !isRecord(matrix.tracked)) {
    throw new Error('compatibility.json has no tracked package map')
  }
  const entries = Object.entries(matrix.tracked)
  if (entries.length === 0) throw new Error('compatibility.json has no tracked packages')
  for (const [key, item] of entries) {
    if (!isRecord(item) || typeof item.package !== 'string' || item.package.length === 0) {
      throw new Error(`${key}: missing package name`)
    }
    if (!isRecord(item.distTags)) {
      throw new Error(`${key}: missing distTags map`)
    }
    for (const [tag, version] of Object.entries(item.distTags)) {
      if (tag.length === 0 || typeof version !== 'string' || version.length === 0) {
        throw new Error(`${key}: invalid tracked dist-tag`)
      }
    }
  }
  if (matrix.channels !== undefined) {
    if (!isRecord(matrix.channels)) throw new Error('compatibility.json channels must be an object')
    for (const [channel, target] of Object.entries(matrix.channels)) {
      if (!isRecord(target) || typeof target.dsh !== 'string' || target.dsh.length === 0
        || (target.plugin !== null && typeof target.plugin !== 'string')
        || typeof target.status !== 'string' || target.status.length === 0) {
        throw new Error(`${channel}: invalid compatibility channel`)
      }
    }
  }
  return entries
}

export function buildReport(matrix, checkedAt, packages) {
  const drift = []
  const rows = []
  for (const [key, tracked] of Object.entries(matrix.tracked)) {
    const actual = packages[key]?.['dist-tags'] ?? {}
    const expected = tracked.distTags
    for (const tag of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
      const wanted = Object.hasOwn(expected, tag) ? expected[tag] : undefined
      const got = Object.hasOwn(actual, tag) ? actual[tag] : undefined
      const changed = wanted !== got
      if (changed) {
        drift.push({ packageKey: key, package: tracked.package, tag, expected: wanted ?? null, actual: got ?? null })
      }
      rows.push({ key, package: tracked.package, tag, expected: wanted ?? null, actual: got ?? null, changed })
    }
  }
  return {
    schemaVersion: 1,
    checkedAt,
    drift,
    packages: Object.fromEntries(Object.entries(packages).map(([key, body]) => [key, body['dist-tags'] ?? {}])),
    rows,
    targets: matrix.channels ?? {},
  }
}

function codeSpan(value) {
  const text = String(value ?? '—').replace(/[\r\n]+/g, ' ').replace(/\|/g, '&#124;')
  const longestBacktickRun = Math.max(0, ...[...text.matchAll(/`+/g)].map(match => match[0].length))
  const fence = '`'.repeat(longestBacktickRun + 1)
  const padding = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return `${fence}${padding}${text}${padding}${fence}`
}

export function markdown(report) {
  const lines = ['# Upstream DSH release drift', '', `Checked at: ${report.checkedAt}`, '']
  if (report.drift.length === 0) {
    lines.push('No tracked npm dist-tag changes detected.', '')
  } else {
    lines.push('Tracked npm dist-tag changes were detected:', '')
    lines.push('| Package | Tag | Tracked | Current |', '|---|---|---|---|')
    for (const item of report.drift) {
      lines.push(`| ${codeSpan(item.package)} | ${codeSpan(item.tag)} | ${codeSpan(item.expected)} | ${codeSpan(item.actual)} |`)
    }
    lines.push('')
  }
  lines.push('## Current tags', '', '| Package | Tag | Version |', '|---|---|---|')
  for (const row of report.rows) {
    lines.push(`| ${codeSpan(row.package)} | ${codeSpan(row.tag)} | ${codeSpan(row.actual)} |`)
  }
  lines.push('', '## Compatibility targets', '')
  for (const [channel, target] of Object.entries(report.targets)) {
    const plugin = target.plugin === null ? 'not assigned' : codeSpan(target.plugin)
    lines.push(`- ${codeSpan(channel)}: DSH ${codeSpan(target.dsh)}, plugin ${plugin}, status ${codeSpan(target.status)}`)
  }
  if (report.drift.length > 0) {
    lines.push('', 'Action: verify the new host or upstream plugin before updating `compatibility.json`; do not publish a candidate before the required checks.', '')
  } else {
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Run the check. Dependency injection keeps exit-code behavior testable without network access.
 * @param {string[]} argv
 * @param {{ matrix?: object, fetchImpl?: typeof fetch, readText?: typeof readFile, writeText?: typeof writeFile,
 *   stdout?: (text: string) => void, stderr?: (text: string) => void, now?: () => Date }} [dependencies]
 * @returns {Promise<number>}
 */
export async function run(argv = process.argv.slice(2), dependencies = {}) {
  const stdout = dependencies.stdout ?? (text => console.log(text))
  const stderr = dependencies.stderr ?? (text => console.error(text))
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    stderr(`Upstream check failed: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  if (options.help) {
    stdout('Usage: node tools/check-upstream-releases.mjs [--json] [--report <path>] [--matrix <path>]')
    return 0
  }

  let matrix
  let packages
  try {
    matrix = dependencies.matrix ?? JSON.parse(await (dependencies.readText ?? readFile)(options.matrix, 'utf8'))
    const tracked = validateMatrix(matrix)
    const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch
    if (typeof fetchImpl !== 'function') throw new Error('global fetch is unavailable')
    packages = Object.fromEntries(await Promise.all(tracked.map(async ([key, item]) => [key, await readPackument(item.package, fetchImpl)])))
  } catch (error) {
    stderr(`Upstream check failed: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  let report
  let body
  try {
    report = buildReport(matrix, (dependencies.now ?? (() => new Date()))().toISOString(), packages)
    body = markdown(report)
  } catch (error) {
    stderr(`Upstream check failed: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  if (options.report !== undefined) {
    try {
      await (dependencies.writeText ?? writeFile)(options.report, body, 'utf8')
    } catch (error) {
      stderr(`Cannot write report: ${error instanceof Error ? error.message : String(error)}`)
      return 2
    }
  }
  try {
    stdout(options.json ? JSON.stringify(report, null, 2) : body)
  } catch (error) {
    stderr(`Cannot print report: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  return report.drift.length > 0 ? 1 : 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().then(code => { process.exitCode = code })
}
