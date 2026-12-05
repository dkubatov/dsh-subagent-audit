import { resolveConfig } from './lib/config.js'
import { createIndexer } from './lib/indexer.js'
import { installRecorder } from './lib/recorder.js'
import { JsonlStore } from './lib/store.js'
import { registerAuditTool } from './lib/tool.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'subagent-audit'

/** The tool registry is the only hard dependency; session access is optional. */
export const inject = ['tools']

/**
 * Host-only audit plugin: live recorder + offline log indexer + export tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const logger = ctx.logger ?? console
  const store = new JsonlStore(config.dataDir, 'runs.jsonl', logger, {
    maxBytes: config.maxStoreBytes,
    maxRecords: config.maxStoreRecords,
  })

  ctx.effect(() => installRecorder(ctx, config, store, logger), 'subagent-audit: recorder')

  const indexer = createIndexer({
    getSessionQuery: () => ctx.get('sessionQuery'),
    config,
    store,
    logger,
  })

  registerAuditTool(ctx, { config, indexer, logger })
}
