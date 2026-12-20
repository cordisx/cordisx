import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(cliRoot, '../..')
const tscBin = path.join(repoRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
const typecheckOnly = process.argv.includes('--typecheck')

async function run(file, args, cwd = cliRoot) {
  const result = await execute(file, args, {
    cwd,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
}

const stage1Workspaces = [
  '@cordisx/codex-adapter',
  '@cordisx/channel-runtime',
  '@cordisx/schemastery-ui',
  '@cordisx/plugin-auth-feishu',
  '@cordisx/plugin-auth-github',
  '@cordisx/plugin-auth-google',
  '@cordisx/plugin-auth-oidc',
]

await Promise.all(stage1Workspaces.map(workspace => run('npm', ['run', 'build', `--workspace=${workspace}`], repoRoot)))
await run(process.execPath, ['scripts/prepare-bundled-schemastery-ui.mjs'])

if (typecheckOnly) {
  await run(tscBin, ['-p', 'tsconfig.json', '--noEmit'])
} else {
  await run(tscBin, ['-p', 'tsconfig.json'])

  const paneAndAssets = (async () => {
    await run('npm', ['run', 'build', '--workspace=@cordisx/plugin-browser-cdp'], repoRoot)
    await run(process.execPath, ['scripts/copy-assets.mjs'])
  })()

  await Promise.all([
    paneAndAssets,
    run(process.execPath, ['scripts/build-manager-styles.mjs']),
    run(process.execPath, ['scripts/build-manager-shell.mjs']),
    run(process.execPath, ['scripts/build-manager-standalone.mjs']),
    run(process.execPath, ['scripts/build-shortcut-helper.mjs']),
  ])
}
