/** Minimal Cordis-like context for unit tests. */
export function createFakeCtx({ services = {} } = {}) {
  const handlers = new Map()
  const tools = new Map()
  const disposers = []

  const ctx = {
    logger: { info() {}, warn() {} },
    on(name, callback) {
      const list = handlers.get(name)
      if (list === undefined) handlers.set(name, [callback])
      else list.push(callback)
      return () => {
        const current = handlers.get(name)
        if (current === undefined) return
        const index = current.indexOf(callback)
        if (index >= 0) current.splice(index, 1)
      }
    },
    get(name) {
      return services[name]
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    emit(name, ...args) {
      for (const callback of handlers.get(name) ?? []) callback(...args)
    },
    async waterfall(name, ...args) {
      const list = [...(handlers.get(name) ?? [])]
      let index = 0
      const next = async () => {
        if (index >= list.length) return undefined
        const callback = list[index]
        index += 1
        return callback(...args, next)
      }
      return next()
    },
    dispose() {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // Test disposal is best-effort.
        }
      }
      handlers.clear()
      tools.clear()
    },
    services,
  }

  return { ctx, tools, handlers, services, dispose: () => ctx.dispose() }
}
