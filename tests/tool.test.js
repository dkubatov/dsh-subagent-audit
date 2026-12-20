import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import {
  externalChildId,
  nativeChildId,
  rootId,
  sessions,
} from './helpers/fixtures.js'
import { createFakeCtx } from './helpers/fake-ctx.js'

async function setup(directory) {
  const workspace = path.join(directory, 'workspace')
  await mkdir(workspace, { recursive: true })
  const map = new Map()
  for (const [id, entry] of sessions()) {
    map.set(id, { ...entry, header: { ...entry.header, cwd: workspace } })
  }
  const query = {
    async readSession(id) {
      const entry = map.get(id)
      if (entry === undefined) throw new Error('missing')
      return { session: entry.header, events: entry.events }
    },
  }
  const { ctx, tools, services, dispose } = createFakeCtx()
  services.sessionQuery = query
  services.workingDirectory = { get: () => workspace }
  apply(ctx, { dataDir: directory, recordLive: false })
  const tool = tools.get('subagent_audit')
  assert.ok(tool, 'subagent_audit tool is registered')
  const exec = {
    agent: { id: rootId, session: { id: rootId, header: { cwd: workspace } } },
    signal: new AbortController().signal,
  }
  return { tool, exec, workspace, dispose }
}

test('registers the tool and serves tree/read/export actions', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-tool-'))
  try {
    const { tool, exec, workspace, dispose } = await setup(directory)

    const tree = await tool.execute({ action: 'tree' }, exec)
    assert.match(tree, /agent-1/)
    assert.match(tree, /agent-2/)
    assert.match(tree, /native 1, external 1/)

    const native = await tool.execute({ action: 'read', name: 'agent-1' }, exec)
    assert.match(native, /Final child answer/)
    assert.match(native, /Plan the research/)

    const external = await tool.execute({ action: 'read', child_id: externalChildId }, exec)
    assert.match(external, /External subagent/)
    assert.match(external, /Internal reasoning and tool calls are unavailable/)

    const summary = await tool.execute({ action: 'export', out_dir: 'bundle' }, exec)
    assert.match(summary, /Exported subagent audit/)
    const manifest = JSON.parse(await readFile(path.join(workspace, 'bundle', 'manifest.json'), 'utf8'))
    assert.equal(manifest.counts.runs, 2)
    assert.equal(manifest.counts.native, 1)
    assert.equal(manifest.counts.external, 1)

    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('tool output renderer converts strings and non-strings safely', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-tool-'))
  try {
    const { tool, dispose } = await setup(directory)
    assert.deepEqual(tool.output.render({}, 'text'), [{ type: 'text', text: 'text' }])
    assert.deepEqual(tool.output.render({}, 42), [{ type: 'text', text: '42' }])
    assert.deepEqual(tool.output.render({}, undefined), [{ type: 'text', text: '' }])
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects an unknown action and a missing child', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-tool-'))
  try {
    const { tool, exec, dispose } = await setup(directory)
    await assert.rejects(() => tool.execute({ action: 'nope' }, exec), /action must be one of/)
    await assert.rejects(() => tool.execute({ action: 'read', name: 'missing' }, exec), /child not found/)
    await assert.rejects(() => tool.execute({ action: 'read' }, exec), /child not found/)
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('requires a session for a caller without one', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-tool-'))
  try {
    const { tool, dispose } = await setup(directory)
    await assert.rejects(() => tool.execute({ action: 'tree' }, {}), /session_id is required/)
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('read resolves a child by id, name or label and clamps max_chars', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-tool-'))
  try {
    const { tool, exec, dispose } = await setup(directory)
    const expected = await tool.execute({ action: 'read', name: 'agent-1' }, exec)
    for (const selector of [{ child_id: nativeChildId }, { child_id: 'agent-1' }, { name: 'agent-1' }, { name: 'Research task' }]) {
      assert.equal(await tool.execute({ action: 'read', ...selector, max_chars: 1 }, exec), expected, 'the lower clamp still holds the whole fixture transcript')
    }
    assert.equal(await tool.execute({ action: 'read', name: 'agent-1', max_chars: 10_000_000 }, exec), expected)
    assert.equal(await tool.execute({ action: 'read', name: 'agent-1', max_chars: 'x' }, exec), expected)
    assert.equal(await tool.execute({ action: 'tree', session_id: '' }, exec), await tool.execute({ action: 'tree' }, exec), 'an empty session_id falls back to the caller')
    await assert.rejects(() => tool.execute('tree', exec), /action must be one of/)
    const treeText = await tool.execute({ action: 'tree' }, exec)
    assert.equal(await tool.execute({ action: 'tree', session_id: 5 }, exec), treeText, 'a non-string session_id falls back to the caller')
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the export location falls back from a failing service to the session header', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-tool-'))
  try {
    const workspace = path.join(directory, 'workspace')
    await mkdir(workspace)
    const map = new Map()
    for (const [id, entry] of sessions()) map.set(id, { ...entry, header: { ...entry.header, cwd: workspace } })
    const query = {
      async readSession(id) {
        const entry = map.get(id)
        if (entry === undefined) throw new Error('missing')
        return { session: entry.header, events: entry.events }
      },
    }
    const headerExec = { agent: { id: rootId, session: { id: rootId, header: { cwd: workspace } } } }

    const throwing = createFakeCtx()
    throwing.services.sessionQuery = query
    throwing.services.workingDirectory = { get() { throw new Error('no projection') } }
    apply(throwing.ctx, { dataDir: directory, recordLive: false })
    const summary = await throwing.tools.get('subagent_audit').execute({ action: 'export', out_dir: 'header-out-1' }, headerExec)
    assert.match(summary, /Directory: header-out-1$/m)
    assert.match(summary, /Native child traces are under subagents\//)
    throwing.dispose()

    const bare = createFakeCtx()
    bare.services.sessionQuery = query
    apply(bare.ctx, { dataDir: directory, recordLive: false })
    const bareSummary = await bare.tools.get('subagent_audit').execute({ action: 'export', out_dir: 'header-out-2' }, headerExec)
    assert.match(bareSummary, /Manifest: header-out-2\/manifest.json/)
    assert.match(bareSummary, /External children have no internal trace/)
    bare.dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('resolveWorkingDirectory prefers the service, then the header, then the process directory', async () => {
  const { resolveWorkingDirectory } = await import('../lib/tool.js')
  const session = { header: { cwd: '/header/dir' } }
  assert.equal(resolveWorkingDirectory({ get: () => ({ get: () => '/svc/dir' }) }, { agent: { session } }), '/svc/dir')
  assert.equal(resolveWorkingDirectory({ get: () => ({ get: () => '' }) }, { agent: { session } }), '/header/dir')
  assert.equal(resolveWorkingDirectory({ get: () => ({ get() { throw new Error('x') } }) }, { agent: { session } }), '/header/dir')
  assert.equal(resolveWorkingDirectory({ get: () => undefined }, { agent: { session } }), '/header/dir')
  assert.equal(resolveWorkingDirectory({ get: () => ({ get: () => '/svc/dir' }) }, { agent: { session: undefined } }), process.cwd())
  assert.equal(resolveWorkingDirectory({ get: () => undefined }, {}), process.cwd())
})
