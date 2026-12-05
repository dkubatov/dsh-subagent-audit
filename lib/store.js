import { appendFile, chmod, mkdir, open, stat } from 'node:fs/promises'
import path from 'node:path'
import { asFiniteNumber } from './util.js'

/** Default per-record bound for the live store. */
export const DEFAULT_MAX_RECORD_BYTES = 1024 * 1024

/**
 * Append-only JSONL store for plugin-owned audit records.
 *
 * Records carry prompts and outputs, so the directory is created `0o700` and
 * the file `0o600` on POSIX. Writes are serialized per store instance and stop
 * once the documented size bound is reached; existing records are never
 * deleted or rotated automatically. Read failures never mutate the store;
 * corrupt lines are skipped and reported through the logger.
 */
export class JsonlStore {
  /**
   * @param {string} directory
   * @param {string} fileName
   * @param {{ warn?: (message: string) => void }} [logger]
   * @param {{
   *   maxBytes?: number,
   *   maxRecords?: number,
   *   maxRecordBytes?: number,
   * }} [options]
   */
  constructor(directory, fileName = 'runs.jsonl', logger = console, options = {}) {
    this.directory = directory
    this.file = path.join(directory, fileName)
    this.logger = logger
    this.maxBytes = asFiniteNumber(options.maxBytes) ?? 10 * 1024 * 1024
    this.maxRecords = asFiniteNumber(options.maxRecords) ?? 50_000
    this.maxRecordBytes = asFiniteNumber(options.maxRecordBytes) ?? DEFAULT_MAX_RECORD_BYTES
    this.queue = Promise.resolve()
  }

  /**
   * Append one JSON-serializable record. The returned promise settles when the
   * record is written or the failure/size refusal has been logged.
   * @param {Record<string, unknown>} record
   * @returns {Promise<void>}
   */
  append(record) {
    let line
    try {
      line = `${JSON.stringify(record)}\n`
    } catch (error) {
      this.logger?.warn?.(`subagent-audit: cannot serialize audit record: ${error instanceof Error ? error.message : String(error)}`)
      return this.queue
    }
    const bytes = Buffer.byteLength(line)
    if (bytes > this.maxRecordBytes) {
      this.logger?.warn?.(`subagent-audit: audit record exceeds ${this.maxRecordBytes} bytes; not written`)
      return this.queue
    }

    this.queue = this.queue
      .then(async () => {
        await this.ensurePrivateDirectory()
        let current = 0
        try {
          current = (await stat(this.file)).size
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        if (current + bytes > this.maxBytes) {
          this.logger?.warn?.(`subagent-audit: live store reached ${this.maxBytes} bytes; record not written (rotate or archive runs.jsonl manually)`)
          return
        }
        await appendFile(this.file, line, { encoding: 'utf8', mode: 0o600 })
        await bestEffortChmod(this.file, 0o600)
      })
      .catch((error) => {
        this.logger?.warn?.(`subagent-audit: failed to append audit record: ${error instanceof Error ? error.message : String(error)}`)
      })
    return this.queue
  }

  /**
   * Read a bounded prefix of the store.
   * @param {{ signal?: AbortSignal, maxBytes?: number, maxRecords?: number }} [options]
   * @returns {Promise<{
   *   records: Array<Record<string, unknown>>,
   *   corrupt: number,
   *   truncated: boolean,
   *   bytesRead: number,
   *   reasons: string[],
   * }>}
   */
  async read(options = {}) {
    await this.queue
    options.signal?.throwIfAborted()
    const maxBytes = Math.max(0, asFiniteNumber(options.maxBytes) ?? this.maxBytes)
    const maxRecords = Math.max(0, asFiniteNumber(options.maxRecords) ?? this.maxRecords)
    let size
    try {
      size = (await stat(this.file)).size
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { records: [], corrupt: 0, truncated: false, bytesRead: 0, reasons: [] }
      }
      throw error
    }
    if (size === 0) {
      return { records: [], corrupt: 0, truncated: false, bytesRead: 0, reasons: [] }
    }

    const limit = Math.min(size, maxBytes)
    const handle = await open(this.file, 'r')
    let text
    try {
      const buffer = Buffer.alloc(limit)
      const { bytesRead } = await handle.read(buffer, 0, limit, 0)
      text = buffer.subarray(0, bytesRead).toString('utf8')
      if (size > limit) {
        const lastNewline = text.lastIndexOf('\n')
        text = lastNewline >= 0 ? text.slice(0, lastNewline) : ''
      }
    } finally {
      await handle.close()
    }

    const records = []
    const reasons = []
    let corrupt = 0
    for (const line of text.split(/\r?\n/u)) {
      options.signal?.throwIfAborted()
      if (line.trim() === '') continue
      try {
        const parsed = JSON.parse(line)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed)
        else corrupt += 1
      } catch {
        corrupt += 1
      }
      if (records.length >= maxRecords) {
        reasons.push('records')
        break
      }
    }
    if (corrupt > 0) {
      this.logger?.warn?.(`subagent-audit: skipped ${corrupt} corrupt audit record(s) in ${this.file}`)
    }
    if (size > limit && !reasons.includes('bytes')) reasons.push('bytes')
    return {
      records,
      corrupt,
      truncated: reasons.length > 0,
      bytesRead: Math.min(size, limit),
      reasons,
    }
  }

  /**
   * Compatibility helper returning only the records.
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async readAll() {
    return (await this.read()).records
  }

  async ensurePrivateDirectory() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await bestEffortChmod(this.directory, 0o700)
  }
}

/** @param {string} target @param {number} mode */
async function bestEffortChmod(target, mode) {
  try {
    await chmod(target, mode)
  } catch {
    // Windows ACLs and some filesystems do not map POSIX modes; access is still
    // bounded by the profile directory permissions.
  }
}
