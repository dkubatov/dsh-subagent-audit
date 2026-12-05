/** Deterministic session fixtures shared by the tests. */
import { work } from './workspace.js'

/** @param {number} seq @param {string} type @param {Record<string, any>} data @param {Record<string, any>} [extra] */
function event(seq, type, data, extra = {}) {
  return { seq, time: 1_000 + seq * 10, type, data, ...extra }
}

export const rootId = 'root-session'
export const nativeChildId = 'child-native'
export const externalChildId = 'child-external'

export function parentEvents() {
  return [
    event(1, 'session/title', { title: 'Audit fixture' }),
    event(2, 'tool/call', {
      turn: 1,
      step: 1,
      callId: 'call-native',
      name: 'subagent',
      arguments: JSON.stringify({
        description: 'Research task',
        prompt: 'Research X',
        provider: 'deepseek',
        model: 'deepseek-chat',
        reasoning_effort: 'high',
        cwd: work,
      }),
    }),
    event(3, 'subagent/catalog', {
      version: 3,
      childId: nativeChildId,
      childCreatedAt: 1_020,
      mode: 'one-shot',
      label: 'Research task',
      name: 'agent-1',
    }),
    event(4, 'tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'call-native',
        content: [{ type: 'text', text: 'Started agent-1' }],
      },
    }),
    event(5, 'tool/call', {
      turn: 1,
      step: 2,
      callId: 'call-external',
      name: 'subagent_codex',
      arguments: JSON.stringify({
        description: 'External review',
        prompt: 'Review Y',
        provider: 'codex',
        model: 'gpt-6',
      }),
    }),
    event(6, 'subagent/catalog', {
      version: 3,
      childId: externalChildId,
      childCreatedAt: 1_050,
      mode: 'external',
      label: 'External review',
      name: 'agent-2',
    }),
    event(7, 'user/message', {
      role: 'user',
      content: settlementContent(),
      source: {
        kind: 'subagent-settled',
        form: 'notice',
        summary: 'Background subagent agent-2 finished. It cannot receive follow-up messages.',
        stopReason: 'completed',
        senderSessionId: externalChildId,
      },
    }, { surfaceOp: 'append' }),
    event(8, 'user/message', {
      role: 'user',
      content: [{ type: 'text', text: 'Continue' }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' }),
    event(9, 'assistant/message', {
      turn: 2,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'All done.' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      },
      stream: [],
    }, { surfaceOp: 'append' }),
  ]
}

export function settlementContent() {
  return [
    { type: 'text', text: 'Background subagent agent-2 finished. It cannot receive follow-up messages.' },
    { type: 'text', text: 'Its closing message:' },
    { type: 'text', text: 'External final answer' },
  ]
}

export function nativeChildEvents() {
  return [
    event(1, 'subagent/descriptor', {
      version: 3,
      provider: 'spawn',
      mode: 'one-shot',
      label: 'Research task',
      agentProvider: 'deepseek',
      agentModel: 'deepseek-chat',
      agentReasoningEffort: 'high',
    }),
    event(2, 'user/message', {
      role: 'user',
      content: [{ type: 'text', text: 'Research X' }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' }),
    event(3, 'assistant/message', {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'Plan the research.' },
          { type: 'text', text: 'Looking into X.' },
          { type: 'tool-call', id: 'tool-1', name: 'bash', arguments: '{"cmd":"ls"}' },
        ],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      },
      stream: [],
    }, { surfaceOp: 'append' }),
    event(4, 'tool/call', {
      turn: 1,
      step: 1,
      callId: 'tool-1',
      name: 'bash',
      arguments: '{"cmd":"ls"}',
    }),
    event(5, 'tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'tool-1',
        content: [{ type: 'text', text: 'file.txt' }],
      },
    }, { surfaceOp: 'append' }),
    event(6, 'assistant/message', {
      turn: 1,
      step: 2,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Final child answer' }],
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      },
      stream: [],
    }, { surfaceOp: 'append' }),
    event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

export function sessions() {
  return new Map([
    [rootId, {
      header: { id: rootId, version: 1, createdAt: 900, cwd: work, isSeeded: false },
      events: parentEvents(),
    }],
    [nativeChildId, {
      header: {
        id: nativeChildId,
        version: 1,
        createdAt: 1_020,
        cwd: work,
        parentSession: rootId,
        origin: 'subagent',
        delegationDepth: 1,
        agentPreset: 'standard',
        isSeeded: false,
      },
      events: nativeChildEvents(),
    }],
  ])
}

/** @param {Map<string, { header: Record<string, any>, events: Record<string, any>[] }>} [overrides] */
export function sessionQuery(overrides) {
  const map = overrides ?? sessions()
  return {
    async readSession(id) {
      const entry = map.get(id)
      if (entry === undefined) throw new Error(`session "${id}" is not persisted`)
      return {
        session: entry.header,
        inheritedEventCount: entry.inheritedEventCount ?? 0,
        events: entry.events,
      }
    },
  }
}
