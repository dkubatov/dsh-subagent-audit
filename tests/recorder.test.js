import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { installRecorder } from '../lib/recorder.js'
import { JsonlStore } from '../lib/store.js'
import { createFakeCtx } from './helpers/fake-ctx.js'

test('correlates a subagent start with the enclosing delegation call', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const config = resolveConfig({ dataDir: directory })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx, dispose } = createFakeCtx()
    const stop = installRecorder(ctx, config, store, { warn() {} })

    ctx.on('tools/execute', (exec, next) => {
      ctx.emit('subagent/start', {
        runId: 'run-1',
        provider: 'subagent',
        parentSessionId: 'parent-1',
        id: 'child-1',
        local: true,
      })
      return next()
    })

    await ctx.waterfall('tools/execute', {
      callId: 'call-1',
      name: 'subagent',
      arguments: { prompt: 'Do work', description: 'Work' },
      agent: { id: 'parent-1' },
    })

    ctx.emit('subagent/end', {
      runId: 'run-1',
      provider: 'subagent',
      parentSessionId: 'parent-1',
      id: 'child-1',
      local: true,
      stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'Finished' }],
    })

    const records = await store.readAll()
    assert.equal(records.length, 2)

    const start = records[0]
    assert.equal(start.kind, 'start')
    assert.equal(start.childId, 'child-1')
    assert.equal(start.input.toolName, 'subagent')
    assert.equal(start.input.toolCallId, 'call-1')
    assert.deepEqual(start.input.args, { prompt: 'Do work', description: 'Work' })

    const end = records[1]
    assert.equal(end.kind, 'end')
    assert.equal(end.stopReason, 'completed')
    assert.deepEqual(end.output, [{ type: 'text', text: 'Finished' }])

    stop()
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('records a start even without a matching tool frame', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const config = resolveConfig({ dataDir: directory })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx, dispose } = createFakeCtx()
    installRecorder(ctx, config, store, { warn() {} })

    ctx.emit('subagent/start', {
      runId: 'run-2',
      provider: 'codex',
      parentSessionId: 'parent-1',
      id: 'child-2',
      local: false,
    })

    const records = await store.readAll()
    assert.equal(records.length, 1)
    assert.equal(records[0].input, null)
    assert.equal(records[0].local, false)
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ignores non-subagent tools', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const config = resolveConfig({ dataDir: directory })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx, dispose } = createFakeCtx()
    installRecorder(ctx, config, store, { warn() {} })

    await ctx.waterfall('tools/execute', {
      callId: 'call-2',
      name: 'bash',
      arguments: { cmd: 'ls' },
      agent: { id: 'parent-1' },
    })

    ctx.emit('subagent/start', {
      runId: 'run-3',
      provider: 'subagent',
      parentSessionId: 'parent-1',
      id: 'child-3',
      local: true,
    })

    const records = await store.readAll()
    assert.equal(records.length, 1)
    assert.equal(records[0].input, null)
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
