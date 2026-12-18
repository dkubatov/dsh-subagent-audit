import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, stat } from 'node:fs/promises'
import path from 'node:path'
import { asFiniteNumber, asString, isObject, measureJsonValue } from './util.js'

/** Default per-record bound for the live store. */
export const DEFAULT_MAX_RECORD_BYTES = 1024 * 1024

const MAX_DEGRADED_MARKER_BYTES = 4 * 1024
const DEGRADED_REASONS = new Set(['serialize-failed', 'record-too-large', 'store-full', 'write-failed'])
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | (constants.O_NONBLOCK ?? 0) | NO_FOLLOW
const CREATE_FLAGS = APPEND_FLAGS | constants.O_CREAT | constants.O_EXCL
const READ_FLAGS = constants.O_RDONLY | NO_FOLLOW
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW

/**
 * Accept only the identity-bearing lifecycle schema emitted by the recorder.
 * Additional fields remain forward-compatible within version 1.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isLifecycleRecord(value) {
  return isObject(value)
    && value.v === 1
    && (value.kind === 'start' || value.kind === 'end')
    && Number.isSafeInteger(value.at)
    && value.at >= 0
    && asString(value.runId) !== undefined
    && asString(value.childId) !== undefined
    && asString(value.parentSessionId) !== undefined
    && typeof value.local === 'boolean'
}

/** A multiply linked or differently owned object must not be changed. */
function assertPrivateStoreIdentity(info) {
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n) {
    throw new Error('store file is not a regular file with a single link')
  }
  if (process.platform !== 'win32') {
    if (typeof process.geteuid !== 'function' || info.uid !== BigInt(process.geteuid())) {
      throw new Error('store file ownership is untrusted')
    }
  }
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

function hasPrivateStoreIdentity(info) {
  try {
    assertPrivateStoreIdentity(info)
    return process.platform === 'win32' || (info.mode & 0o077n) === 0n
  } catch {
    return false
  }
}

function isDegradedMarker(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length === 2
    && keys.includes('reason')
    && keys.includes('at')
    && DEGRADED_REASONS.has(value.reason)
    && Number.isSafeInteger(value.at)
    && value.at >= 0
}

