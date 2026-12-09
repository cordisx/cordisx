import { execFile, spawn } from 'node:child_process'
import { access, constants, readFile, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { loadHomeConfig, resolveHomeConfigPath } from '../config/home-config.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import {
  agyProfileRoot,
  assertAgyAppArchiveContract,
  runManagedAgyProfileCommand,
  supportsAgyAppGatewayVersion,
  supportsAgyAppShellCaptureContract,
} from '../launcher/agy-profile-lifecycle.js'
import { modelsForApp, servicesForApp } from '../launcher/model-service-projection.js'
import { selectRuntimeServiceProtocol } from '../launcher/model-service-runtime-protocol.js'
import { prepareAgyDesktopShell } from './agy-desktop-shell.js'
import type { CordisXLaunchInvocation, CordisXManagedInvocation, CordisXRunInvocation } from './parse.js'
import type { CordisXCliRuntime } from './run-runtime.js'
import { assertAgyGatewayPolicy } from './terminal-agy-policy.js'
import { resolveClient } from './terminal-client-check.js'
import { agyGatewayRoot } from './terminal-shared-service.js'

export { supportsAgyAppGatewayVersion, supportsAgyAppShellCaptureContract }

export interface AgyDesktopProcess {
  resolve(explicit: string | undefined, cwd: string, env: NodeJS.ProcessEnv): Promise<string>
  assertGatewayVersion(executable: string): Promise<void>
  running(executable: string): Promise<boolean>
  launch(executable: string, cwd: string, env: NodeJS.ProcessEnv, foreground: boolean): Promise<number>
}

const desktopProcess: AgyDesktopProcess = {
  async resolve(explicit, cwd, env) {
    const candidates = explicit ? [explicit] : process.platform === 'darwin'
      ? [
        '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
        path.join(env.HOME ?? os.homedir(), 'Applications/Antigravity.app/Contents/MacOS/Antigravity'),
        'antigravity',
      ]
      : ['antigravity']
    for (const candidate of candidates) {
      const resolved = await resolveClient(candidate, cwd, env)
      if (!resolved) continue
      try {
        await access(resolved, constants.X_OK)
        return await realpath(resolved)
      } catch { /* Try the next installed App. */ }
    }
    throw new Error('Antigravity App was not found; install it or pass --executable with its executable path')
  },
  async assertGatewayVersion(executable) {
    await assertAgyAppArchiveContract(executable, false)
  },
  async running(executable) {
    try {
      if (process.platform === 'win32') {
        const result = await promisify(execFile)('tasklist.exe', [
          '/FI',
          'IMAGENAME eq Antigravity.exe',
          '/FO',
          'CSV',
          '/NH',
        ])
        return /^"Antigravity\.exe",/imu.test(result.stdout)
      }
      const result = await promisify(execFile)('/bin/ps', ['-ww', '-ax', '-o', 'comm='], { maxBuffer: 8 * 1024 * 1024 })
      return result.stdout.split('\n').some(line => {
        const command = line.trim()
        return command === executable || command.endsWith('/Antigravity.app/Contents/MacOS/Antigravity')
          || (process.platform === 'linux' && path.basename(command).toLowerCase() === 'antigravity')
      })
    } catch {
      throw new Error('Cannot verify whether Antigravity App is already running; no App was started')
    }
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
      child.once('spawn', () => (child.pid ? resolve(child.pid) : reject(new Error('Antigravity exposed no pid'))))
    })
    if (foreground) {
      const code = await new Promise<number | null>(resolve => child.once('exit', resolve))
      if (code !== 0) throw new Error('Antigravity App exited unsuccessfully')
    } else child.unref()
    return pid
  },
}

