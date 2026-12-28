import assert from 'node:assert/strict'
import test from 'node:test'
import { buildReport, markdown, parseArgs, run } from '../tools/check-upstream-releases.mjs'

const matrix = {
  channels: {
    next: { dsh: '0.3.0-rc.5', plugin: '0.1.2-rc.1', status: 'candidate' },
  },
  tracked: {
    dsh: {
      package: '@deepseek-ai/dsh',
      distTags: { latest: '0.3.0-rc.4', next: '0.3.0-rc.5' },
    },
    upstreamPlugin: {
      package: '@deepseek-ai/dsh-subagent-codex',
      distTags: { latest: '0.0.1-rc.1', next: '0.3.0-rc.5' },
    },
  },
}

const unchangedTags = {
  dsh: { latest: '0.3.0-rc.4', next: '0.3.0-rc.5' },
  upstreamPlugin: { latest: '0.0.1-rc.1', next: '0.3.0-rc.5' },
}

function response(tags, ok = true, status = 200) {
  return { ok, status, json: async () => ({ 'dist-tags': tags }) }
}

async function runWithTags(tags, argv = []) {
  const output = []
  const errors = []
  const code = await run(argv, {
    matrix,
    fetchImpl: async url => response(url.endsWith('/dsh') ? tags.dsh : tags.upstreamPlugin),
    stdout: text => output.push(text),
    stderr: text => errors.push(text),
    now: () => new Date('2026-12-24T07:00:00.000Z'),
  })
  return { code, output, errors }
}

test('parses JSON and report flags', () => {
  assert.deepEqual(parseArgs(['--json', '--report', 'upstream.md']), {
    json: true,
    report: 'upstream.md',
    matrix: parseArgs([]).matrix,
  })
  assert.throws(() => parseArgs(['--report']), /requires a path/u)
  assert.throws(() => parseArgs(['--unknown']), /Unknown argument/u)
})

test('exits zero when all tracked tags match', async () => {
  const result = await runWithTags(unchangedTags, ['--json'])
  assert.equal(result.code, 0)
  assert.deepEqual(result.errors, [])
  const report = JSON.parse(result.output[0])
  assert.deepEqual(report.drift, [])
  assert.equal(report.rows.length, 4)
})

test('exits one and reports changed or newly added dist-tags', async () => {
  const result = await runWithTags({
    dsh: { latest: '0.3.0-rc.5', next: '0.3.0-rc.5', alpha: '0.4.0-alpha.1' },
    upstreamPlugin: unchangedTags.upstreamPlugin,
  })
  assert.equal(result.code, 1)
  assert.match(result.output[0], /Tracked npm dist-tag changes were detected/u)
  const report = buildReport(matrix, '2026-12-24T07:00:00.000Z', {
    dsh: { 'dist-tags': { latest: '0.3.0-rc.5', next: '0.3.0-rc.5', alpha: '0.4.0-alpha.1' } },
    upstreamPlugin: { 'dist-tags': unchangedTags.upstreamPlugin },
  })
  assert.deepEqual(report.drift.map(item => item.tag), ['alpha', 'latest'])
})

test('renders registry tags and versions as safe Markdown cells', () => {
  const report = buildReport(matrix, '2026-12-24T07:00:00.000Z', {
    dsh: { 'dist-tags': { ...unchangedTags.dsh, constructor: '0.1.0', 'x|y': 'release`value\nInjected|payload' } },
    upstreamPlugin: { 'dist-tags': unchangedTags.upstreamPlugin },
  })
  const constructorDrift = report.drift.find(item => item.tag === 'constructor')
  assert.equal(constructorDrift.expected, null)
  const body = markdown(report)
  assert.match(body, /x&#124;y/u)
  assert.match(body, /release`value Injected&#124;payload/u)
  assert.doesNotMatch(body, /release`value\nInjected/u)
})

test('exits two for registry failures', async () => {
  const output = []
  const errors = []
  const code = await run(['--json'], {
    matrix,
    fetchImpl: async () => response({}, false, 503),
    stdout: text => output.push(text),
    stderr: text => errors.push(text),
  })
  assert.equal(code, 2)
  assert.deepEqual(output, [])
  assert.match(errors[0], /HTTP 503/u)
})

test('returns two for malformed registry dist-tags rather than treating them as drift', async () => {
  const errors = []
  const code = await run(['--json'], {
    matrix,
    fetchImpl: async () => response(['not-a-tag-map']),
    stdout: assert.fail,
    stderr: text => errors.push(text),
  })
  assert.equal(code, 2)
  assert.match(errors[0], /no dist-tags map/u)
})

test('rejects malformed compatibility channel entries with exit code two', async () => {
  const errors = []
  let fetchCalls = 0
  const code = await run(['--json'], {
    matrix: { ...matrix, channels: { next: null } },
    fetchImpl: async () => { fetchCalls += 1; return response({}) },
    stdout: assert.fail,
    stderr: text => errors.push(text),
  })
  assert.equal(code, 2)
  assert.equal(fetchCalls, 0)
  assert.match(errors[0], /invalid compatibility channel/u)
})

test('writes a Markdown report when requested', async () => {
  let saved
  const output = []
  const code = await run(['--report', 'report.md', '--json'], {
    matrix,
    fetchImpl: async url => response(url.endsWith('/dsh') ? unchangedTags.dsh : unchangedTags.upstreamPlugin),
    stdout: text => output.push(text),
    stderr: assert.fail,
    writeText: async (path, content) => { saved = { path, content } },
    now: () => new Date('2026-12-24T07:00:00.000Z'),
  })
  assert.equal(code, 0)
  assert.equal(saved.path, 'report.md')
  assert.match(saved.content, /No tracked npm dist-tag changes/u)
  assert.equal(JSON.parse(output[0]).drift.length, 0)
})
