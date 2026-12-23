import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { createIndexer } from '../lib/indexer.js'
import { enrichParentEvents, exportAudit, resolveExportDir, serializeRun } from '../lib/export.js'
import { renderRead } from '../lib/render.js'
import { work } from './helpers/workspace.js'
import {
  externalChildId,
  nativeChildId,
  rootId,
  sessionQuery,
} from './helpers/fixtures.js'

async function treeFor(directory, options = {}) {
  const config = resolveConfig({ dataDir: directory, ...options.config })
  const indexer = createIndexer({
    getSessionQuery: () => options.sessionQuery ?? sessionQuery(),
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  return { tree: await indexer.buildTree(options.rootId ?? rootId, { callerCwd: work }), config }
}

test('exports raw, enriched, chat and per-child files', async () => {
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
    assert.equal(manifest.counts.activations, 0)
    assert.equal(manifest.files.gitignore, '.gitignore')
    assert.equal(await readFile(path.join(result.directory, '.gitignore'), 'utf8'), '*\n')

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
    assert.match(childChat, /Full raw log: \[subagents\/child-native\.raw\.jsonl\]\(subagents\/child-native\.raw\.jsonl\)/)

    const runs = (await readFile(path.join(result.directory, 'subagents.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    assert.equal(runs.length, 2)
    const native = runs.find(run => run.childId === nativeChildId)
    assert.equal(native.input.prompt, 'Research X')
    assert.equal(native.trace.available, true)
    assert.equal(native.trace.chatPath, 'subagents/child-native.chat.md')
    assert.deepEqual(native.runs, [])
    const external = runs.find(run => run.childId === externalChildId)
    assert.equal(external.trace.available, false)
    assert.equal(external.trace.reason, 'external-provider')
    assert.equal(external.trace.chatPath, null)

    const files = await readdir(result.directory, { recursive: true })
    assert.ok(files.includes(path.join('subagents', 'child-native.raw.jsonl')))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R25: a replacement root at the same path is detected and preserved', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'audit-identity-'))
  try {
    const { tree, config } = await treeFor(directory)
    const target = path.join(directory, 'out')
    const old = path.join(directory, 'original')
    let replaced = false
    const signal = { throwIfAborted() {
      if (!replaced && existsSync(path.join(target, '.gitignore'))) {
        renameSync(target, old)
        mkdirSync(target)
        writeFileSync(path.join(target, '.gitignore'), 'foreign')
        replaced = true
      }
    } }
    await assert.rejects(() => exportAudit({ root: tree, cwd: directory, outDir: 'out', config, signal }), /changed during the export/)
    assert.equal(replaced, true)
    assert.equal(await readFile(path.join(target, '.gitignore'), 'utf8'), 'foreign')
    assert.equal(await readFile(path.join(old, '.gitignore'), 'utf8'), '*\n')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R25: cleanup preserves a substituted file and removes owned siblings', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'audit-identity-'))
  try {
    const { tree, config } = await treeFor(directory)
    const target = path.join(directory, 'out')
    const signal = { throwIfAborted() {
      const file = path.join(target, 'parent.raw.jsonl')
      if (existsSync(file) && statSync(file).size > 0) {
        renameSync(file, path.join(directory, 'original-raw'))
        writeFileSync(file, 'foreign')
        throw new Error('synthetic interruption')
      }
    } }
    await assert.rejects(() => exportAudit({ root: tree, cwd: directory, outDir: 'out', config, signal }), /synthetic interruption/)
    assert.equal(await readFile(path.join(target, 'parent.raw.jsonl'), 'utf8'), 'foreign')
    assert.deepEqual(await readdir(target), ['parent.raw.jsonl'])
    assert.ok((await readFile(path.join(directory, 'original-raw'), 'utf8')).length > 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R25: a substituted subagents directory is not written or cleaned', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'audit-identity-'))
  try {
    const { tree, config } = await treeFor(directory)
    const target = path.join(directory, 'out', 'subagents')
    let replaced = false
    const signal = { throwIfAborted() {
      if (!replaced && existsSync(target)) {
        renameSync(target, path.join(directory, 'original-subagents'))
        mkdirSync(target)
        writeFileSync(path.join(target, 'foreign'), 'untouched')
        replaced = true
      }
    } }
    await assert.rejects(() => exportAudit({ root: tree, cwd: directory, outDir: 'out', config, signal }), /changed during the export/)
    assert.equal(replaced, true)
    assert.deepEqual(await readdir(target), ['foreign'])
    assert.equal(await readFile(path.join(target, 'foreign'), 'utf8'), 'untouched')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('long export content is preserved; read marks only its own truncation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    const longPrompt = `PROMPT-BEGIN ${'p'.repeat(20_000)} PROMPT-END`
    const longReasoning = `REASONING-BEGIN ${'r'.repeat(20_000)} REASONING-END`
    const longResult = `RESULT-BEGIN ${'x'.repeat(20_000)} RESULT-END`
    const map = new Map([
      ['long-root', {
        header: { id: 'long-root', version: 1, createdAt: 1, cwd: work },
        events: [
          { seq: 1, time: 1, type: 'tool/call', data: { callId: 'lc', name: 'subagent', arguments: JSON.stringify({ prompt: longPrompt, description: 'Long' }) } },
          { seq: 2, time: 2, type: 'subagent/catalog', data: { childId: 'long-child', mode: 'one-shot', label: 'Long', name: 'agent-long', childCreatedAt: 2 } },
        ],
      }],
      ['long-child', {
        header: { id: 'long-child', version: 1, createdAt: 2, cwd: work, parentSession: 'long-root' },
        events: [
          { seq: 1, time: 3, type: 'subagent/descriptor', data: { version: 3, provider: 'spawn', mode: 'one-shot' } },
          { seq: 2, time: 4, type: 'user/message', data: { content: [{ type: 'text', text: longPrompt }], source: { kind: 'user' } }, surfaceOp: 'append' },
          { seq: 3, time: 5, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: longReasoning }] } }, surfaceOp: 'append' },
          { seq: 4, time: 6, type: 'tool/call', data: { callId: 'bt', name: 'bash', arguments: JSON.stringify({ cmd: 'long' }) } },
          { seq: 5, time: 7, type: 'tool/result', data: { message: { toolCallId: 'bt', content: [{ type: 'text', text: longResult }] } }, surfaceOp: 'append' },
          { seq: 6, time: 8, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'FINAL-CONTROL-MARKER' }] } }, surfaceOp: 'append' },
          { seq: 7, time: 9, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ],
      }],
    ])
    const query = {
      async readSession(id) {
        const entry = map.get(id)
        if (entry === undefined) throw new Error('missing')
        return { session: entry.header, inheritedEventCount: 0, events: entry.events }
      },
    }
    const { tree, config } = await treeFor(directory, { sessionQuery: query, rootId: 'long-root' })
    const native = tree.children[0]
    const exported = await exportAudit({ root: tree, cwd: directory, outDir: 'out', config })
    const child = await readFile(path.join(exported.directory, 'subagents', 'long-child.chat.md'), 'utf8')
    assert.ok(child.includes('PROMPT-END'))
    assert.ok(child.includes('REASONING-END'))
    assert.ok(child.includes('RESULT-END'))
    assert.ok(child.includes('FINAL-CONTROL-MARKER'))
    assert.ok(!child.includes('block truncated'), 'export has no hidden block caps')

    const read = renderRead(native, 300)
    assert.match(read, /truncated at 300 characters/)
    assert.ok(!read.includes('FINAL-CONTROL-MARKER'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('export refuses a bundle above the configured size limit and leaves no directory', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    const huge = 'z'.repeat(300_000)
    const map = new Map([
      ['huge-root', {
        header: { id: 'huge-root', version: 1, createdAt: 1, cwd: work },
        events: [{ seq: 1, time: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: huge }] } }, surfaceOp: 'append' }],
      }],
    ])
    const query = {
      async readSession(id) {
        const entry = map.get(id)
        if (entry === undefined) throw new Error('missing')
        return { session: entry.header, inheritedEventCount: 0, events: entry.events }
      },
    }
    const { tree, config } = await treeFor(directory, {
      sessionQuery: query,
      rootId: 'huge-root',
      config: { maxExportBytes: 256 * 1024 },
    })
    await assert.rejects(
      () => exportAudit({ root: tree, cwd: directory, outDir: 'too-big', config }),
      /exceeds the export size limit/,
    )
    await assert.rejects(() => readdir(path.join(directory, 'too-big')), /ENOENT/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('export rejects an oversized JSON record before serializing later properties', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    let touched = false
    const event = { payload: 'z'.repeat(300_000) }
    Object.defineProperty(event, 'later', {
      enumerable: true,
      get() {
        touched = true
        return 'must not be serialized'
      },
    })
    const root = {
      id: 'bounded-root',
      title: null,
      cwd: directory,
      header: { cwd: directory },
      events: [event],
      children: [],
      counts: { runs: 0, native: 0, external: 0, untraced: 0, activations: 0 },
      limits: {},
    }
    const config = resolveConfig({ dataDir: directory, maxExportBytes: 256 * 1024 })
    await assert.rejects(
      () => exportAudit({ root, cwd: directory, outDir: 'bounded-json', config }),
      /exceeds the export size limit/,
    )
    assert.equal(touched, false)
    await assert.rejects(() => readdir(path.join(directory, 'bounded-json')), /ENOENT/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('resolveExportDir falls back to the lexical root when the workspace is missing', async () => {
  const missing = path.join(os.tmpdir(), `audit-missing-root-${Date.now()}`)
  await assert.rejects(
    () => resolveExportDir(missing, 'bundle', resolveConfig({ dataDir: os.tmpdir() })),
    /out_dir parent must already exist inside the working directory/,
  )
})

test('resolveExportDir requires a new directory inside cwd and rejects absolute paths', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  const outside = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-outside-'))
  try {
    const config = resolveConfig({ dataDir: directory })
    await assert.rejects(() => resolveExportDir(directory, path.join(directory, 'abs'), config), /relative path/)
    await assert.rejects(() => resolveExportDir(directory, path.resolve(directory, '..', 'escape'), config), /relative path/)
    await assert.rejects(() => resolveExportDir(directory, '../escape', config), /relative path/)
    await assert.rejects(() => resolveExportDir(directory, 'a/../b', config), /relative path/)
    await assert.rejects(() => resolveExportDir(directory, 'missing/parent', config), /parent must already exist/)
    await assert.rejects(() => resolveExportDir(directory, '.', config), /new subdirectory/)
    await mkdir(path.join(directory, 'existing'))
    await assert.rejects(() => resolveExportDir(directory, 'existing', config), /already exists/)
    if (process.platform !== 'win32') {
      await symlink(outside, path.join(directory, 'link'))
      await assert.rejects(() => resolveExportDir(directory, 'link/new', config), /outside the working directory/)
    }
    const first = await resolveExportDir(directory, undefined, config, Date.UTC(2026, 0, 2, 3, 4, 5))
    const second = await resolveExportDir(directory, undefined, config, Date.UTC(2026, 0, 2, 3, 4, 5))
    assert.notEqual(first, second)
    assert.match(path.basename(first), /^subagent-audit-export-20260102-030405-[0-9a-f]{8}$/)
  } finally {
    await rm(directory, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test('enrichment tolerates malformed events and serializeRun includes run history', () => {
  const run = {
    id: 'c1', parentId: 'p', runId: 'r2', name: 'n', label: 'l', mode: 'one-shot', local: true,
    provider: 'spawn', providerSource: 'live', status: 'running', createdAt: 1, startedAt: 2, endedAt: null,
    toolCall: { callId: 'call-1' }, input: { prompt: 'P' }, output: { stopReason: null },
    trace: { available: false, reason: 'unauthorized' },
    runs: [{ runId: 'r1' }, { runId: 'r2', input: { toolCallId: 'call-1', correlation: 'exact' } }],
    children: 'nope',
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
  assert.equal(enriched[0].audit.runId, 'r2')
  assert.equal(enriched[1].audit, undefined)
  assert.equal(enriched[2].audit.kind, 'catalog')
  assert.equal(enriched[2].audit.traceReason, 'unauthorized')
  assert.equal(enriched[3].audit, undefined)
  assert.equal(enriched[4].audit.kind, 'settlement')
  assert.equal(enriched[5].audit, undefined)
  assert.equal(enriched[6], events[6])
  assert.equal(enriched[7], null)

  const serialized = serializeRun(run)
  assert.deepEqual(serialized.children, [])
  assert.equal(serialized.trace.chatPath, null)
  assert.equal(serialized.trace.rawPath, null)
  assert.equal(serialized.trace.inheritedEventCount, 0)
  assert.equal(serialized.runs.length, 2)
})

test('export counts fall back to the runs when the root carries none', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    const { tree, config } = await treeFor(directory)
    const result = await exportAudit({
      root: { ...tree, counts: undefined, title: undefined, cwd: undefined, header: { cwd: '/from-header' } },
      cwd: directory,
      outDir: 'out',
      config,
    })
    const manifest = JSON.parse(await readFile(path.join(result.directory, 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest.counts, { runs: 2, native: 1, external: 1, untraced: 0, activations: 0 })
    assert.equal(manifest.root.cwd, '/from-header')
    assert.equal(manifest.root.title, null)
    assert.match(manifest.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R19: the export budget includes the manifest and all files', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-export-'))
  try {
    const events = []
    for (let index = 0; index < 1_200; index += 1) {
      events.push({
        seq: index + 1,
        time: index + 1,
        type: 'subagent/catalog',
        data: { childId: `external-${index}`, mode: 'external', label: `L${index}`, name: `agent-${index}`, childCreatedAt: index },
      })
    }
    const query = {
      async readSession() {
        return { session: { id: 'manifest-root', version: 1, createdAt: 1, cwd: work }, inheritedEventCount: 0, events }
      },
    }
    const { tree, config } = await treeFor(directory, {
      sessionQuery: query,
      rootId: 'manifest-root',
      config: { maxExportBytes: 256 * 1024 },
    })
    await assert.rejects(
      () => exportAudit({ root: tree, cwd: directory, outDir: 'manifest-too-big', config }),
      /exceeds the export size limit/,
    )
    await assert.rejects(() => readdir(path.join(directory, 'manifest-too-big')), /ENOENT/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
