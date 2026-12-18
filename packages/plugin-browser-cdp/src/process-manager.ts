import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BrowserLaunchConfig } from './types.js'
import type { BrowserPolicyLike } from './rbac.js'
import {
  buildManagedChromeSpawnSpec,
  type SpawnCommandSpec,
  validateAndSanitizeLaunchConfig,
} from './launch-sanitizer.js'
import { CORDISX_WEBRTC_EXTENSION_ID, resolveBundledWebRtcExtensionDir } from './webrtc-companion.js'

const DEVTOOLS_LISTENING_PATTERN = /DevTools listening on (wss?:\/\/[^\s]+)/u

export interface ManagedBrowserInstance {
  readonly instanceId: string
  readonly pid: number | undefined
  readonly wsUrl: string
  readonly userDataDir: string
  readonly temporaryUserDataDir: boolean
  readonly runAsUser?: string | undefined
  readonly webrtcExtensionDir?: string | undefined
  readonly startedAt: string
  readonly process: ChildProcess
}

export type SpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv
    readonly stdio: ['ignore', 'pipe', 'pipe']
    readonly shell: false
  },
) => ChildProcess

export interface ManagedBrowserProcessManagerOptions {
  readonly baseDataDir?: string | undefined
  readonly startupTimeoutMs?: number | undefined
  readonly spawnFn?: SpawnProcessFn | undefined
  readonly resolveExecutableFn?: ((preferred?: string) => string | undefined) | undefined
  readonly resolveWebRtcExtensionDirFn?: (() => string | undefined) | undefined
  readonly sudoPath?: string | undefined
}

const DEFAULT_MAC_EXECUTABLES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
] as const

