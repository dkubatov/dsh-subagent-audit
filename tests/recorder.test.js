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

test('recording can be disabled and then installs no listeners', () => {
  const config = resolveConfig({ dataDir: '/tmp/subagent-audit-test', recordLive: false })
  const { ctx, handlers } = createFakeCtx()
  const stop = installRecorder(ctx, config, { append() { throw new Error('must not write') } }, { warn() {} })
  assert.equal(handlers.size, 0)
  assert.doesNotThrow(() => stop())
})

test('a frame is released when the delegated call throws and is not reused', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx } = createFakeCtx()
    installRecorder(ctx, resolveConfig({ dataDir: directory }), store, { warn() {} })

    await assert.rejects(
      () => ctx.waterfall('tools/execute', { callId: 'call-x', name: 'subagent', arguments: { prompt: 'X' }, agent: { id: 'parent-1' } }, () => { throw new Error('tool failed') }),
      /tool failed/,
    )
    ctx.emit('subagent/start', { runId: 'run-x', provider: 'subagent', parentSessionId: 'parent-1', id: 'child-x', local: true })
    const records = await store.readAll()
    assert.equal(records.length, 1)
    assert.equal(records[0].input, null, 'the failed call left no frame behind')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('frames bind innermost-first, ignore callers without an id, and disposal is best-effort', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx, handlers } = createFakeCtx()
    // The first registered disposer throws; teardown must still unwind the rest.
    const realOn = ctx.on.bind(ctx)
    let registrations = 0
    ctx.on = (name, callback) => {
      const dispose = realOn(name, callback)
      const index = registrations++
      return () => {
        if (index === 0) throw new Error('bad disposer')
        dispose()
      }
    }
    const stop = installRecorder(ctx, resolveConfig({ dataDir: directory }), store, { warn() {} })

    await ctx.waterfall('tools/execute', { callId: 'c-outer', name: 'subagent', arguments: { prompt: 'outer' }, agent: { id: 'parent-1' } }, () =>
      ctx.waterfall('tools/execute', { callId: 'c-inner', name: 'subagent', arguments: { prompt: 'inner' }, agent: { id: 'parent-1' } }, () => {
        ctx.emit('subagent/start', { runId: 'r-inner', provider: 'subagent', parentSessionId: 'parent-1', id: 'child-inner', local: true })
        return 'ok'
      }),
    )
    await ctx.waterfall('tools/execute', { callId: 'c-noparent', name: 'subagent', arguments: { prompt: 'orphan' } }, () => {
      ctx.emit('subagent/start', { runId: 'r-orphan', provider: 'subagent', parentSessionId: 'parent-1', id: 'child-orphan', local: true })
      return 'ok'
    })
    ctx.emit('subagent/end', { runId: 'r-orphan', parentSessionId: 'parent-1', id: 'child-orphan', local: true, stopReason: 'completed', lastAssistantMessage: 'not an array' })
    const records = await store.readAll()
    assert.equal(records.length, 3)
    assert.equal(records[0].input.toolCallId, 'c-inner', 'the innermost unbound frame is taken first')
    assert.equal(records[1].input, null, 'a call without an agent id leaves no frame')
    assert.deepEqual(records[2].output, [])

    assert.doesNotThrow(() => stop())
    assert.equal(handlers.get('subagent/start').length, 0)
    assert.equal(handlers.get('subagent/end').length, 0)
    assert.doesNotThrow(() => stop())
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('handler failures are contained and reported', async () => {
  const warnings = []
  const store = new JsonlStore('/tmp/subagent-audit-test', 'runs.jsonl', { warn() {} })
  const { ctx } = createFakeCtx()
  // Make the store throw synchronously inside the handler.
  store.append = () => { throw new Error('disk full') }
  installRecorder(ctx, resolveConfig({ dataDir: '/tmp/x' }), store, { warn: message => warnings.push(message) })
  ctx.emit('subagent/start', { parentSessionId: 'p', id: 'c' })
  ctx.emit('subagent/end', { parentSessionId: 'p', id: 'c', lastAssistantMessage: null })
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /failed to record subagent start: disk full/)
  assert.match(warnings[1], /failed to record subagent end: disk full/)
})

