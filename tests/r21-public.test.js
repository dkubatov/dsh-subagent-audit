import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { JsonlStore } from '../lib/store.js'
import { createFakeCtx } from './helpers/fake-ctx.js'

const ROOT = 'r21-root'
const CHILD = 'r21-child'
const SECRET = 'R21_FORBIDDEN_SENTINEL'

function start(runId, local, at, sensitive = false) {
  return { v: 1, kind: 'start', at, runId, childId: CHILD, parentSessionId: ROOT,
    provider: local ? 'spawn' : 'codex', local,
    input: { toolName: local ? 'subagent' : 'subagent_codex', toolCallId: `call-${at}`,
      args: { prompt: sensitive ? `${SECRET}-prompt` : `allowed-prompt-${at}`, model: sensitive ? `${SECRET}-model` : 'model' } } }
}
function end(runId, local, at, sensitive = false) {
  return { v: 1, kind: 'end', at, runId, childId: CHILD, parentSessionId: ROOT,
    provider: local ? 'spawn' : 'codex', local, stopReason: 'completed',
    output: [{ type: 'text', text: sensitive ? `${SECRET}-output` : `allowed-output-${at}` }] }
}

async function runPublic(records, { childSession = false, expectChild = true } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'audit-r21-'))
  const workspace = path.join(dir, 'workspace')
  const dataDir = path.join(dir, 'data')
  await mkdir(workspace)
  const store = new JsonlStore(dataDir)
  for (const record of records) await store.append(record)
  const { ctx, tools, services, dispose } = createFakeCtx()
  services.workingDirectory = { get: () => workspace }
  services.sessionQuery = { async readSession(id) {
    if (id === ROOT) return { session: { id, cwd: workspace }, events: [] }
    if (id === CHILD && childSession) return {
      session: { id, cwd: workspace, parentSession: ROOT },
      events: [{ seq: 1, time: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'authorized-session-answer' }] } }, surfaceOp: 'append' }],
    }
    throw new Error('missing')
  } }
  apply(ctx, { dataDir, recordLive: false })
  const tool = tools.get('subagent_audit')
  const exec = { agent: { id: ROOT, session: { id: ROOT, header: { cwd: workspace } } } }
  try {
    const tree = await tool.execute({ action: 'tree' }, exec)
    const read = expectChild
      ? await tool.execute({ action: 'read', child_id: CHILD }, exec)
      : await tool.execute({ action: 'read', child_id: CHILD }, exec).then(
          value => value,
          error => String(error),
        )
    await tool.execute({ action: 'export', out_dir: 'out' }, exec)
    const out = path.join(workspace, 'out')
    const jsonl = await readFile(path.join(out, 'subagents.jsonl'), 'utf8')
    const chat = await readFile(path.join(out, 'parent.chat.md'), 'utf8')
    const files = await readdir(out, { recursive: true })
    const attached = []
    for (const file of files) {
      if (file.startsWith(`subagents${path.sep}`)) attached.push(await readFile(path.join(out, file), 'utf8'))
    }
    return { tree, read, jsonl, chat, attached, raw: await readFile(path.join(out, 'parent.raw.jsonl'), 'utf8') }
  } finally {
    dispose()
    await rm(dir, { recursive: true, force: true })
  }
}

for (const [label, records, options] of [
  ['local then external, no confirmed local session', [start('one', true, 1, true), end('one', true, 2, true), start('two', false, 3), end('two', false, 4)], {}],
  ['external then local, no confirmed local session', [start('one', false, 1), end('one', false, 2), start('two', true, 3, true), end('two', true, 4, true)], {}],
  ['conflicting external start and local end', [start('one', false, 1), end('one', true, 2, true)], {}],
  ['conflicting local start and external end', [start('one', true, 1, true), end('one', false, 2)], { childSession: true }],
  ['missing runId', [start(undefined, false, 1, true), end(undefined, false, 2, true)], { expectChild: false }],
  ['duplicate runId', [start('same', false, 1, true), start('same', false, 2, true), end('same', false, 3, true)], {}],
]) {
  test(`R21 public actions reject ${label}`, async () => {
    const result = await runPublic(records, options)
    if (options.expectChild === false) assert.doesNotMatch(result.tree, /r21-child/)
    for (const [name, content] of Object.entries(result)) {
      assert.ok(!JSON.stringify(content).includes(SECRET), `${name} leaked forbidden activation data`)
    }
  })
}

test('R21 public actions preserve an ordinary authorized local activation', async () => {
  const result = await runPublic([start('normal', true, 1), end('normal', true, 2)], { childSession: true })
  assert.match(result.tree, /r21-child/)
  assert.match(result.jsonl, /allowed-prompt-1/)
  assert.match(result.jsonl, /allowed-output-2/)
  assert.match(result.read, /allowed-output-2|authorized-session-answer/)
  assert.match(result.chat, /allowed-prompt-1/)
  assert.match(result.chat, /allowed-output-2/)
})

test('R21 public actions block catalog-free external activation content', async () => {
  const result = await runPublic([start('normal', false, 1), end('normal', false, 2)])
  assert.match(result.tree, /r21-child/)
  assert.match(result.tree, /unavailable/)
  assert.match(result.read, /unavailable/)
  for (const value of [result.tree, result.read, result.jsonl, result.chat, result.attached]) {
    assert.doesNotMatch(JSON.stringify(value), /allowed-(?:prompt|output)/)
  }
  const run = JSON.parse(result.jsonl.trim())
  assert.equal(run.provider, null)
  assert.equal(run.input.prompt, null)
  assert.equal(run.output.text, '')
  assert.deepEqual(run.runs, [])
})
