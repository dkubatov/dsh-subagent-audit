/** Real temporary workspace shared by tests that need canonical cwd paths. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = mkdtempSync(path.join(os.tmpdir(), 'subagent-audit-ws-'))

/** Canonical caller workspace. */
export const work = path.join(root, 'work')
/** Subfolder of the caller workspace. */
export const sub = path.join(work, 'packages', 'app')
/** Sibling directory outside the caller workspace. */
export const sibling = path.join(root, 'sibling')
/** Another existing directory outside the caller workspace. */
export const outside = path.join(root, 'outside')

mkdirSync(work)
mkdirSync(sub, { recursive: true })
mkdirSync(sibling)
mkdirSync(outside)

process.on('exit', () => {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    // Best-effort test cleanup.
  }
})
