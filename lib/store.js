import { appendFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Append-only JSONL store for plugin-owned audit records.
 *
 * Records carry prompts and outputs, so the directory is created `0o700` and
 * the file `0o600` (subject to umask). Writes are serialized per store
 * instance. Read failures never mutate the store; corrupt lines are skipped
 * and reported through the logger.
 */
export class JsonlStore {
  /**
   * @param {string} directory
   * @param {string} fileName
   * @param {{ warn?: (message: string) => void }} [logger]
   */
  constructor(directory, fileName = 'runs.jsonl', logger = console) {
    this.directory = directory
    this.file = path.join(directory, fileName)
    this.logger = logger
    this.queue = Promise.resolve()
  }

  /**
   * Append one JSON-serializable record. The returned promise settles when the
   * record is written or the failure has been logged.
   * @param {Record<string, unknown>} record
   * @returns {Promise<void>}
   */
  append(record) {
    const line = `${JSON.stringify(record)}\n`
    this.queue = this.queue
      .then(async () => {
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        await appendFile(this.file, line, { encoding: 'utf8', mode: 0o600 })
      })
      .catch((error) => {
        this.logger?.warn?.(`subagent-audit: failed to append audit record: ${error instanceof Error ? error.message : String(error)}`)
      })
    return this.queue
  }

  /**
   * Read every well-formed record. A missing file is an empty store.
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async readAll() {
    await this.queue
    let text
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const records = []
    let corrupt = 0
    for (const line of text.split(/\r?\n/u)) {
      if (line.trim() === '') continue
      try {
        const parsed = JSON.parse(line)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed)
        else corrupt += 1
      } catch {
        corrupt += 1
      }
    }
    if (corrupt > 0) {
      this.logger?.warn?.(`subagent-audit: skipped ${corrupt} corrupt audit record(s) in ${this.file}`)
    }
    return records
  }
}
