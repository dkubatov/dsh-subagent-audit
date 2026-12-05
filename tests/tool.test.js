import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import {
  externalChildId,
  rootId,
  sessionQuery,
} from './helpers/fixtures.js'
import { createFakeCtx } from './helpers/fake-ctx.js'

async function setup(directory) {
  const { ctx, tools, services, dispose } = createFakeCtx()
  services.sessionQuery = sessionQuery()
  services.workingDirectory = { get: () => directory }
  apply(ctx, { dataDir: directory })
  const tool = tools.get('subagent_audit')
  assert.ok(tool, 'subagent_audit tool is registered')
  const exec = {
    agent: {
      id: rootId,
      session: { id: rootId, header: { cwd: directory } },
    },
  }
  return { tool, exec, dispose }
}

test('registers the tool and serves tree/read/export actions', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-tool-'))
  try {
    const { tool, exec, dispose } = await setup(directory)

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
    const manifest = JSON.parse(await readFile(path.join(directory, 'bundle', 'manifest.json'), 'utf8'))
    assert.equal(manifest.counts.runs, 2)
    assert.equal(manifest.counts.native, 1)
    assert.equal(manifest.counts.external, 1)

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
