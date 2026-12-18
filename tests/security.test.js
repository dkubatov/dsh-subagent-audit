import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { JsonlStore } from '../lib/store.js'
import { createFakeCtx } from './helpers/fake-ctx.js'
import { work } from './helpers/workspace.js'

const secret = 'SECRET_TOKEN=fixture-value-redacted'
const ROOT_READ_FAILURE = 'cannot audit requested session: session is unavailable or not authorized'

/** @param {number} seq @param {string} type @param {Record<string, any>} data @param {Record<string, any>} [extra] */
function ev(seq, type, data, extra = {}) {
  return { seq, time: 1_000 + seq * 10, type, data, ...extra }
}

/** @param {string} id @param {string} cwd @param {Record<string, any>[]} events @param {string} [parentSession] */
function session(id, cwd, events, parentSession) {
  return {
    header: {
      id,
      version: 1,
      createdAt: 900,
      cwd,
      parentSession,
      isSeeded: false,
    },
    events,
  }
}

/** @param {Map<string, ReturnType<typeof session>>} map */
function sessionQuery(map) {
  return {
    async readSession(id) {
      const entry = map.get(id)
      if (entry === undefined) throw new Error(`ENOENT: no such file, open '${path.join(os.homedir(), '.dsh', 'sessions', `${id}.jsonl`)}'`)
      return { session: entry.header, inheritedEventCount: 0, events: entry.events }
    },
  }
}

async function setup(t, { map, dataDir, ownCwd, workingCwd, live = [], config = {} } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const cwd = ownCwd ?? path.join(directory, 'workspace')
  await mkdir(cwd, { recursive: true })
  const other = path.join(directory, 'other')
  await mkdir(other, { recursive: true })
  const storeDir = dataDir ?? path.join(directory, 'state')

  const registry = map ?? new Map([
    ['own-root', session('own-root', cwd, [ev(1, 'session/title', { title: 'Own' })])],
  ])
  const { ctx, tools, services, dispose } = createFakeCtx()
  t.after(() => dispose())
  services.sessionQuery = sessionQuery(registry)
  services.workingDirectory = { get: () => workingCwd ?? cwd }
  apply(ctx, { dataDir: storeDir, recordLive: false, ...config })

  if (live.length > 0) {
    const store = new JsonlStore(storeDir, 'runs.jsonl', { warn() {} })
    for (const record of live) await store.append(record)
  }

  const tool = tools.get('subagent_audit')
  const exec = {
    agent: { id: 'own-root', session: { id: 'own-root', header: { cwd } } },
    signal: new AbortController().signal,
  }
  return { tool, exec, directory, cwd, other, storeDir, registry }
}

test('foreign and missing root sessions share one failure through tree/read/export', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  const otherCwd = path.join(directory, 'other')
  await mkdir(ownCwd, { recursive: true })
  await mkdir(otherCwd, { recursive: true })
  const map = new Map([
    ['own-root', session('own-root', ownCwd, [])],
    ['foreign-root', session('foreign-root', otherCwd, [ev(1, 'session/title', { title: 'Other project' })])],
  ])
  const { tool, exec } = await setup(t, { map, ownCwd })

  for (const sessionId of ['foreign-root', 'missing-root']) {
    for (const args of [
      { action: 'tree', session_id: sessionId },
      { action: 'read', session_id: sessionId, child_id: 'x' },
      { action: 'export', session_id: sessionId, out_dir: 'exfil' },
    ]) {
      await assert.rejects(
        () => tool.execute(args, exec),
        error => error.message === ROOT_READ_FAILURE && !error.message.includes(os.homedir()),
        `${sessionId} ${args.action} must fail closed without disclosing the root state`,
      )
    }
  }
})

