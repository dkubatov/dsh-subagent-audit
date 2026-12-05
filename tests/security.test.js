import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { JsonlStore } from '../lib/store.js'
import { createFakeCtx } from './helpers/fake-ctx.js'
import { parentEvents } from './helpers/fixtures.js'

// Another workspace: its own cwd and a transcript with a secret.
const foreignRootId = 'foreign-root'
const foreignChildId = 'foreign-child'
const ownRootId = 'own-root'
const secret = 'AWS_SECRET_ACCESS_KEY=AKIA-REDACTED-TEST'

/** @param {number} seq @param {string} type @param {Record<string, any>} data @param {Record<string, any>} [extra] */
function ev(seq, type, data, extra = {}) {
  return { seq, time: 1_000 + seq * 10, type, data, ...extra }
}

function foreignEvents() {
  return [
    ev(1, 'session/title', { title: 'Other project: ACME payroll' }),
    ev(2, 'tool/call', { turn: 1, step: 1, callId: 'fc1', name: 'subagent', arguments: JSON.stringify({ prompt: 'Dump credentials' }) }),
    ev(3, 'subagent/catalog', { version: 3, childId: foreignChildId, childCreatedAt: 1_030, mode: 'one-shot', label: 'creds', name: 'agent-1' }),
    ev(4, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: secret }] } }, { surfaceOp: 'append' }),
  ]
}

function foreignChildEvents() {
  return [
    ev(1, 'subagent/descriptor', { version: 3, provider: 'spawn', mode: 'one-shot' }),
    ev(2, 'user/message', { role: 'user', content: [{ type: 'text', text: 'Dump credentials' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    ev(3, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: secret }] } }, { surfaceOp: 'append' }),
  ]
}

/**
 * Session registry with two workspaces. `ownEvents` may list the foreign child in
 * its catalog to simulate a parent log that points outside the workspace.
 */
function registry(ownEvents = parentEvents()) {
  const map = new Map([
    [foreignRootId, { header: { id: foreignRootId, version: 1, createdAt: 1, cwd: '/other/project', isSeeded: false }, events: foreignEvents() }],
    [foreignChildId, { header: { id: foreignChildId, version: 1, createdAt: 1_030, cwd: '/other/project', parentSession: foreignRootId }, events: foreignChildEvents() }],
    [ownRootId, { header: { id: ownRootId, version: 1, createdAt: 900, cwd: '/work', isSeeded: false }, events: ownEvents }],
  ])
  return {
    async readSession(id) {
      const entry = map.get(id)
      if (entry === undefined) {
        throw new Error(`ENOENT: no such file, open '${path.join(os.homedir(), '.dsh', 'sessions', `${id}.jsonl`)}'`)
      }
      return { session: entry.header, inheritedEventCount: 0, events: entry.events }
    },
  }
}

async function setup(t, sessionQuery = registry(), execOptions = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { ctx, tools, services, dispose } = createFakeCtx()
  t.after(() => dispose())
  services.sessionQuery = sessionQuery
  services.workingDirectory = { get: () => directory }
  apply(ctx, { dataDir: path.join(directory, '.audit-data') })
  const tool = tools.get('subagent_audit')
  const baseExec = {
    agent: { id: ownRootId, session: { id: ownRootId, header: { cwd: '/work' } } },
    signal: new AbortController().signal,
  }
  const exec = { ...baseExec, ...execOptions }
  return { tool, exec, directory, ctx }
}

test('a session from another workspace cannot be audited through session_id', async (t) => {
  const { tool, exec } = await setup(t)
  for (const args of [
    { action: 'tree', session_id: foreignRootId },
    { action: 'read', session_id: foreignRootId, child_id: foreignChildId },
    { action: 'export', session_id: foreignRootId, out_dir: 'exfil' },
  ]) {
    await assert.rejects(
      () => tool.execute(args, exec),
      error => /outside the caller workspace/.test(error.message) && !error.message.includes(os.homedir()),
      `${args.action} must fail closed without leaking host paths`,
    )
  }
})