const DEFAULT_LINUX_EXECUTABLES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
  '/usr/bin/brave-browser',
] as const

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveChromeExecutable(
  preferredPath?: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (preferredPath) {
    return isExecutableFile(preferredPath) ? preferredPath : undefined
  }
  const candidates = platform === 'darwin' ? DEFAULT_MAC_EXECUTABLES : DEFAULT_LINUX_EXECUTABLES
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

/**
 * Mode 2: Spawns and tracks isolated Chrome/Chromium processes with
 * `--remote-debugging-port=0`, isolated `--user-data-dir`, sanitized CLI args,
 * and RBAC-gated optional `runAsUser` / custom `executablePath`.
 */
export class ManagedBrowserProcessManager {
  private readonly baseDataDir: string
  private readonly startupTimeoutMs: number
  private readonly spawnFn: SpawnProcessFn
  private readonly resolveExecutableFn: (preferred?: string) => string | undefined
  private readonly resolveWebRtcExtensionDirFn: () => string | undefined
  private readonly sudoPath: string
  private readonly instances = new Map<string, ManagedBrowserInstance>()

  constructor(options: ManagedBrowserProcessManagerOptions = {}) {
    this.baseDataDir = options.baseDataDir ?? path.join(os.tmpdir(), 'cordisx-browser-cdp-profiles')
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000
    this.spawnFn = options.spawnFn
      ?? ((command, args, opts) => spawn(command, [...args], opts))
    this.resolveExecutableFn = options.resolveExecutableFn ?? (preferred => resolveChromeExecutable(preferred))
    this.resolveWebRtcExtensionDirFn = options.resolveWebRtcExtensionDirFn ?? (() => resolveBundledWebRtcExtensionDir())
    this.sudoPath = options.sudoPath ?? 'sudo'
  }

  listInstances(): readonly ManagedBrowserInstance[] {
    return [...this.instances.values()]
  }

  getInstance(instanceId: string): ManagedBrowserInstance | undefined {
    return this.instances.get(instanceId)
  }

  /**
   * Validate launch config under caller RBAC, build a shell-free spawn spec,
   * spawn Chrome, and wait for `DevTools listening on ws://...` on stderr.
   */
  async launch(input: {
    readonly launchConfig?: BrowserLaunchConfig | undefined
    readonly policy: BrowserPolicyLike
    readonly instanceId?: string | undefined
  }): Promise<{ readonly instance: ManagedBrowserInstance; readonly spawnSpec: SpawnCommandSpec }> {
    const validated = validateAndSanitizeLaunchConfig(input.launchConfig, input.policy)
    if (!validated.ok) {
      const forbidden = validated.issues.some(issue => issue.code === 'PRIVILEGED_OPTION_FORBIDDEN')
      const message = validated.issues.map(issue => issue.message).join(' ')
      const error = new Error(message) as Error & { code: string }
      error.code = forbidden ? 'PRIVILEGED_OPTION_FORBIDDEN' : 'INVALID_LAUNCH_CONFIG'
      throw error
    }

    const resolvedExecutable = this.resolveExecutableFn(validated.config.executablePath)
    if (!resolvedExecutable) {
      const error = new Error('No runnable Chrome/Chromium executable found on host.') as Error & { code: string }
      error.code = 'CHROME_EXECUTABLE_NOT_FOUND'
      throw error
    }

    const instanceId = input.instanceId ?? `managed-${randomUUID().slice(0, 12)}`
    const temporaryUserDataDir = !validated.config.userDataDir
    const isolatedUserDataDir = validated.config.userDataDir ?? path.join(this.baseDataDir, instanceId)
    await mkdir(isolatedUserDataDir, { recursive: true })

    const webrtcExtensionDir = this.resolveWebRtcExtensionDirFn()

    const spawnSpec = buildManagedChromeSpawnSpec({
      resolvedExecutable,
      isolatedUserDataDir,
      sanitized: validated.config,
      sudoPath: this.sudoPath,
      webrtcExtensionId: webrtcExtensionDir ? CORDISX_WEBRTC_EXTENSION_ID : undefined,
    })

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...spawnSpec.env,
    }

    const child = this.spawnFn(spawnSpec.command, spawnSpec.args, {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })

    const wsUrl = await this.waitForDevToolsUrl(child, this.startupTimeoutMs).catch(async err => {
      await this.terminateProcess(child)
      if (temporaryUserDataDir) {
        await rm(isolatedUserDataDir, { recursive: true, force: true }).catch(() => {})
      }
      throw err
    })

    const instance: ManagedBrowserInstance = {
      instanceId,
      pid: child.pid,
      wsUrl,
      userDataDir: isolatedUserDataDir,
      temporaryUserDataDir,
      runAsUser: spawnSpec.runAsUser,
      ...(webrtcExtensionDir ? { webrtcExtensionDir } : {}),
      startedAt: new Date().toISOString(),
      process: child,
    }
    this.instances.set(instanceId, instance)

    child.once('exit', () => {
      const current = this.instances.get(instanceId)
      if (current === instance) {
        this.instances.delete(instanceId)
        if (temporaryUserDataDir) {
          void rm(isolatedUserDataDir, { recursive: true, force: true }).catch(() => {})
        }
      }
    })

    return { instance, spawnSpec }
  }

  private waitForDevToolsUrl(child: ChildProcess, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let settled = false
      let stderrTail = ''

      const cleanup = () => {
        clearTimeout(timer)
        child.stderr?.off('data', onData)
        child.off('error', onError)
        child.off('exit', onExit)
      }

      const fail = (error: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }

      const succeed = (wsUrl: string) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(wsUrl)
      }

      const onData = (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stderrTail = (stderrTail + text).slice(-4096)
        const match = DEVTOOLS_LISTENING_PATTERN.exec(stderrTail)
        if (match?.[1]) {
          succeed(match[1])
        }
      }

      const onError = (err: Error) => fail(err)
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        fail(
          new Error(
            `Managed Chrome exited before DevTools became ready (code=${String(code)}, signal=${
              String(signal)
            }): ${stderrTail.trim()}`,
          ),
        )
      }

      const timer = setTimeout(() => {
        fail(new Error(`Timed out after ${timeoutMs}ms waiting for Chrome DevTools listening URL.`))
      }, timeoutMs)

      child.stderr?.on('data', onData)
      child.once('error', onError)
      child.once('exit', onExit)
    })
  }

  private async terminateProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) return
    await new Promise<void>(resolve => {
      const forceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch { /* ignore already dead process */ }
        resolve()
      }, 3000)

      child.once('exit', () => {
        clearTimeout(forceTimer)
        resolve()
      })

      try {
        child.kill('SIGTERM')
      } catch {
        clearTimeout(forceTimer)
        resolve()
      }
    })
  }

  async stop(instanceId: string): Promise<boolean> {
    const instance = this.instances.get(instanceId)
    if (!instance) return false
    this.instances.delete(instanceId)
    await this.terminateProcess(instance.process)
    if (instance.temporaryUserDataDir) {
      await rm(instance.userDataDir, { recursive: true, force: true }).catch(() => {})
    }
    return true
  }

  async stopAll(): Promise<void> {
    const ids = [...this.instances.keys()]
    await Promise.all(ids.map(id => this.stop(id)))
  }
}