test('a start that finds only already-bound frames is recorded without input', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx } = createFakeCtx()
    installRecorder(ctx, resolveConfig({ dataDir: directory }), store, { warn() {} })
    const start = id => ({ runId: `run-${id}`, provider: 'subagent', parentSessionId: 'parent-1', id, local: true })
    await ctx.waterfall('tools/execute', { callId: 'c1', name: 'subagent', arguments: { prompt: 'first' }, agent: { id: 'parent-1' } }, () => {
      ctx.emit('subagent/start', start('child-a'))
      ctx.emit('subagent/start', start('child-b'))
      return 'ok'
    })
    const records = await store.readAll()
    assert.equal(records[0].input.toolCallId, 'c1')
    assert.equal(records[1].input, null, 'the only frame was already bound to child-a')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R4: overlapping async delegations keep their own input via ALS', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const config = resolveConfig({ dataDir: directory })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx, dispose } = createFakeCtx()
    installRecorder(ctx, config, store, { warn() {} })

    ctx.on('tools/execute', async (exec, next) => {
      await new Promise(resolve => setTimeout(resolve, exec.delay))
      ctx.emit('subagent/start', {
        runId: exec.runId,
        provider: 'subagent',
        parentSessionId: 'parent-1',
        id: exec.childId,
        local: true,
      })
      return next()
    })

    await Promise.all([
      ctx.waterfall('tools/execute', {
        callId: 'call-A', name: 'subagent', arguments: { prompt: 'A' }, agent: { id: 'parent-1' },
        delay: 20, runId: 'run-A', childId: 'child-A',
      }),
      ctx.waterfall('tools/execute', {
        callId: 'call-B', name: 'subagent', arguments: { prompt: 'B' }, agent: { id: 'parent-1' },
        delay: 5, runId: 'run-B', childId: 'child-B',
      }),
    ])

    const records = await store.readAll()
    const byChild = new Map(records.filter(record => record.kind === 'start').map(record => [record.childId, record]))
    assert.equal(byChild.get('child-A').input.toolCallId, 'call-A')
    assert.deepEqual(byChild.get('child-A').input.args, { prompt: 'A' })
    assert.equal(byChild.get('child-B').input.toolCallId, 'call-B')
    assert.deepEqual(byChild.get('child-B').input.args, { prompt: 'B' })
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R4: the audit tool itself and configured exclusions never become delegations', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const config = resolveConfig({ dataDir: directory, excludedToolNames: ['subagent_custom'] })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx, dispose } = createFakeCtx()
    installRecorder(ctx, config, store, { warn() {} })

    for (const name of ['subagent_audit', 'subagent_custom']) {
      await ctx.waterfall('tools/execute', { callId: `call-${name}`, name, arguments: { prompt: 'x' }, agent: { id: 'parent-1' } })
      ctx.emit('subagent/start', {
        runId: `run-${name}`, provider: 'subagent', parentSessionId: 'parent-1', id: `child-${name}`, local: true,
      })
    }

    const records = await store.readAll()
    assert.equal(records.length, 2)
    assert.equal(records[0].input, null)
    assert.equal(records[1].input, null)
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('R4: nested delegation dispatch uses the inner frame, not the outer one', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-recorder-'))
  try {
    const config = resolveConfig({ dataDir: directory })
    const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
    const { ctx, dispose } = createFakeCtx()
    installRecorder(ctx, config, store, { warn() {} })

    ctx.on('tools/execute', async (exec, next) => {
      if (exec.callId === 'inner') {
        ctx.emit('subagent/start', {
          runId: 'run-inner', provider: 'subagent', parentSessionId: 'parent-1', id: 'child-inner', local: true,
        })
        return next()
      }
      if (exec.callId === 'outer') {
        await ctx.waterfall('tools/execute', {
          callId: 'inner', name: 'subagent', arguments: { prompt: 'inner' }, agent: { id: 'parent-1' },
        })
        ctx.emit('subagent/start', {
          runId: 'run-outer', provider: 'subagent', parentSessionId: 'parent-1', id: 'child-outer', local: true,
        })
        return next()
      }
      return next()
    })

    await ctx.waterfall('tools/execute', {
      callId: 'outer', name: 'subagent', arguments: { prompt: 'outer' }, agent: { id: 'parent-1' },
    })

    const records = await store.readAll()
    const byChild = new Map(records.filter(record => record.kind === 'start').map(record => [record.childId, record]))
    assert.deepEqual(byChild.get('child-inner').input.args, { prompt: 'inner' })
    assert.deepEqual(byChild.get('child-outer').input.args, { prompt: 'outer' })
    dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
