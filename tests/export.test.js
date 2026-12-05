import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { createIndexer } from '../lib/indexer.js'
import { exportAudit, resolveExportDir } from '../lib/export.js'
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
  return { tree: await indexer.buildTree(rootId), config }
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
