import { isSubagentToolName } from './util.js'

/**
 * Install live audit recording for subagent lifecycle events.
 *
 * `tools/execute` frames bind the model-facing delegation call (prompt,
 * provider/model/effort, cwd) to the child run that `subagent/start` publishes
 * during that same dispatch. The binding is exact when the frame is present;
 * otherwise the start record is still written without input parameters.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {ReturnType<typeof import('./config.js').resolveConfig>} config
 * @param {import('./store.js').JsonlStore} store
 * @param {{ warn?: (message: string) => void }} logger
 * @returns {() => void}
 */
export function installRecorder(ctx, config, store, logger = console) {
  if (!config.recordLive) return () => {}

  /** @type {Map<string, Array<{ toolName: string, callId: string, args: unknown, at: number, childId?: string }>>} */
  const frames = new Map()
  const disposers = []

  const pushFrame = (parentId, frame) => {
    const list = frames.get(parentId)
    if (list === undefined) frames.set(parentId, [frame])
    else list.push(frame)
  }

  const removeFrame = (parentId, frame) => {
    const list = frames.get(parentId)
    if (list === undefined) return
    const index = list.lastIndexOf(frame)
    if (index >= 0) list.splice(index, 1)
    if (list.length === 0) frames.delete(parentId)
  }

  const takeFrame = (parentId) => {
    const list = frames.get(parentId)
    if (list === undefined) return undefined
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index].childId === undefined) return list[index]
    }
    return undefined
  }

  const on = (name, callback) => {
    const dispose = ctx.on(name, callback)
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  on('tools/execute', (exec, next) => {
    if (!isSubagentToolName(exec?.name, config.subagentToolRegex)) return next()
    const parentId = exec?.agent?.id
    const frame = {
      toolName: exec.name,
      callId: String(exec.callId),
      args: exec.arguments,
      at: Date.now(),
    }
    if (typeof parentId === 'string' && parentId.length > 0) pushFrame(parentId, frame)

    let result
    try {
      result = next()
    } catch (error) {
      if (typeof parentId === 'string') removeFrame(parentId, frame)
      throw error
    }
    return Promise.resolve(result).finally(() => {
      if (typeof parentId === 'string') removeFrame(parentId, frame)
    })
  })

  on('subagent/start', (info) => {
    try {
      const frame = takeFrame(info.parentSessionId)
      if (frame !== undefined) frame.childId = info.id
      void store.append({
        v: 1,
        kind: 'start',
        at: Date.now(),
        runId: info.runId,
        childId: info.id,
        parentSessionId: info.parentSessionId,
        provider: info.provider,
        local: info.local,
        input: frame === undefined
          ? null
          : { toolName: frame.toolName, toolCallId: frame.callId, args: frame.args },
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