/**
 * Append-only JSONL store for plugin-owned audit records.
 *
 * Records carry prompts and outputs, so the directory must be `0700` and the
 * file `0600` on POSIX before any sensitive record is written. Symlinks are
 * refused. Writes are serialized and stop at the documented size bound; a
 * durable `.degraded` marker records skipped/incomplete writes so a later
 * read does not present the store as complete. Existing records are never
 * deleted or rotated automatically.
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
    this.marker = path.join(directory, `${fileName}.degraded`)
    this.logger = logger
    this.maxBytes = asFiniteNumber(options.maxBytes) ?? 10 * 1024 * 1024
    this.maxRecords = asFiniteNumber(options.maxRecords) ?? 50_000
    this.maxRecordBytes = asFiniteNumber(options.maxRecordBytes) ?? DEFAULT_MAX_RECORD_BYTES
    this.degraded = null
    this.queue = Promise.resolve()
  }

  /**
   * Append one JSON-serializable record. The returned promise settles when the
   * record is written or the refusal/failure has been logged and marked.
   * @param {Record<string, unknown>} record
   * @returns {Promise<void>}
   */
  append(record) {
    let budget
    try {
      budget = measureJsonValue(record, {
        maxBytes: Math.max(0, this.maxRecordBytes - 1),
        maxStringBytes: Math.max(0, this.maxRecordBytes - 1),
      })
    } catch (error) {
      this.logger?.warn?.(`subagent-audit: cannot inspect audit record: ${error instanceof Error ? error.message : String(error)}`)
      return this.markDegraded('serialize-failed')
    }
    if (!budget.ok) {
      if (['byte-limit', 'field-limit', 'node-limit'].includes(budget.reason)) {
        this.logger?.warn?.(`subagent-audit: audit record exceeds ${this.maxRecordBytes} bytes; not written`)
        return this.markDegraded('record-too-large')
      }
      this.logger?.warn?.(`subagent-audit: cannot serialize audit record: unsupported or cyclic JSON data`)
      return this.markDegraded('serialize-failed')
    }
    let line
    try {
      line = `${JSON.stringify(record)}\n`
    } catch (error) {
      this.logger?.warn?.(`subagent-audit: cannot serialize audit record: ${error instanceof Error ? error.message : String(error)}`)
      return this.markDegraded('serialize-failed')
    }
    const bytes = Buffer.byteLength(line)
    if (bytes > this.maxRecordBytes) {
      this.logger?.warn?.(`subagent-audit: audit record exceeds ${this.maxRecordBytes} bytes; not written`)
      return this.markDegraded('record-too-large')
    }

    this.queue = this.queue
      .then(async () => {
        await this.ensurePrivateDirectory()
        let expected
        try {
          expected = await lstat(this.file, { bigint: true })
          assertPrivateStoreIdentity(expected)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        // Missing files are created exclusively; an unexpected existing object
        // is not opened after a race. Never chmod or append through a pathname.
        const handle = await open(this.file, expected === undefined ? CREATE_FLAGS : APPEND_FLAGS, 0o600)
        try {
          let opened = await handle.stat({ bigint: true })
          assertPrivateStoreIdentity(opened)
          if (expected !== undefined && !sameIdentity(expected, opened)) {
            throw new Error('store file identity changed before opening')
          }
          const currentPath = await lstat(this.file, { bigint: true })
          assertPrivateStoreIdentity(currentPath)
          if (!sameIdentity(currentPath, opened)) throw new Error('store file identity changed after opening')
          if (process.platform !== 'win32') {
            await handle.chmod(0o600)
            opened = await handle.stat({ bigint: true })
            assertPrivateStoreIdentity(opened)
            if ((opened.mode & 0o077n) !== 0n) throw new Error('unsafe store file permissions')
          }
          if (Number(opened.size) + bytes > this.maxBytes) {
            this.logger?.warn?.(`subagent-audit: live store reached ${this.maxBytes} bytes; record not written (rotate or archive runs.jsonl manually)`)
            await this.markDegraded('store-full')
            return
          }
          await handle.writeFile(line, 'utf8')
        } finally {
          await handle.close()
        }
      })
      .catch(async (error) => {
        this.logger?.warn?.(`subagent-audit: failed to append audit record: ${error instanceof Error ? error.message : String(error)}`)
        await this.markDegraded('write-failed')
      })
    return this.queue
  }

  /**
   * Read a bounded prefix of the store and any durable degradation marker.
   * @param {{
   *   signal?: AbortSignal,
   *   maxBytes?: number,
   *   maxRecords?: number,
   *   validateRecord?: (record: Record<string, unknown>) => boolean,
   * }} [options]
   * @returns {Promise<{
   *   records: Array<Record<string, unknown>>,
   *   corrupt: number,
   *   schemaInvalid: number,
   *   truncated: boolean,
   *   bytesRead: number,
   *   reasons: string[],
   *   degraded: Record<string, unknown> | null,
   * }>}
   */
  async read(options = {}) {
    await this.queue
    options.signal?.throwIfAborted()
    const maxBytes = Math.max(0, asFiniteNumber(options.maxBytes) ?? this.maxBytes)
    const maxRecords = Math.max(0, asFiniteNumber(options.maxRecords) ?? this.maxRecords)
    const degraded = (await this.readDegraded(options.signal)) ?? this.degraded
    let size
    try {
      const info = await lstat(this.file)
      if (info.isSymbolicLink() || !info.isFile()) throw new Error('store file is not a regular file')
      size = info.size
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { records: [], corrupt: 0, schemaInvalid: 0, truncated: degraded !== null, bytesRead: 0, reasons: degraded === null ? [] : ['degraded'], degraded }
      }
      throw error
    }
    if (size === 0) {
      return { records: [], corrupt: 0, schemaInvalid: 0, truncated: degraded !== null, bytesRead: 0, reasons: degraded === null ? [] : ['degraded'], degraded }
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
    let schemaInvalid = 0
    for (const line of text.split(/\r?\n/u)) {
      options.signal?.throwIfAborted()
      if (line.trim() === '') continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        corrupt += 1
        continue
      }
      if (!isObject(parsed)) {
        corrupt += 1
      } else if (typeof options.validateRecord === 'function' && !options.validateRecord(parsed)) {
        schemaInvalid += 1
      } else {
        records.push(parsed)
      }
      if (records.length >= maxRecords) {
        reasons.push('records')
        break
      }
    }
    if (corrupt > 0) {
      this.logger?.warn?.(`subagent-audit: skipped ${corrupt} corrupt audit record(s) in ${this.file}`)
      reasons.push('corrupt')
    }
    if (schemaInvalid > 0) {
      this.logger?.warn?.(`subagent-audit: skipped ${schemaInvalid} schema-invalid audit record(s) in ${this.file}`)
      reasons.push('schema-invalid')
    }
    if (size > limit && !reasons.includes('bytes')) reasons.push('bytes')
    if (degraded !== null && !reasons.includes('degraded')) reasons.push('degraded')
    return {
      records,
      corrupt,
      schemaInvalid,
      truncated: reasons.length > 0,
      bytesRead: Math.min(size, limit),
      reasons,
      degraded,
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
    const target = path.resolve(this.directory)
    const root = path.parse(target).root
    let current = root
    for (const component of target.slice(root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, component)
      let info
      try {
        info = await lstat(current)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        try {
          await mkdir(current, { mode: 0o700 })
        } catch (mkdirError) {
          if (mkdirError?.code !== 'EEXIST') throw mkdirError
        }
        info = await lstat(current)
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error('store directory is not a regular directory')
      }
    }
    await this.requireMode(this.directory, 0o700)
  }

  /**
   * @param {string} target
   * @param {number} mode
   */
  async requireMode(target, mode) {
    if (process.platform === 'win32') return
    try {
      await chmod(target, mode)
    } catch (error) {
      throw new Error(`cannot enforce private permissions on ${target}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const info = await stat(target)
    if ((info.mode & 0o077) !== 0) {
      throw new Error(`unsafe permissions on ${target}: ${(info.mode & 0o777).toString(8)}`)
    }
  }

  /** @param {string} reason */
  async markDegraded(reason) {
    const entry = { reason, at: Date.now() }
    this.degraded = entry
    try {
      await this.ensurePrivateDirectory()
      try {
        const info = await lstat(this.marker)
        if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw new Error('degraded marker is not a private regular file')
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      const handle = await open(this.marker, WRITE_FLAGS, 0o600)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.nlink !== 1) throw new Error('degraded marker is not a private regular file')
        if (process.platform !== 'win32') {
          await handle.chmod(0o600)
          if (((await handle.stat()).mode & 0o077) !== 0) throw new Error('unsafe degraded marker permissions')
        }
        await handle.truncate(0)
        await handle.writeFile(`${JSON.stringify(entry)}\n`, 'utf8')
      } finally {
        await handle.close()
      }
    } catch (error) {
      this.logger?.warn?.(`subagent-audit: cannot persist degraded-store marker: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async readDegraded(signal) {
    let text
    let markerFound = false
    try {
      signal?.throwIfAborted()
      const expected = await lstat(this.marker, { bigint: true })
      markerFound = true
      signal?.throwIfAborted()
      if (!hasPrivateStoreIdentity(expected)) return { reason: 'marker-untrusted', at: null }
      if (expected.size > BigInt(MAX_DEGRADED_MARKER_BYTES)) return { reason: 'marker-invalid', at: null }

      const handle = await open(this.marker, READ_FLAGS)
      try {
        signal?.throwIfAborted()
        const opened = await handle.stat({ bigint: true })
        if (!hasPrivateStoreIdentity(opened) || !sameIdentity(expected, opened)) {
          return { reason: 'marker-untrusted', at: null }
        }
        if (opened.size > BigInt(MAX_DEGRADED_MARKER_BYTES)) return { reason: 'marker-invalid', at: null }

        const currentPath = await lstat(this.marker, { bigint: true })
        if (!hasPrivateStoreIdentity(currentPath) || !sameIdentity(currentPath, opened)) {
          return { reason: 'marker-untrusted', at: null }
        }

        const buffer = Buffer.alloc(MAX_DEGRADED_MARKER_BYTES + 1)
        let bytesRead = 0
        while (bytesRead < buffer.length) {
          signal?.throwIfAborted()
          const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
          if (chunk.bytesRead === 0) break
          bytesRead += chunk.bytesRead
        }
        signal?.throwIfAborted()

        const finalInfo = await handle.stat({ bigint: true })
        if (!hasPrivateStoreIdentity(finalInfo) || !sameIdentity(opened, finalInfo)) {
          return { reason: 'marker-untrusted', at: null }
        }
        if (bytesRead > MAX_DEGRADED_MARKER_BYTES
          || finalInfo.size > BigInt(MAX_DEGRADED_MARKER_BYTES)
          || finalInfo.size !== BigInt(bytesRead)) {
          return { reason: 'marker-invalid', at: null }
        }
        signal?.throwIfAborted()
        text = buffer.subarray(0, bytesRead).toString('utf8')
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return markerFound ? { reason: 'marker-untrusted', at: null } : null
      if (error?.name === 'AbortError') throw error
      if (error?.code === 'ELOOP') return { reason: 'marker-untrusted', at: null }
      return { reason: 'marker-unreadable', at: null }
    }
    signal?.throwIfAborted()
    try {
      const parsed = JSON.parse(text)
      return isDegradedMarker(parsed) ? parsed : { reason: 'marker-invalid', at: null }
    } catch {
      return { reason: 'marker-invalid', at: null }
    }
  }
}
