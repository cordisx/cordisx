import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { publishFileExclusive } from '../launcher/exclusive-file-publish.js'
import { resolveClient } from './terminal-client-check.js'

const MAX_SHELL_OUTPUT = 1024 * 1024
const SHELL_TIMEOUT_MS = 10_000
const ignoredShellVariables = new Set([
  'ANTIGRAVITY_RESOLVING_ENVIRONMENT',
  'DISABLE_AUTO_UPDATE',
  'ZSH_TMUX_AUTOSTARTED',
  'ZSH_TMUX_AUTOSTART',
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
  'PS1',
  'PS2',
  'PROMPT_COMMAND',
  'TERM',
  'COLUMNS',
  'LINES',
  'SSH_CLIENT',
])

function parseEnvironment(output: Buffer, marker: Buffer): NodeJS.ProcessEnv | undefined {
  const start = output.indexOf(marker)
  const end = start < 0 ? -1 : output.indexOf(marker, start + marker.length)
  if (end < 0) return undefined
  const result: NodeJS.ProcessEnv = {}
  for (const record of output.subarray(start + marker.length, end).toString('utf8').split('\0')) {
    const at = record.indexOf('=')
    if (at <= 0) continue
    const name = record.slice(0, at)
    if (!ignoredShellVariables.has(name)) result[name] = record.slice(at + 1)
  }
  return result
}

/** Read the same login environment that the App normally imports, without logging it. */
export async function readAgyDesktopLoginEnvironment(
  shell: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv | undefined> {
  const marker = `CORDISX_AGY_ENV_${randomUUID().replaceAll('-', '')}`
  const markerBytes = Buffer.from(marker)
  const command = `/usr/bin/printf '${marker}'; /usr/bin/env -0; /usr/bin/printf '${marker}'; exit`
  const stdinShell = ['csh', 'tcsh'].includes(path.basename(shell))
  return await new Promise(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(shell, stdinShell ? ['-l'] : ['-ilc', command], {
        cwd,
        env: {
          ...env,
          ANTIGRAVITY_RESOLVING_ENVIRONMENT: '1',
          DISABLE_AUTO_UPDATE: 'true',
          ZSH_TMUX_AUTOSTARTED: 'true',
          ZSH_TMUX_AUTOSTART: 'false',
        },
        detached: true,
        stdio: [stdinShell ? 'pipe' : 'ignore', 'pipe', 'ignore'],
      })
    } catch {
      resolve(undefined)
      return
    }
    let output = Buffer.alloc(0)
    let done = false
    const finish = (result: NodeJS.ProcessEnv | undefined, terminate = false) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (terminate && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch { /* Already exited. */ }
        const pid = child.pid
        const killTimer = setTimeout(() => {
          if (child.exitCode !== null || child.signalCode !== null) return
          try {
            process.kill(-pid, 'SIGKILL')
          } catch { /* Already exited. */ }
        }, 1_000)
        killTimer.unref()
      }
      child.stdout?.destroy()
      child.unref()
      resolve(result)
    }
    const timer = setTimeout(() => finish(undefined, true), SHELL_TIMEOUT_MS)
    child.stdin?.on('error', () => {})
    child.stdin?.end(`${command}\n`)
    child.stdout?.on('data', (chunk: Buffer) => {
      output = Buffer.concat([output, chunk])
      if (output.length > MAX_SHELL_OUTPUT) return finish(undefined, true)
      const result = parseEnvironment(output, markerBytes)
      if (result !== undefined) finish(result)
    })
    child.on('error', () => finish(undefined))
    child.on('close', () => finish(undefined))
  })
}

/** Keep the non-secret shell shim available for the lifetime of a detached App. */
async function stageShellShim(home: string): Promise<string> {
  const source = fileURLToPath(new URL('../../assets/launcher/agy-desktop-shell.sh', import.meta.url))
  const bytes = await readFile(source)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const directory = path.join(home, 'runtime', 'agy-desktop-shell')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const directoryInfo = await lstat(directory)
  if (
    !directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || (directoryInfo.mode & 0o077) !== 0
    || typeof process.getuid === 'function' && directoryInfo.uid !== process.getuid()
  ) throw new Error('Invalid Antigravity shell directory')
  const target = path.join(directory, `${digest}.sh`)
  const temporary = path.join(directory, `.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o700 })
    await chmod(temporary, 0o700)
    try {
      await publishFileExclusive(temporary, target, 0o700)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  } finally {
    await unlink(temporary).catch(() => {})
  }
  const info = await lstat(target)
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || (info.mode & 0o100) === 0) {
    throw new Error('Invalid Antigravity shell shim')
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error('Invalid Antigravity shell owner')
  }
  if (!bytes.equals(await readFile(target))) {
    throw new Error('Antigravity shell shim does not match its expected contents')
  }
  return target
}

/** Preserve the user's login environment while preventing it from replacing the selected gateway. */
export async function prepareAgyDesktopShell(
  env: NodeJS.ProcessEnv,
  cwd: string,
  home: string,
): Promise<NodeJS.ProcessEnv> {
  if (process.platform === 'win32') return env
  let requestedShell = env.SHELL
  if (!requestedShell) {
    try {
      requestedShell = os.userInfo().shell ?? undefined
    } catch { /* Use the platform shell below. */ }
  }
  const shell = await resolveClient(requestedShell ?? '/bin/sh', cwd, env) ?? '/bin/sh'
  await access(shell, constants.X_OK)
  const login = await readAgyDesktopLoginEnvironment(shell, cwd, env)
  const merged: NodeJS.ProcessEnv = { ...env, ...login }
  for (const name of Object.keys(merged)) {
    if (name.startsWith('AGY_LLM_GATEWAY_') || name === 'GOOGLE_GEMINI_BASE_URL' || name === 'GEMINI_API_KEY') {
      delete merged[name]
    }
  }
  for (
    const name of [
      'AGY_LLM_GATEWAY_URL',
      'AGY_LLM_GATEWAY_API_KEY',
      'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
      'AGY_LLM_GATEWAY_MODELS',
      'AGY_LLM_GATEWAY_CA_CERT',
      'SSL_CERT_FILE',
      'NODE_EXTRA_CA_CERTS',
      'ANTIGRAVITY_GEMINI_DIR',
    ]
  ) {
    if (env[name] !== undefined) merged[name] = env[name]
  }
  for (const proxyBypassKey of ['NO_PROXY', 'no_proxy'] as const) {
    if (env[proxyBypassKey] !== undefined) {
      const combined = [merged[proxyBypassKey] ?? '', env[proxyBypassKey]!]
        .flatMap(raw => raw.split(','))
        .map(item => item.trim())
        .filter(Boolean)
      const deduped: string[] = []
      const seen = new Set<string>()
      for (const host of combined) {
        const lower = host.toLowerCase()
        if (!seen.has(lower)) {
          seen.add(lower)
          deduped.push(host)
        }
      }
      merged[proxyBypassKey] = deduped.join(',')
    }
  }
  const originalShell = login?.SHELL || shell
  if (/[\r\n\0]/u.test(originalShell)) throw new Error('Invalid Antigravity login shell path')
  merged.CORDISX_AGY_ORIGINAL_SHELL = originalShell
  merged.SHELL = await stageShellShim(home)
  return merged
}