/** Direct single-shot foreground/legacy launch (`cordisx run agy -s <service>`). */
async function runLegacyDirectAgyDesktop(
  invocation: CordisXLaunchInvocation | CordisXRunInvocation | CordisXManagedInvocation,
  runtime: CordisXCliRuntime,
): Promise<void> {
  const options = invocation.options
  if (options.model !== undefined) {
    throw new Error('Antigravity App direct single-service launch selects its model in the App')
  }
  if (
    invocation.profile || invocation.dataMode || invocation.hostArgs.length || options.attach || options.system
    || options.profileDir || options.debugPort !== undefined || options.onlineDevtools || options.provider
    || options.workScopeGuard || options.json || ('createShortcut' in invocation && invocation.createShortcut)
    || ('recoverStartup' in invocation && invocation.recoverStartup)
  ) throw new Error('Unsupported Antigravity App direct launch option')
  const cwd = runtime.cwd ?? process.cwd(), base = runtime.env ?? process.env
  let env: NodeJS.ProcessEnv = { ...base }
  let configHome: string | undefined
  if (options.service) {
    const configPath = resolveHomeConfigPath({ env, ...(runtime.homedir ? { homedir: runtime.homedir } : {}) })
    configHome = path.dirname(configPath)
    const config = await loadHomeConfig(configPath)
    const service = servicesForApp(config.providers, 'agy').find(item => item.id === options.service)
    if (!service) throw new Error('Antigravity App requires an enabled compatible shared model service')
    const protocol = selectRuntimeServiceProtocol(service, 'agy-cli', '')
    if (protocol !== 'google-generative-ai' && protocol !== 'openai-completions') {
      throw new Error('Invalid gateway protocol')
    }
    env = { ...mergeHomeEnvironment(env, config.environmentVariables) }
    const key = env[service.apiKeyEnv]
    if (!key) throw new Error(`Service ${service.id} requires configured environment variable ${service.apiKeyEnv}`)
    const url = agyGatewayRoot(service.baseUrl, protocol)
    if (new URL(url).protocol !== 'https:') throw new Error('Antigravity App requires an HTTPS gateway')
    const models = modelsForApp(service, 'agy')
    if (models.some(model => model.includes(','))) {
      throw new Error('Antigravity gateway model IDs cannot contain commas')
    }
    await (runtime.internalAgyGatewayPolicy ?? assertAgyGatewayPolicy)({
      platform: process.platform,
      homeDir: runtime.homedir ?? env.HOME ?? os.homedir(),
      env,
    })
    for (const name of Object.keys(env)) {
      if (name.startsWith('AGY_LLM_GATEWAY_') || name === 'GOOGLE_GEMINI_BASE_URL' || name === 'GEMINI_API_KEY') {
        delete env[name]
      }
    }
    env.AGY_LLM_GATEWAY_URL = url
    env.AGY_LLM_GATEWAY_API_KEY = key
    env.AGY_LLM_GATEWAY_WIRE_PROTOCOL = protocol === 'google-generative-ai' ? 'genai' : 'openai'
    if (models.length) env.AGY_LLM_GATEWAY_MODELS = models.join(',')
  }
  const desktop = runtime.internalAgyDesktop ?? desktopProcess
  const executable = await desktop.resolve(options.executable, cwd, env)
  if (options.service) await desktop.assertGatewayVersion(executable)
  if (options.dryRun) return (runtime.stdout ?? console.log)('[cordisx] Antigravity App launch configuration is ready')
  if (await desktop.running(executable)) {
    throw new Error('Antigravity App is already running; quit it before launching with a selected service')
  }
  if (configHome !== undefined) env = await prepareAgyDesktopShell(env, cwd, configHome)
  const pid = await desktop.launch(executable, cwd, env, invocation.action === 'run')
  ;(runtime.stdout ?? console.log)(`[cordisx] launched Antigravity App (pid ${pid}); choose a model in the App`)
}

export async function runAgyDesktopCommand(
  invocation: CordisXLaunchInvocation | CordisXRunInvocation | CordisXManagedInvocation,
  runtime: CordisXCliRuntime,
): Promise<void> {
  const options = invocation.options
  if (options.attach || options.system || options.onlineDevtools || options.provider || options.workScopeGuard) {
    throw new Error('Unsupported Antigravity App launch option')
  }
  if ('createShortcut' in invocation && invocation.createShortcut) {
    throw new Error('Antigravity App does not support --create-shortcut')
  }

  if (invocation.action === 'logs') {
    const configPath = resolveHomeConfigPath({
      env: runtime.env ?? process.env,
      ...(runtime.homedir === undefined ? {} : { homedir: runtime.homedir }),
    })
    const logPath = path.join(
      agyProfileRoot(path.dirname(configPath), invocation.profile ?? 'default'),
      'supervisor.log',
    )
    const contents = await readFile(logPath, 'utf8').catch(() => '')
    ;(runtime.stdout ?? console.log)(options.json ? JSON.stringify({ logs: contents }) : contents)
    return
  }

  // Keep `cordisx run agy -s <service>` and legacy `internalAgyDesktop` unit-test mock backwards-compatible.
  const useLegacyDirect = invocation.action === 'run'
    || invocation.action === 'launch'
    || (
      invocation.action === 'start'
      && runtime.internalAgyDesktop !== undefined
      && invocation.profile === undefined
      && invocation.dataMode === undefined
      && options.debugPort === undefined
      && !options.json
    )

  if (useLegacyDirect) {
    await runLegacyDirectAgyDesktop(invocation, runtime)
    return
  }

  if (!['start', 'stop', 'restart', 'status'].includes(invocation.action)) {
    throw new Error(`Unsupported Antigravity App action: ${invocation.action}`)
  }

  await runManagedAgyProfileCommand(
    {
      action: invocation.action as 'start' | 'stop' | 'restart' | 'status',
      ...(invocation.profile === undefined ? {} : { profile: invocation.profile }),
      ...(invocation.dataMode === undefined ? {} : { dataMode: invocation.dataMode }),
      options: {
        ...(options.executable === undefined ? {} : { executable: options.executable }),
        ...(options.debugPort === undefined ? {} : { debugPort: options.debugPort }),
        ...(options.profileDir === undefined ? {} : { profileDir: options.profileDir }),
        ...(options.service === undefined ? {} : { service: options.service }),
        ...(options.model === undefined ? {} : { model: options.model }),
        dryRun: options.dryRun,
        json: options.json,
      },
      hostArgs: invocation.hostArgs,
    },
    runtime,
  )
}
