import { cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const root = path.resolve(import.meta.dirname, '..')
const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const readme = readFileSync(path.join(root, 'README.md'), 'utf8')
const russianSection = '\n---\n\n# dsh-subagent-audit — плагин аудита'
const splitAt = readme.indexOf(russianSection)
if (splitAt < 0) throw new Error('README.md must contain English and Russian sections separated by a horizontal rule')
const englishReadme = readme
  .slice(0, splitAt)
  .replace(/^> See Russian README below\.\s*\n+/mu, '')
  .trimEnd() + '\n'

const staging = mkdtempSync(path.join(os.tmpdir(), 'dsh-subagent-audit-npm-'))
try {
  const copy = (relative) => {
    if (relative === 'README.md' || relative === '.') return
    const source = path.join(root, relative)
    const target = path.join(staging, relative)
    if (statSync(source).isDirectory()) cpSync(source, target, { recursive: true })
    else {
      mkdirSync(path.dirname(target), { recursive: true })
      cpSync(source, target)
    }
  }

  for (const file of ['package.json', 'LICENSE', ...packageJson.files]) {
    for (const relative of globSync(file, { cwd: root })) copy(relative)
  }
  writeFileSync(path.join(staging, 'README.md'), englishReadme)

  const result = spawnSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['publish', ...process.argv.slice(2)],
    { cwd: staging, stdio: 'inherit' },
  )
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(staging, { recursive: true, force: true })
}
