import test from 'node:test'
import assert from 'node:assert/strict'
import { createIndexer } from '../lib/indexer.js'
import { resolveConfig } from '../lib/config.js'
import { renderChildMarkdown } from '../lib/render.js'
import { work } from './helpers/workspace.js'

const rootId = 'root-fork'
const childId = 'child-fork'

function event(seq, type, data, extra = {}) {
  return { seq, time: 1_000 + seq * 10, type, data, ...extra }
}

test('fork children use their own suffix, not the inherited prefix', async () => {
  const sessions = new Map([
    [rootId, {
      header: { id: rootId, version: 1, createdAt: 900, cwd: work, isSeeded: false },
      events: [
        event(1, 'subagent/catalog', {
          version: 3,
          childId,
          childCreatedAt: 1_000,
          mode: 'one-shot',
          label: 'Fork task',
          name: 'agent-fork',
        }),
      ],
    }],
    [childId, {
      inheritedEventCount: 2,
      header: {
        id: childId,
        version: 1,
        createdAt: 1_000,
        cwd: work,
        parentSession: rootId,
        origin: 'subagent',
        delegationDepth: 1,
        isSeeded: false,
      },
      events: [
        event(1, 'user/message', {
          role: 'user',
          content: [{ type: 'text', text: 'parent history' }],
          source: { kind: 'user' },
        }, { surfaceOp: 'append' }),
        event(2, 'assistant/message', {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'parent answer' }],
            source: { kind: 'model', provider: 'deepseek', model: 'm' },
          },
          stream: [],
        }, { surfaceOp: 'append' }),
        event(3, 'subagent/descriptor', {
          version: 3,
          provider: 'fork',
          mode: 'one-shot',
          label: 'Fork task',
          agentProvider: 'deepseek',
          agentModel: 'm',
        }),
        event(4, 'user/message', {
          role: 'user',
          content: [{ type: 'text', text: 'Fork task' }],
          source: { kind: 'user' },
        }, { surfaceOp: 'append' }),
        event(5, 'assistant/message', {
          turn: 2,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Fork answer' }],
            source: { kind: 'model', provider: 'deepseek', model: 'm' },
          },
          stream: [],
        }, { surfaceOp: 'append' }),
        event(6, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
      ],
    }],
  ])

  const sessionQuery = {
    async readSession(id) {
      const entry = sessions.get(id)
      if (entry === undefined) throw new Error('not found')
      return {
        session: entry.header,
        inheritedEventCount: entry.inheritedEventCount ?? 0,
        events: entry.events,
      }
    },
  }

  const config = resolveConfig({ dataDir: '/tmp/subagent-audit-test' })
  const indexer = createIndexer({
    getSessionQuery: () => sessionQuery,
    config,
    store: { readAll: async () => [] },
    logger: { warn() {} },
  })
  const root = await indexer.buildTree(rootId, { callerCwd: work })
  const run = root.children[0]

  assert.equal(run.input.prompt, 'Fork task')
  assert.equal(run.output.text, 'Fork answer')
  assert.equal(run.trace.inheritedEventCount, 2)
  assert.equal(run.trace.ownEventCount, 4)
  assert.equal(run.trace.eventCount, 6)

  const chat = renderChildMarkdown(run)
  assert.match(chat, /Inherited prefix: 2 event/)
  assert.match(chat, /Fork task/)
  assert.match(chat, /Fork answer/)
  assert.doesNotMatch(chat, /parent history/)
  assert.doesNotMatch(chat, /parent answer/)
})
