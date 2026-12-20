import { execFile } from 'node:child_process'
import { access, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tscBin = path.join(repositoryRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')

async function exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function runCommand(file, args, cwd) {
  const result = await execute(file, args, {
    cwd,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
}

const cordisxReady = await exists(path.join(repositoryRoot, 'packages/cli/dist/src/cli.js'))
if (!cordisxReady) {
  await runCommand('npm', ['run', 'typecheck'], repositoryRoot)
} else {
  const packagesDir = path.join(repositoryRoot, 'packages')
  const entries = (await readdir(packagesDir, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right, 'en'))

  const targets = []
  for (const name of entries) {
    const dir = path.join(packagesDir, name)
    if (await exists(path.join(dir, 'tsconfig.json'))) {
      targets.push({ name, dir })
    }
  }

  const concurrency = 4
  let cursor = 0
  async function worker() {
    while (cursor < targets.length) {
      const target = targets[cursor++]
      await runCommand(tscBin, ['-p', 'tsconfig.json', '--noEmit'], target.dir)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()))
}
