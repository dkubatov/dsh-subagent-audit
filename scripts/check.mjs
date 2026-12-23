import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const root = path.resolve(import.meta.dirname, '..')
const files = [
  path.join(root, 'index.js'),
  ...list(path.join(root, 'lib')),
  ...list(path.join(root, 'tests')),
  ...list(path.join(root, 'scripts')),
  ...list(path.join(root, 'tools')),
]

for (const file of files) {
  if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' })
}
console.log(`checked ${files.filter(file => file.endsWith('.js') || file.endsWith('.mjs')).length} files`)

/** @param {string} directory @returns {string[]} */
function list(directory) {
  const entries = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) entries.push(...list(full))
    else entries.push(full)
  }
  return entries
}