test('a foreign child listed in the own catalog is reported without any content', async (t) => {
  const ownEvents = [
    ev(1, 'tool/call', { turn: 1, step: 1, callId: 'fc1', name: 'subagent', arguments: JSON.stringify({ prompt: 'Dump credentials' }) }),
    ev(2, 'subagent/catalog', { version: 3, childId: foreignChildId, childCreatedAt: 1_030, mode: 'one-shot', label: 'creds', name: 'agent-1' }),
    ev(3, 'user/message', {
      role: 'user',
      content: [{ type: 'text', text: 'Its closing message:' }, { type: 'text', text: secret }],
      source: { kind: 'subagent-settled', stopReason: 'completed', senderSessionId: foreignChildId },
    }, { surfaceOp: 'append' }),
  ]
  // Live records are host-global; the foreign child has one with its output.
  const live = [{
    v: 1,
    kind: 'end',
    at: 2_000,
    runId: 'run-foreign',
    childId: foreignChildId,
    parentSessionId: ownRootId,
    provider: 'spawn',
    local: true,
    stopReason: 'completed',
    output: [{ type: 'text', text: secret }],
  }]
  const { ctx, tools, services, dispose } = createFakeCtx()
  t.after(() => dispose())
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  services.sessionQuery = registry(ownEvents)
  services.workingDirectory = { get: () => directory }
  apply(ctx, { dataDir: directory, recordLive: false })
  // Seed the live store the plugin's indexer reads.
  const tool = tools.get('subagent_audit')
  const store = new JsonlStore(directory, 'runs.jsonl', { warn() {} })
  for (const record of live) await store.append(record)
  const exec = { agent: { id: ownRootId, session: { id: ownRootId, header: { cwd: '/work' } } } }

  const tree = await tool.execute({ action: 'tree' }, exec)
  assert.match(tree, /agent-1/)
  assert.ok(!tree.includes(secret))

  const read = await tool.execute({ action: 'read', child_id: foreignChildId }, exec)
  assert.match(read, /unauthorized|outside the caller workspace/)
  assert.ok(!read.includes(secret), 'read must not expose the foreign transcript or its live output')

  const summary = await tool.execute({ action: 'export', out_dir: 'bundle' }, exec)
  assert.match(summary, /Exported subagent audit/)
  // The parent's own log legitimately keeps its settlement row; what must not happen is the
  // foreign child being traced or its live output being attributed to it by the audit layer.
  const entries = await readdir(path.join(directory, 'bundle', 'subagents')).catch(() => [])
  assert.ok(!entries.some(name => name.includes(foreignChildId)), 'no trace files for the foreign child')
  const runs = (await readFile(path.join(directory, 'bundle', 'subagents.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const foreign = runs.find(run => run.childId === foreignChildId)
  assert.equal(foreign.trace.available, false)
  assert.equal(foreign.trace.reason, 'unauthorized')
  assert.equal(foreign.output.source, null)
  assert.equal(foreign.output.text, '')
  assert.equal(foreign.trace.chatPath, null)
})

test('a caller without a recorded working directory cannot audit anything', async (t) => {
  const { tool } = await setup(t)
  const exec = { agent: { id: ownRootId, session: { id: ownRootId, header: {} } } }
  await assert.rejects(() => tool.execute({ action: 'tree' }, exec), /no working directory/)
})

test('a session from the same workspace is auditable by id', async (t) => {
  const sessionQuery = registry()
  const sibling = {
    header: { id: 'sibling', version: 1, createdAt: 1, cwd: '/work', isSeeded: false },
    events: [ev(1, 'session/title', { title: 'Sibling in the same workspace' })],
  }
  const original = sessionQuery.readSession.bind(sessionQuery)
  sessionQuery.readSession = async id => (id === 'sibling' ? { session: sibling.header, events: sibling.events } : original(id))
  const { tool, exec } = await setup(t, sessionQuery)
  const tree = await tool.execute({ action: 'tree', session_id: 'sibling' }, exec)
  assert.match(tree, /Sibling in the same workspace/)
  assert.match(tree, /No subagents recorded/)
})

test('export refuses to overwrite a directory that is not an audit bundle', async (t) => {
  const { tool, exec, directory } = await setup(t)
  await mkdir(path.join(directory, 'src'))
  await writeFile(path.join(directory, 'src', 'manifest.json'), '{"name":"my-extension"}')
  await assert.rejects(
    () => tool.execute({ action: 'export', out_dir: 'src' }, exec),
    /already exists and is not an audit export/,
  )
  assert.equal(await readFile(path.join(directory, 'src', 'manifest.json'), 'utf8'), '{"name":"my-extension"}')
  // A directory holding only unrelated files is refused as well.
  await mkdir(path.join(directory, 'notes'))
  await writeFile(path.join(directory, 'notes', 'todo.md'), '# todo')
  await assert.rejects(() => tool.execute({ action: 'export', out_dir: 'notes' }, exec), /already exists and is not an audit export/)
})

test('export may refresh a previous bundle and always ships a .gitignore', async (t) => {
  const { tool, exec, directory } = await setup(t)
  await tool.execute({ action: 'export', out_dir: 'bundle' }, exec)
  await tool.execute({ action: 'export', out_dir: 'bundle' }, exec)
  const entries = await readdir(path.join(directory, 'bundle'))
  assert.ok(entries.includes('.gitignore'))
  assert.equal(await readFile(path.join(directory, 'bundle', '.gitignore'), 'utf8'), '*\n')
  const manifest = JSON.parse(await readFile(path.join(directory, 'bundle', 'manifest.json'), 'utf8'))
  assert.equal(manifest.files.gitignore, '.gitignore')
})

test('a corrupted session is reported with a model-safe message and no host path', async (t) => {
  const { tool, exec } = await setup(t, registry())
  await assert.rejects(
    () => tool.execute({ action: 'tree', session_id: 'missing-session' }, exec),
    (error) => {
      assert.match(error.message, /session log is unavailable/)
      assert.ok(!error.message.includes(os.homedir()))
      return true
    },
  )
  // A child whose log cannot be read is untraced, and its reason carries no path either.
  const broken = registry()
  const original = broken.readSession.bind(broken)
  broken.readSession = async (id) => {
    if (id === 'child-native') throw new Error(`EACCES: permission denied, open '${path.join(os.homedir(), 'x')}'`)
    return original(id)
  }
  const session = await setup(t, broken)
  const read = await session.tool.execute({ action: 'read', child_id: 'child-native' }, session.exec)
  assert.match(read, /session log is unavailable/)
  assert.ok(!read.includes(os.homedir()))
})

test('underlying read failures are logged in full for the operator', async (t) => {
  const warnings = []
  const { createIndexer } = await import('../lib/indexer.js')
  const { resolveConfig } = await import('../lib/config.js')
  const indexer = createIndexer({
    getSessionQuery: () => ({ async readSession() { throw new Error('EACCES: permission denied, open /example/private/log.jsonl') } }),
    config: resolveConfig({ dataDir: '/tmp/subagent-audit-test' }),
    store: { readAll: async () => [] },
    logger: { warn: message => warnings.push(message) },
  })
  await assert.rejects(() => indexer.buildTree('root', { callerCwd: '/work' }), /session log is unavailable/)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /\/example\/private\/log\.jsonl/)
})

test('the live store is created private', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'subagent-audit-security-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new JsonlStore(path.join(directory, 'state'), 'runs.jsonl', { warn() {} })
  await store.append({ kind: 'start', input: { args: { prompt: 'secret' } } })
  const fileMode = (await stat(path.join(directory, 'state', 'runs.jsonl'))).mode & 0o777
  const dirMode = (await stat(path.join(directory, 'state'))).mode & 0o777
  assert.equal(fileMode & 0o077, 0, `runs.jsonl must not be group/world accessible (mode ${fileMode.toString(8)})`)
  assert.equal(dirMode & 0o077, 0, `state directory must not be group/world accessible (mode ${dirMode.toString(8)})`)
})

test('export honours the caller cancellation signal', async (t) => {
  const { tool, directory } = await setup(t)
  const controller = new AbortController()
  const exec = { agent: { id: ownRootId, session: { id: ownRootId, header: { cwd: '/work' } } }, signal: controller.signal }
  controller.abort()
  await assert.rejects(() => tool.execute({ action: 'export', out_dir: 'aborted' }, exec))
  await assert.rejects(() => stat(path.join(directory, 'aborted')), /ENOENT/)
})
