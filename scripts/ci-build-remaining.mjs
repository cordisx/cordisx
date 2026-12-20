import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function exists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function runNpm(args) {
  const result = await execute('npm', args, {
    cwd: repositoryRoot,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
}

const cordisxReady = await exists(path.join(repositoryRoot, 'packages/cli/dist/src/cli.js'))
if (!cordisxReady) {
  // Fallback when invoked outside a prior `npm ci` prepare step.
  await runNpm(['run', 'build'])
} else {
  // `npm ci` already ran `npm run build --workspace=cordisx` (which builds
  // codex-adapter, channel-runtime, schemastery-ui, plugin-auth-*, and plugin-browser-cdp).
  // Build only the remaining independent workspaces in parallel.
  await Promise.all([
    runNpm(['run', 'build:local', '--workspace=@cordisx/agent-trace-showcase']),
    runNpm(['run', 'build', '--workspace=create-cordisx-plugin']),
    runNpm(['run', 'build', '--workspace=@cordisx/plugin-desktop-cua']),
    runNpm(['run', 'build', '--workspace=@cordisx/plugin-mobile-adb']),
  ])
}
