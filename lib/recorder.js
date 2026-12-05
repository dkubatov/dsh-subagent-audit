import { AsyncLocalStorage } from 'node:async_hooks'
import { isSubagentToolName } from './util.js'

/**
 * Install live audit recording for subagent lifecycle events.
 *
 * `tools/execute` wraps the delegated call in an AsyncLocalStorage frame. The
 * `subagent/start` event emitted inside that dispatch reads its own frame, so
 * overlapping asynchronous delegations cannot steal each other's input; a
 * start without a frame is recorded with `correlation: null` rather than a
 * guessed binding. The plugin's own `subagent_audit` tool and configured
 * exclusions are never treated as delegations.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {ReturnType<typeof import('./config.js').resolveConfig>} config
 * @param {import('./store.js').JsonlStore} store
 * @param {{ warn?: (message: string) => void }} logger
 * @returns {() => void}
 */
export function installRecorder(ctx, config, store, logger = console) {
  if (!config.recordLive) return () => {}

  const execution = new AsyncLocalStorage()
  const disposers = []

  const on = (name, callback) => {
    const dispose = ctx.on(name, callback)
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  on('tools/execute', (exec, next) => {
    if (exec?.name === config.toolName) return next()
    if (config.excludedToolNames?.includes(exec?.name)) return next()
    if (!isSubagentToolName(exec?.name, config.subagentToolRegex)) return next()

    const frame = {
      toolName: exec.name,
      callId: String(exec.callId),
      args: exec.arguments,
      parentSessionId: exec?.agent?.id,
      at: Date.now(),
    }
    return execution.run(frame, () => Promise.resolve().then(() => next()))
  })

  on('subagent/start', (info) => {
    try {
      const frame = execution.getStore()
      const correlated = frame !== undefined
        && frame.childId === undefined
        && typeof frame.parentSessionId === 'string'
        && frame.parentSessionId === info.parentSessionId
      if (correlated) frame.childId = info.id
      void store.append({
        v: 1,
        kind: 'start',
        at: Date.now(),
        runId: info.runId,
        childId: info.id,
        parentSessionId: info.parentSessionId,
        provider: info.provider,
        local: info.local,
        input: correlated
          ? {
              toolName: frame.toolName,
              toolCallId: frame.callId,
              args: frame.args,
              correlation: 'exact',
            }
          : null,
      })
    } catch (error) {
      logger?.warn?.(`subagent-audit: failed to record subagent start: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  on('subagent/end', (info) => {
    try {
      void store.append({
        v: 1,
        kind: 'end',
        at: Date.now(),
        runId: info.runId,
        childId: info.id,
        parentSessionId: info.parentSessionId,
        provider: info.provider,
        local: info.local,
        stopReason: info.stopReason,
        output: Array.isArray(info.lastAssistantMessage) ? info.lastAssistantMessage : [],
      })
    } catch (error) {
      logger?.warn?.(`subagent-audit: failed to record subagent end: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // Disposal is best-effort; other listeners must still unwind.
      }
    }
  }
}
