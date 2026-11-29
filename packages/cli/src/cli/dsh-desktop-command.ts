import { spawn } from 'node:child_process'
import { access, constants, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CordisXLaunchInvocation, CordisXManagedInvocation, CordisXRunInvocation } from './parse.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { resolveClient } from './terminal-client-check.js'

export interface DshDesktopProcess {
  resolve(explicit: string | undefined, cwd: string, env: NodeJS.ProcessEnv): Promise<string>
  launch(executable: string, cwd: string, env: NodeJS.ProcessEnv, foreground: boolean): Promise<number>
}

const desktopProcess: DshDesktopProcess = {
  async resolve(explicit, cwd, env) {
    const candidates = explicit ? [explicit] : process.platform === 'darwin'
      ? [
        '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
        path.join(env.HOME ?? os.homedir(), 'Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'),
      ]
      : process.platform === 'win32' && env.LOCALAPPDATA
      ? [path.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')]
      : []
    for (const candidate of candidates) {
      const resolved = await resolveClient(candidate, cwd, env)
      if (!resolved) continue
      try {
        await access(resolved, constants.X_OK)
        return await realpath(resolved)
      } catch { /* Try another installed App. */ }
    }
    throw new Error(
      'DeepSeek Harness Desktop was not found; install it from https://www.deepseek.com/en/download/ '
        + 'or pass --executable with its executable path',
    )
  },
  async launch(executable, cwd, env, foreground) {
    const child = spawn(executable, [], {
      cwd,
      env,
      shell: false,
      detached: !foreground,
      stdio: foreground ? 'inherit' : 'ignore',
    })
    const pid = await new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('spawn', () => child.pid ? resolve(child.pid) : reject(new Error('DSH Desktop exposed no pid')))
    })
    if (foreground) {
      const code = await new Promise<number | null>(resolve => child.once('exit', resolve))
      if (code !== 0) throw new Error('DeepSeek Harness Desktop exited unsuccessfully')
    } else child.unref()
    return pid
  },
}

/** Desktop owns its provider catalog and single-instance lifecycle. */
export async function runDshDesktopCommand(
  invocation: CordisXLaunchInvocation | CordisXRunInvocation | CordisXManagedInvocation,
  runtime: CordisXCliRuntime,
): Promise<void> {
  if (invocation.action !== 'start' && invocation.action !== 'run' && invocation.action !== 'launch') {
    throw new Error('DeepSeek Harness Desktop supports start and run; manage its lifecycle in the App')
  }
  const options = invocation.options
  if (
    invocation.profile || invocation.dataMode || invocation.hostArgs.length || options.attach || options.system
    || options.profileDir || options.debugPort !== undefined || options.onlineDevtools || options.provider
    || options.service || options.model || options.workScopeGuard || options.json
    || 'createShortcut' in invocation && invocation.createShortcut
    || 'recoverStartup' in invocation && invocation.recoverStartup
  ) throw new Error('DeepSeek Harness Desktop manages its own providers; this launch option is unavailable')
  const env = runtime.env ?? process.env
  const desktop = runtime.internalDshDesktop ?? desktopProcess
  const executable = await desktop.resolve(options.executable, runtime.cwd ?? process.cwd(), env)
  if (options.dryRun) return (runtime.stdout ?? console.log)('[cordisx] DeepSeek Harness Desktop is ready to launch')
  // The official App handles a second launch by showing its existing window.
  const pid = await desktop.launch(
    executable,
    runtime.homedir ?? env.HOME ?? os.homedir(),
    env,
    invocation.action === 'run',
  )
  ;(runtime.stdout ?? console.log)(
    `[cordisx] requested DeepSeek Harness Desktop (pid ${pid}); choose a provider in the App`,
  )
}
