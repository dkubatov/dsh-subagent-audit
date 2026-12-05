import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { createIndexer } from '../lib/indexer.js'
import { assertExportTarget, exportAudit, resolveExportDir } from '../lib/export.js'
import {
  externalChildId,
  nativeChildId,
  rootId,
  sessionQuery,
} from './helpers/fixtures.js'

async function treeFor(directory) {
  const config = resolveConfig({ dataDir: directory })
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery(),
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  return { tree: await indexer.buildTree(rootId, { callerCwd: '/work' }), config }
}

test('exports raw, enriched, chat, and per-child files', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    const { tree, config } = await treeFor(directory)
    const result = await exportAudit({ root: tree, cwd: directory, outDir: 'out', config })

    const manifest = JSON.parse(await readFile(path.join(result.directory, 'manifest.json'), 'utf8'))
    assert.equal(manifest.format, 'dsh-subagent-audit/v1')
    assert.equal(manifest.root.sessionId, rootId)
    assert.equal(manifest.counts.runs, 2)
    assert.equal(manifest.counts.native, 1)
    assert.equal(manifest.counts.external, 1)

    const raw = (await readFile(path.join(result.directory, 'parent.raw.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(raw.length, 9)

    const enriched = (await readFile(path.join(result.directory, 'parent.enriched.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    const call = enriched.find(event => event.type === 'tool/call' && event.data.callId === 'call-native')
    assert.equal(call.audit.childId, nativeChildId)
    assert.equal(call.audit.traceAvailable, true)
    const catalog = enriched.find(event => event.type === 'subagent/catalog' && event.data.childId === externalChildId)
    assert.equal(catalog.audit.name, 'agent-2')
    const settlement = enriched.find(event => event.data?.source?.kind === 'subagent-settled')
    assert.equal(settlement.audit.childId, externalChildId)
    assert.equal(settlement.audit.stopReason, 'completed')

    const parentChat = await readFile(path.join(result.directory, 'parent.chat.md'), 'utf8')
    assert.match(parentChat, /### Subagent `agent-1`/)
    assert.match(parentChat, /Final child answer/)
    assert.match(parentChat, /### Subagent `agent-2`/)
    assert.match(parentChat, /External final answer/)
    assert.match(parentChat, /external provider did not expose/)

    const childChat = await readFile(path.join(result.directory, 'subagents', 'child-native.chat.md'), 'utf8')
    assert.match(childChat, /Plan the research\./)
    assert.match(childChat, /file\.txt/)
    assert.match(childChat, /Final child answer/)

    const runs = (await readFile(path.join(result.directory, 'subagents.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    assert.equal(runs.length, 2)
    const native = runs.find(run => run.childId === nativeChildId)
    assert.equal(native.input.prompt, 'Research X')
    assert.equal(native.trace.available, true)
    assert.equal(native.trace.chatPath, 'subagents/child-native.chat.md')
    const external = runs.find(run => run.childId === externalChildId)
    assert.equal(external.trace.available, false)
    assert.equal(external.trace.reason, 'external-provider')
    assert.equal(external.trace.chatPath, null)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects export paths outside the working directory', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    const config = resolveConfig({ dataDir: directory })
    await assert.rejects(
      () => resolveExportDir(directory, '../escape', config),
      /must stay inside the working directory/,
    )
    await assert.rejects(
      () => resolveExportDir(directory, path.resolve(directory, '..', 'escape'), config),
      /must stay inside the working directory/,
    )
    await assert.rejects(
      () => resolveExportDir(directory, '.', config),
      /must be a subdirectory/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects a symlinked export parent that escapes the workspace', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  const outside = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-outside-'))
  try {
    const { symlink } = await import('node:fs/promises')
    await symlink(outside, path.join(directory, 'link'))
    const config = resolveConfig({ dataDir: directory })
    await assert.rejects(
      () => resolveExportDir(directory, 'link/inside', config),
      /resolves outside the working directory/,
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('the default export directory is timestamped and absolute paths inside cwd are allowed', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    const config = resolveConfig({ dataDir: directory })
    assert.equal(await resolveExportDir(directory, undefined, config, Date.UTC(2026, 0, 2, 3, 4, 5)), path.join(directory, 'subagent-audit-export-20260102-030405'))
    await assert.rejects(() => resolveExportDir(directory, '', config, 0), /must be a subdirectory/, 'an empty out_dir is the root and is refused')
    assert.equal(await resolveExportDir(directory, path.join(directory, 'abs-inside'), config), path.join(directory, 'abs-inside'))
    assert.equal(await resolveExportDir(directory, 'a/b/c', config), path.join(directory, 'a', 'b', 'c'), 'missing ancestors are fine')
    await assert.rejects(() => resolveExportDir(directory, `${directory}-sibling/x`, config), /must stay inside/)
    await assert.rejects(() => resolveExportDir(directory, '..', config), /must stay inside/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('enrichment tolerates malformed events and serializeRun omits missing children', async () => {
  const { enrichParentEvents, serializeRun } = await import('../lib/export.js')
  const run = {
    id: 'c1', parentId: 'p', runId: 'r', name: 'n', label: 'l', mode: 'one-shot', local: true, provider: 'spawn', providerSource: 'live',
    status: 'completed', createdAt: 1, startedAt: 2, endedAt: 3, toolCall: { callId: 'call-1' }, input: { prompt: 'P' },
    output: { stopReason: 'completed' }, trace: { available: true, reason: null }, children: 'nope',
  }
  const events = [
    { type: 'tool/call', data: { callId: 'call-1' } },
    { type: 'tool/call', data: {} },
    { type: 'subagent/catalog', data: { childId: 'c1' } },
    { type: 'subagent/catalog', data: {} },
    { type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: 'c1' } } },
    { type: 'user/message', data: { source: { kind: 'subagent-settled' } } },
    { type: 'other' },
    null,
  ]
  const enriched = enrichParentEvents(events, [run])
  assert.equal(enriched[0].audit.kind, 'tool-call')
  assert.equal(enriched[0].audit.runId, 'r')
  assert.equal(enriched[1].audit, undefined)
  assert.equal(enriched[2].audit.kind, 'catalog')
  assert.equal(enriched[3].audit, undefined)
  assert.equal(enriched[4].audit.kind, 'settlement')
  assert.equal(enriched[4].audit.stopReason, 'completed')
  assert.equal(enriched[5].audit, undefined)
  assert.equal(enriched[6], events[6])
  assert.equal(enriched[7], null)

  const serialized = serializeRun({ ...run, trace: { available: false, reason: 'unauthorized' } })
  assert.deepEqual(serialized.children, [])
  assert.equal(serialized.trace.chatPath, null)
  assert.equal(serialized.trace.rawPath, null)
  assert.equal(serialized.trace.inheritedEventCount, 0)
  assert.equal(serialized.trace.ownEventCount, null)
})

test('export counts fall back to the runs when the root carries none', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    const { tree, config } = await treeFor(directory)
    const result = await exportAudit({ root: { ...tree, counts: undefined, title: undefined, cwd: undefined, header: { cwd: '/from-header' } }, cwd: directory, outDir: 'out', config })
    const manifest = JSON.parse(await readFile(path.join(result.directory, 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest.counts, { runs: 2, native: 1, external: 1, untraced: 0 })
    assert.equal(manifest.root.cwd, '/from-header')
    assert.equal(manifest.root.title, null)
    assert.match(manifest.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('assertExportTarget accepts missing or empty directories and a previous bundle only', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    await assertExportTarget(path.join(directory, 'missing'))
    await mkdir(path.join(directory, 'empty'))
    await assertExportTarget(path.join(directory, 'empty'))
    await writeFile(path.join(directory, 'blocker.json'), '{}')
    await mkdir(path.join(directory, 'bundle'))
    await writeFile(path.join(directory, 'bundle', 'manifest.json'), JSON.stringify({ format: 'dsh-subagent-audit/v1' }))
    await assertExportTarget(path.join(directory, 'bundle'))
    await writeFile(path.join(directory, 'bundle', 'manifest.json'), JSON.stringify({ format: 'something-else/v9' }))
    await assert.rejects(() => assertExportTarget(path.join(directory, 'bundle')), /already exists and is not an audit export/)
    // A path whose parent is a file fails with the filesystem error, not ENOENT.
    await assert.rejects(() => assertExportTarget(path.join(directory, 'blocker.json', 'inner')), error => error.code !== 'ENOENT')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