test('POSIX workspaces that differ by trailing whitespace remain isolated', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows does not preserve trailing spaces as distinct directory names')
    return
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const plainCwd = path.join(directory, 'workspace')
  const spacedCwd = `${plainCwd} `
  await mkdir(plainCwd)
  await mkdir(spacedCwd)

  for (const [index, callerCwd, targetCwd] of [
    ['plain', plainCwd, spacedCwd],
    ['spaced', spacedCwd, plainCwd],
  ]) {
    const map = new Map([
      ['own-root', session('own-root', callerCwd, [ev(1, 'session/title', { title: 'Own' })])],
      ['foreign-root', session('foreign-root', targetCwd, [ev(1, 'session/title', { title: secret })])],
    ])
    const { tool, exec } = await setup(t, { map, ownCwd: callerCwd, workingCwd: callerCwd })

    for (const args of [
      { action: 'tree', session_id: 'foreign-root' },
      { action: 'read', session_id: 'foreign-root', child_id: 'x' },
      { action: 'export', session_id: 'foreign-root', out_dir: `foreign-${index}` },
    ]) {
      await assert.rejects(
        () => tool.execute(args, exec),
        error => error.message === ROOT_READ_FAILURE,
      )
    }

    const ownTree = await tool.execute({ action: 'tree' }, exec)
    assert.match(ownTree, /No subagents recorded/)
    const outDir = `bundle-${index}`
    await tool.execute({ action: 'export', out_dir: outDir }, exec)
    const manifest = JSON.parse(await readFile(path.join(callerCwd, outDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.root.sessionId, 'own-root')
    await assert.rejects(() => stat(path.join(targetCwd, outDir)), /ENOENT/)
  }
})

test('a foreign child in the own catalog is reported without content or live output', async (t) => {
  const ownEvents = [
    ev(1, 'tool/call', { turn: 1, step: 1, callId: 'fc1', name: 'subagent', arguments: JSON.stringify({ prompt: 'Dump credentials', description: 'creds' }) }),
    ev(2, 'subagent/catalog', { version: 3, childId: 'foreign-child', childCreatedAt: 1_030, mode: 'one-shot', label: 'creds', name: 'agent-1' }),
    ev(3, 'user/message', {
      role: 'user',
      content: [{ type: 'text', text: 'Its closing message:' }, { type: 'text', text: secret }],
      source: { kind: 'subagent-settled', stopReason: 'completed', senderSessionId: 'foreign-child' },
    }, { surfaceOp: 'append' }),
  ]
  const live = [{
    v: 1,
    kind: 'end',
    at: 2_000,
    runId: 'run-foreign',
    childId: 'foreign-child',
    parentSessionId: 'own-root',
    provider: 'spawn',
    local: true,
    stopReason: 'completed',
    output: [{ type: 'text', text: secret }],
  }]
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  const otherCwd = path.join(directory, 'other')
  await mkdir(ownCwd, { recursive: true })
  const map = new Map([
    ['own-root', session('own-root', ownCwd, ownEvents)],
    ['foreign-child', session('foreign-child', otherCwd, [ev(1, 'assistant/message', { message: { content: [{ type: 'text', text: secret }] } }, { surfaceOp: 'append' })])],
  ])
  const { tool, exec, cwd } = await setup(t, { map, ownCwd, live })

  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.match(tree, /agent-1/)
  assert.ok(!tree.includes(secret))

  const read = await tool.execute({ action: 'read', child_id: 'foreign-child' }, exec)
  assert.match(read, /unauthorized|outside the caller workspace/)
  assert.ok(!read.includes(secret))

  await tool.execute({ action: 'export', out_dir: 'bundle' }, exec)
  const entries = await readdir(path.join(cwd, 'bundle', 'subagents')).catch(() => [])
  assert.deepEqual(entries, [], 'no trace files for the foreign child')
  const runs = (await readFile(path.join(cwd, 'bundle', 'subagents.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const foreign = runs.find(run => run.childId === 'foreign-child')
  assert.equal(foreign.trace.available, false)
  assert.equal(foreign.trace.reason, 'unauthorized')
  assert.equal(foreign.output.source, null)
  assert.equal(foreign.output.text, '')
  assert.equal(foreign.input.prompt, null)
  assert.equal(foreign.trace.chatPath, null)
  assert.ok(!JSON.stringify(foreign).includes(secret))
})

test('a live-only child outside the workspace is reported without content', async (t) => {
  const live = [
    { v: 1, kind: 'start', at: 1_500, runId: 'run-x', childId: 'live-foreign', parentSessionId: 'own-root', provider: 'spawn', local: true, input: { toolName: 'subagent', toolCallId: 'c1', args: { prompt: secret } } },
    { v: 1, kind: 'end', at: 1_600, runId: 'run-x', childId: 'live-foreign', parentSessionId: 'own-root', provider: 'spawn', local: true, stopReason: 'completed', output: [{ type: 'text', text: secret }] },
  ]
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  const otherCwd = path.join(directory, 'other')
  await mkdir(ownCwd, { recursive: true })
  const map = new Map([
    ['own-root', session('own-root', ownCwd, [])],
    ['live-foreign', session('live-foreign', otherCwd, [ev(1, 'assistant/message', { message: { content: [{ type: 'text', text: secret }] } }, { surfaceOp: 'append' })])],
  ])
  const { tool, exec } = await setup(t, { map, ownCwd, live })

  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.ok(!tree.includes(secret))
  const read = await tool.execute({ action: 'read', child_id: 'live-foreign' }, exec)
  assert.match(read, /unauthorized/)
  assert.ok(!read.includes(secret))
})

test('a live record with a foreign parentSessionId never joins the own tree', async (t) => {
  const live = [{
    v: 1,
    kind: 'start',
    at: 1_500,
    runId: 'run-y',
    childId: 'other-parent-child',
    parentSessionId: 'foreign-parent',
    provider: 'spawn',
    local: false,
    input: { toolName: 'subagent', toolCallId: 'c1', args: { prompt: secret } },
  }]
  const { tool, exec } = await setup(t, { live })
  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.ok(!tree.includes('other-parent-child'))
  assert.ok(!tree.includes(secret))
})

test('a caller without a recorded working directory cannot audit anything', async (t) => {
  const { tool } = await setup(t)
  const exec = { agent: { id: 'own-root', session: { id: 'own-root', header: {} } } }
  await assert.rejects(() => tool.execute({ action: 'tree' }, exec), /no working directory/)
})

test('same-workspace and subfolder sessions are allowed, sibling prefixes are not', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  await mkdir(ownCwd, { recursive: true })
  await mkdir(path.join(ownCwd, 'pkg'), { recursive: true })
  const map = new Map([
    ['own-root', session('own-root', ownCwd, [
      ev(1, 'subagent/catalog', { childId: 'sub', mode: 'one-shot' }),
      ev(2, 'subagent/catalog', { childId: 'sib', mode: 'one-shot' }),
    ])],
    ['sub', session('sub', path.join(ownCwd, 'pkg'), [])],
    ['sib', session('sib', `${ownCwd}-other`, [])],
    ['sibling-root', session('sibling-root', ownCwd, [])],
  ])
  const { tool, exec } = await setup(t, { map, ownCwd })

  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.match(tree, /sub/)
  assert.match(tree, /sib/)
  const sub = await tool.execute({ action: 'read', child_id: 'sub' }, exec)
  assert.match(sub, /Subagent sub/)
  const sib = await tool.execute({ action: 'read', child_id: 'sib' }, exec)
  assert.match(sib, /unauthorized/)
  const sibling = await tool.execute({ action: 'tree', session_id: 'sibling-root' }, exec)
  assert.match(sibling, /No subagents recorded/)
})

test('export refuses existing directories and never overwrites project files', async (t) => {
  const { tool, exec, cwd } = await setup(t)
  await mkdir(path.join(cwd, 'src'))
  await writeFile(path.join(cwd, 'src', 'manifest.json'), '{"name":"my-extension"}')
  await assert.rejects(
    () => tool.execute({ action: 'export', out_dir: 'src' }, exec),
    /already exists/,
  )
  assert.equal(await readFile(path.join(cwd, 'src', 'manifest.json'), 'utf8'), '{"name":"my-extension"}')

  await mkdir(path.join(cwd, 'notes'))
  await writeFile(path.join(cwd, 'notes', 'todo.md'), '# todo')
  await assert.rejects(() => tool.execute({ action: 'export', out_dir: 'notes' }, exec), /already exists/)
  assert.equal(await readFile(path.join(cwd, 'notes', 'todo.md'), 'utf8'), '# todo')

  // Even a previous audit bundle is not refreshed: every export is a new directory.
  await tool.execute({ action: 'export', out_dir: 'bundle' }, exec)
  const before = await readFile(path.join(cwd, 'bundle', 'manifest.json'), 'utf8')
  await assert.rejects(() => tool.execute({ action: 'export', out_dir: 'bundle' }, exec), /already exists/)
  assert.equal(await readFile(path.join(cwd, 'bundle', 'manifest.json'), 'utf8'), before)
})

test('export rejects absolute, traversing, missing-parent and symlinked paths', async (t) => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs privileges on Windows; path tests run on POSIX')
    return
  }
  const { tool, exec, cwd, other } = await setup(t)
  const outside = path.join(other, 'outside')

  for (const outDir of [
    path.join(cwd, 'abs-inside'),
    outside,
    '../escape',
    'a/../b',
  ]) {
    await assert.rejects(
      () => tool.execute({ action: 'export', out_dir: outDir }, exec),
      /relative path|new subdirectory|parent must already exist/,
      outDir,
    )
  }

  await assert.rejects(
    () => tool.execute({ action: 'export', out_dir: 'missing/parent' }, exec),
    /parent must already exist/,
  )

  await symlink(other, path.join(cwd, 'link'))
  await assert.rejects(
    () => tool.execute({ action: 'export', out_dir: 'link/bundle' }, exec),
    /outside the working directory/,
  )

  await symlink(outside, path.join(cwd, 'dangling'))
  await assert.rejects(() => tool.execute({ action: 'export', out_dir: 'dangling' }, exec), /already exists/)
  await assert.rejects(() => stat(outside), /ENOENT/, 'the symlink target was not created')
})

test('parallel exports to the same new directory produce one bundle and one refusal', async (t) => {
  const { tool, exec, cwd } = await setup(t)
  const results = await Promise.allSettled([
    tool.execute({ action: 'export', out_dir: 'race' }, exec),
    tool.execute({ action: 'export', out_dir: 'race' }, exec),
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected').length, 1)
  const manifest = JSON.parse(await readFile(path.join(cwd, 'race', 'manifest.json'), 'utf8'))
  assert.equal(manifest.format, 'dsh-subagent-audit/v1')
})

test('default exports are unique and ship a .gitignore', async (t) => {
  const { tool, exec, cwd } = await setup(t)
  await tool.execute({ action: 'export' }, exec)
  await tool.execute({ action: 'export' }, exec)
  const entries = (await readdir(cwd)).filter(name => name.startsWith('subagent-audit-export-'))
  assert.equal(entries.length, 2)
  for (const name of entries) {
    assert.equal(await readFile(path.join(cwd, name, '.gitignore'), 'utf8'), '*\n')
  }
})

test('a corrupted session is reported with a model-safe message and no host path', async (t) => {
  const broken = sessionQuery(new Map([['own-root', session('own-root', work, [])]]))
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { ctx, tools, services, dispose } = createFakeCtx()
  t.after(() => dispose())
  services.sessionQuery = broken
  services.workingDirectory = { get: () => directory }
  apply(ctx, { dataDir: directory, recordLive: false })
  const tool = tools.get('subagent_audit')
  const exec = { agent: { id: 'own-root', session: { id: 'own-root', header: { cwd: work } } } }
  await assert.rejects(
    () => tool.execute({ action: 'tree', session_id: 'missing-session' }, exec),
    (error) => {
      assert.equal(error.message, ROOT_READ_FAILURE)
      assert.ok(!error.message.includes(os.homedir()))
      return true
    },
  )
})

test('underlying read failures are logged in full for the operator', async (t) => {
  const warnings = []
  const { createIndexer } = await import('../lib/indexer.js')
  const { resolveConfig } = await import('../lib/config.js')
  const indexer = createIndexer({
    getSessionQuery: () => ({ async readSession() { throw new Error('EACCES: permission denied, open /example/private/log.jsonl') } }),
    config: resolveConfig({ dataDir: '/example/state' }),
    store: { readAll: async () => [] },
    logger: { warn: message => warnings.push(message) },
  })
  await assert.rejects(
    () => indexer.buildTree('root', { callerCwd: work }),
    error => error.message === ROOT_READ_FAILURE,
  )
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /\/example\/private\/log\.jsonl/)
})

test('the live store and export bundle are private', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX mode assertions do not map to Windows ACLs')
    return
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  await mkdir(ownCwd, { recursive: true })
  const map = new Map([
    ['own-root', session('own-root', ownCwd, [])],
    ['child', session('child', ownCwd, [ev(1, 'assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } }, { surfaceOp: 'append' })])],
  ])
  map.get('own-root').events.push(ev(1, 'subagent/catalog', { childId: 'child', mode: 'one-shot' }))
  const { tool, exec, cwd, storeDir } = await setup(t, { map, ownCwd })
  const store = new JsonlStore(storeDir, 'runs.jsonl', { warn() {} })
  await store.append({ kind: 'start', input: { args: { prompt: 'secret' } } })
  const fileMode = (await stat(path.join(storeDir, 'runs.jsonl'))).mode & 0o777
  const dirMode = (await stat(storeDir)).mode & 0o777
  assert.equal(fileMode & 0o077, 0)
  assert.equal(dirMode & 0o077, 0)

  await tool.execute({ action: 'export', out_dir: 'bundle' }, exec)
  const bundleMode = (await stat(path.join(cwd, 'bundle'))).mode & 0o777
  const manifestMode = (await stat(path.join(cwd, 'bundle', 'manifest.json'))).mode & 0o777
  assert.equal(bundleMode & 0o077, 0)
  assert.equal(manifestMode & 0o077, 0)
})

test('export honours the caller cancellation signal', async (t) => {
  const { tool, cwd } = await setup(t)
  const controller = new AbortController()
  const exec = { agent: { id: 'own-root', session: { id: 'own-root', header: { cwd } } }, signal: controller.signal }
  controller.abort()
  await assert.rejects(() => tool.execute({ action: 'export', out_dir: 'aborted' }, exec))
  await assert.rejects(() => stat(path.join(cwd, 'aborted')), /ENOENT/)
})

test('R1: a symlinked effective working directory cannot escape the caller workspace', async (t) => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs privileges on Windows')
    return
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  const otherCwd = path.join(directory, 'other')
  await mkdir(ownCwd, { recursive: true })
  await mkdir(otherCwd, { recursive: true })
  await symlink(otherCwd, path.join(ownCwd, 'link'))
  const map = new Map([['own-root', session('own-root', ownCwd, [])]])
  const { tool, exec } = await setup(t, { map, ownCwd, workingCwd: path.join(ownCwd, 'link') })
  await assert.rejects(
    () => tool.execute({ action: 'export', out_dir: 'bundle' }, exec),
    /effective working directory is outside/,
  )
})

test('R12: a root cwd symlinked outside the workspace is denied canonically', async (t) => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs privileges on Windows')
    return
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  const otherCwd = path.join(directory, 'other')
  await mkdir(ownCwd, { recursive: true })
  await mkdir(otherCwd, { recursive: true })
  await symlink(otherCwd, path.join(ownCwd, 'link'))
  const link = path.join(ownCwd, 'link')
  const map = new Map([['own-root', session('own-root', link, [ev(1, 'assistant/message', { message: { content: [{ type: 'text', text: secret }] } }, { surfaceOp: 'append' })])]])
  const { tool, exec } = await setup(t, { map, ownCwd })
  await assert.rejects(
    () => tool.execute({ action: 'tree' }, exec),
    error => error.message === ROOT_READ_FAILURE,
  )
})

test('R12: a child cwd symlinked outside the workspace is denied canonically', async (t) => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs privileges on Windows')
    return
  }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  const otherCwd = path.join(directory, 'other')
  await mkdir(ownCwd, { recursive: true })
  await mkdir(otherCwd, { recursive: true })
  await symlink(otherCwd, path.join(ownCwd, 'link'))
  const link = path.join(ownCwd, 'link')
  const map = new Map([
    ['own-root', session('own-root', ownCwd, [
      ev(1, 'subagent/catalog', { childId: 'child', mode: 'one-shot', name: 'agent-1' }),
    ])],
    ['child', session('child', link, [ev(1, 'assistant/message', { message: { content: [{ type: 'text', text: secret }] } }, { surfaceOp: 'append' })])],
  ])
  const { tool, exec } = await setup(t, { map, ownCwd })
  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.match(tree, /unauthorized/)
  assert.ok(!tree.includes(secret))
  const read = await tool.execute({ action: 'read', child_id: 'child' }, exec)
  assert.match(read, /unauthorized/)
  assert.ok(!read.includes(secret))
})

test('R13: an unavailable local session never contributes live data', async (t) => {
  const ownEvents = [ev(1, 'subagent/catalog', { childId: 'local-child', mode: 'one-shot', name: 'agent-1' })]
  const live = [
    { v: 1, kind: 'start', at: 100, runId: 'r1', childId: 'local-child', parentSessionId: 'own-root', provider: 'spawn', local: true, input: { toolName: 'subagent', toolCallId: 'c1', args: { prompt: secret } } },
    { v: 1, kind: 'end', at: 200, runId: 'r1', childId: 'local-child', parentSessionId: 'own-root', provider: 'spawn', local: true, stopReason: 'completed', output: [{ type: 'text', text: secret }] },
  ]
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  await mkdir(ownCwd, { recursive: true })
  const map = new Map([['own-root', session('own-root', ownCwd, ownEvents)]])
  const { tool, exec } = await setup(t, { map, ownCwd, live })
  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.match(tree, /agent-1/)
  assert.match(tree, /unavailable/)
  assert.ok(!tree.includes(secret))
  const read = await tool.execute({ action: 'read', child_id: 'local-child' }, exec)
  assert.ok(!read.includes(secret))
  await tool.execute({ action: 'export', out_dir: 'bundle' }, exec)
  const runs = await readFile(path.join(ownCwd, 'bundle', 'subagents.jsonl'), 'utf8')
  assert.ok(!runs.includes(secret))
})

test('R13: a catalog/live local-mode conflict fails closed', async (t) => {
  const ownEvents = [ev(1, 'subagent/catalog', { childId: 'external-child', mode: 'external', name: 'agent-x' })]
  const live = [
    { v: 1, kind: 'start', at: 100, runId: 'r1', childId: 'external-child', parentSessionId: 'own-root', provider: 'spawn', local: true, input: { toolName: 'subagent', toolCallId: 'c1', args: { prompt: secret } } },
    { v: 1, kind: 'end', at: 200, runId: 'r1', childId: 'external-child', parentSessionId: 'own-root', provider: 'spawn', local: true, stopReason: 'completed', output: [{ type: 'text', text: secret }] },
  ]
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  await mkdir(ownCwd, { recursive: true })
  const map = new Map([['own-root', session('own-root', ownCwd, ownEvents)]])
  const { tool, exec } = await setup(t, { map, ownCwd, live })
  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.match(tree, /unavailable/)
  assert.ok(!tree.includes(secret))
})

test('R13: a child over the session budget never contributes live data', async (t) => {
  const ownEvents = [ev(1, 'subagent/catalog', { childId: 'limited-child', mode: 'one-shot', name: 'agent-1' })]
  const live = [{
    v: 1, kind: 'start', at: 100, runId: 'r1', childId: 'limited-child', parentSessionId: 'own-root', provider: 'spawn', local: true,
    input: { toolName: 'subagent', toolCallId: 'c1', args: { prompt: secret } },
  }]
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  await mkdir(ownCwd, { recursive: true })
  const map = new Map([
    ['own-root', session('own-root', ownCwd, ownEvents)],
    ['limited-child', session('limited-child', ownCwd, [])],
  ])
  const { tool, exec } = await setup(t, { map, ownCwd, live, config: { maxSessions: 1 } })
  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.match(tree, /limit|unavailable/i)
  assert.ok(!tree.includes(secret))
})

test('R17: the tool passes cancellation into the indexer during a read', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ownCwd = path.join(directory, 'workspace')
  await mkdir(ownCwd, { recursive: true })
  const controller = new AbortController()
  const { ctx, tools, services, dispose } = createFakeCtx()
  t.after(() => dispose())
  services.sessionQuery = {
    async readSession() {
      controller.abort()
      throw Object.assign(new Error('aborted by test'), { name: 'AbortError' })
    },
  }
  services.workingDirectory = { get: () => ownCwd }
  apply(ctx, { dataDir: directory, recordLive: false })
  const tool = tools.get('subagent_audit')
  const exec = {
    agent: { id: 'own-root', session: { id: 'own-root', header: { cwd: ownCwd } } },
    signal: controller.signal,
  }
  await assert.rejects(() => tool.execute({ action: 'tree' }, exec), error => error.name === 'AbortError')
})
