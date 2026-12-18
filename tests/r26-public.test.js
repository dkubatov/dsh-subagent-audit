import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { JsonlStore } from '../lib/store.js'
import { createFakeCtx } from './helpers/fake-ctx.js'

const ROOT = 'r26-root'
const CHILD = 'r26-child'
const NESTED = 'r26-nested'
const SECRET = 'R26_OMITTED_NESTED_CONTENT'

async function scenario({ nested = false, corrupt = false, schemaInvalid = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'audit-r26-'))
  const workspace = path.join(dir, 'workspace')
  const dataDir = path.join(dir, 'data')
  await mkdir(workspace)
  const store = new JsonlStore(dataDir)
  await store.append({ v: 1, kind: 'start', at: 1, runId: 'root-run', childId: CHILD,
    parentSessionId: ROOT, provider: 'spawn', local: true,
    input: { toolName: 'subagent', toolCallId: 'root-call', args: { prompt: 'ordinary prompt' } } })
  await store.append({ v: 1, kind: 'end', at: 2, runId: 'root-run', childId: CHILD,
    parentSessionId: ROOT, provider: 'spawn', local: true, stopReason: 'completed',
    output: [{ type: 'text', text: 'ordinary output' }] })
  if (nested) {
    await store.append({ v: 1, kind: 'start', at: 3, runId: 'nested-run', childId: NESTED,
      parentSessionId: CHILD, provider: 'codex', local: false,
      input: { toolName: 'subagent_codex', toolCallId: 'nested-call', args: { prompt: SECRET } } })
  }
  if (schemaInvalid) {
    const base = { v: 1, kind: 'start', at: 10, runId: 'invalid-run', childId: 'invalid-child',
      parentSessionId: ROOT, provider: 'spawn', local: true }
    const invalid = [
      { ...base, kind: 'unknown' },
      { ...base, childId: undefined },
      { ...base, runId: 7 },
      { ...base, parentSessionId: '' },
      { ...base, local: 'true' },
      { ...base, v: 2 },
      { ...base, at: 'now' },
    ]
    for (const record of invalid) await store.append(record)
  }
  if (corrupt) await appendFile(path.join(dataDir, 'runs.jsonl'), '{broken json\n42\n')
  const { ctx, tools, services, dispose } = createFakeCtx()
  services.workingDirectory = { get: () => workspace }
  services.sessionQuery = { async readSession(id) {
    if (id === ROOT) return { session: { id, cwd: workspace }, events: [] }
    if (id === CHILD) return { session: { id, cwd: workspace, parentSession: ROOT }, events: [
      { seq: 1, time: 1, type: 'assistant/message', surfaceOp: 'append',
        data: { message: { content: [{ type: 'text', text: 'ordinary child trace' }] } } },
    ] }
    throw new Error('missing')
  } }
  apply(ctx, { dataDir, recordLive: false, maxDepth: 1 })
  const tool = tools.get('subagent_audit')
  const exec = { agent: { id: ROOT, session: { id: ROOT, header: { cwd: workspace } } } }
  try {
    const tree = await tool.execute({ action: 'tree' }, exec)
    const read = await tool.execute({ action: 'read', child_id: CHILD }, exec)
    const summary = await tool.execute({ action: 'export', out_dir: 'out' }, exec)
    const manifest = JSON.parse(await readFile(path.join(workspace, 'out', 'manifest.json'), 'utf8'))
    const runs = await readFile(path.join(workspace, 'out', 'subagents.jsonl'), 'utf8')
    const chat = await readFile(path.join(workspace, 'out', 'parent.chat.md'), 'utf8')
    return { tree, read, summary, manifest, runs, chat }
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
}

test('R26 public actions mark a live-only nested child omitted at maxDepth', async () => {
  const result = await scenario({ nested: true })
  assert.equal(result.manifest.limits.depthTruncated, true)
  assert.match(result.tree, /depth.*(?:limit|truncat|omit)/i)
  assert.match(result.read, /depth.*(?:limit|truncat|omit)/i)
  assert.match(result.summary, /depth.*(?:limit|truncat|omit)/i)
  for (const value of Object.values(result)) {
    assert.ok(!JSON.stringify(value).includes(SECRET), 'omitted nested content leaked')
  }
  assert.doesNotMatch(result.runs, new RegExp(NESTED))
})

test('R26 corrupt store is incomplete without other limits and exposes its reason', async () => {
  const result = await scenario({ corrupt: true })
  const limits = result.manifest.limits
  assert.equal(limits.depthTruncated, false)
  assert.equal(limits.runsTruncated, false)
  assert.equal(limits.liveStore.corrupt, 2)
  assert.equal(limits.liveStoreTruncated, true)
  assert.ok(limits.liveStore.reasons.includes('corrupt'))
  for (const [name, text] of Object.entries({ tree: result.tree, read: result.read, summary: result.summary })) {
    assert.match(text, /corrupt/i, `${name} must identify the corrupt store`)
    assert.match(text, /incomplete|truncat|omitt|skipp/i, `${name} must signal incomplete audit`)
  }
})

test('schema-invalid lifecycle objects mark every public audit action incomplete', async () => {
  const result = await scenario({ schemaInvalid: true })
  const limits = result.manifest.limits
  assert.equal(limits.liveStore.corrupt, 0)
  assert.equal(limits.liveStore.schemaInvalid, 7)
  assert.equal(limits.liveStoreTruncated, true)
  assert.deepEqual(limits.liveStore.reasons, ['schema-invalid'])
  for (const [name, text] of Object.entries({ tree: result.tree, read: result.read, summary: result.summary })) {
    assert.match(text, /schema-invalid/i, `${name} must identify schema-invalid lifecycle evidence`)
    assert.match(text, /incomplete/i, `${name} must signal incomplete audit`)
  }
  assert.match(result.read, /ordinary child trace/)
  assert.match(result.runs, /ordinary prompt/)
  assert.doesNotMatch(result.runs, /invalid-child/)
})

test('R26 ordinary audit remains complete and usable', async () => {
  const result = await scenario()
  assert.equal(result.manifest.limits.depthTruncated, false)
  assert.equal(result.manifest.limits.runsTruncated, false)
  assert.equal(result.manifest.limits.liveStoreTruncated, false)
  assert.equal(result.manifest.limits.liveStore.corrupt, 0)
  assert.equal(result.manifest.limits.liveStore.schemaInvalid, 0)
  assert.deepEqual(result.manifest.limits.liveStore.reasons, [])
  assert.match(result.tree, /r26-child/)
  assert.match(result.read, /ordinary child trace/)
  assert.match(result.runs, /ordinary prompt/)
  assert.match(result.summary, /Exported subagent audit/)
  for (const text of [result.tree, result.read, result.summary]) {
    assert.doesNotMatch(text, /corrupt|incomplete|truncated|depth limit reached/i)
  }
})
