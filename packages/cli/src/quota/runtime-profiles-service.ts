import { type ChildProcess, spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createDefaultHomeConfig,
  type HomeConfig,
  loadHomeConfig,
  updateHomeConfigAtomic,
} from '../config/home-config.js'
import { readCodexAuthMetadata, resolveCodexProfileHome } from './runtime-quota-probes.js'
import type { QuotaService } from './service.js'
import type {
  QuotaEntry,
  QuotaRuntimeId,
  RuntimeProfileDataMode,
  RuntimeProfileLoginJob,
  RuntimeProfileSummary,
} from './types.js'
import { sanitizeQuotaError } from './types.js'

const PROFILE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const LOGIN_TIMEOUT_MS = 5 * 60_000
const LOGIN_CLEANUP_MS = 10 * 60_000

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const URL_RE = /https?:\/\/[^\s"'<>]+/i
const DEVICE_CODE_RE = /\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})\b/

export type RuntimeProfileErrorCode =
  | 'INVALID_RUNTIME'
  | 'INVALID_PROFILE_ID'
  | 'INVALID_DISPLAY_NAME'
  | 'INVALID_DATA_MODE'
  | 'DUPLICATE_PROFILE'
  | 'PROFILE_NOT_FOUND'
  | 'CANNOT_DELETE_DEFAULT'
  | 'UNSUPPORTED_RUNTIME'

export class RuntimeProfileError extends Error {
  readonly code: RuntimeProfileErrorCode
  readonly status: number
  constructor(code: RuntimeProfileErrorCode, message: string, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

export interface SpawnLoginResult {
  readonly process: ChildProcess
}

export type SpawnLoginFn = (
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv },
) => SpawnLoginResult

export interface RuntimeProfilesServiceOptions {
  readonly homeDir: string
  readonly userHomeDir?: string
  readonly configPath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly quotaService?: QuotaService
  readonly spawnLogin?: SpawnLoginFn
  readonly now?: () => Date
  readonly loginTimeoutMs?: number
}

interface InternalLoginRecord {
  job: RuntimeProfileLoginJob
  child?: ChildProcess | undefined
  timeoutTimer?: NodeJS.Timeout | undefined
  cleanupTimer?: NodeJS.Timeout | undefined
}

function stripAnsi(text: string): string {
  return text.replaceAll(ANSI_ESCAPE_RE, '')
}

function parseLoginOutput(chunk: string): { readonly url?: string; readonly code?: string } {
  const clean = stripAnsi(chunk)
  const urlMatch = URL_RE.exec(clean)
  const codeMatch = DEVICE_CODE_RE.exec(clean)
  return {
    ...(urlMatch ? { url: urlMatch[0] } : {}),
    ...(codeMatch ? { code: codeMatch[1] } : {}),
  }
}

function normalizeRuntime(raw: string): QuotaRuntimeId {
  if (raw === 'codex' || raw === 'claude-code' || raw === 'agy' || raw === 'dsh') return raw
  throw new RuntimeProfileError('INVALID_RUNTIME', `Unsupported runtime: ${raw}`, 400)
}

function normalizeProfileId(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!PROFILE_SLUG_RE.test(trimmed)) {
    throw new RuntimeProfileError(
      'INVALID_PROFILE_ID',
      'Profile ID must match ^[a-z0-9][a-z0-9_-]{0,47}$',
      400,
    )
  }
  return trimmed
}

function normalizeDataMode(raw: unknown): RuntimeProfileDataMode {
  if (raw === 'shared' || raw === 'host-isolated') return raw
  throw new RuntimeProfileError('INVALID_DATA_MODE', 'dataMode must be "shared" or "host-isolated"', 400)
}

function defaultSpawnLogin(
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv },
): SpawnLoginResult {
  const child = spawn(command, [...args], {
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return { process: child }
}

export class RuntimeProfilesService {
  readonly #homeDir: string
  readonly #userHomeDir: string
  readonly #configPath: string
  readonly #env: Readonly<Record<string, string | undefined>>
  readonly #quotaService: QuotaService | undefined
  readonly #spawnLogin: SpawnLoginFn
  readonly #now: () => Date
  readonly #loginTimeoutMs: number
  readonly #loginJobs = new Map<string, InternalLoginRecord>()

  constructor(options: RuntimeProfilesServiceOptions) {
    this.#homeDir = path.resolve(options.homeDir)
    this.#userHomeDir = options.userHomeDir ?? os.homedir()
    this.#configPath = path.resolve(options.configPath ?? path.join(this.#homeDir, 'config.json'))
    this.#env = options.env ?? process.env
    this.#quotaService = options.quotaService
    this.#spawnLogin = options.spawnLogin ?? defaultSpawnLogin
    this.#now = options.now ?? (() => new Date())
    this.#loginTimeoutMs = options.loginTimeoutMs ?? LOGIN_TIMEOUT_MS
  }

  close(): void {
    for (const record of this.#loginJobs.values()) {
      if (record.timeoutTimer) clearTimeout(record.timeoutTimer)
      if (record.cleanupTimer) clearTimeout(record.cleanupTimer)
      try {
        record.child?.kill('SIGTERM')
      } catch {
        // Ignore exit races.
      }
    }
    this.#loginJobs.clear()
  }

  async #loadConfigOrDefault(): Promise<HomeConfig> {
    try {
      return await loadHomeConfig(this.#configPath)
    } catch {
      return createDefaultHomeConfig()
    }
  }

  async listProfiles(
    options: {
      readonly includeQuotas?: boolean
      readonly allowStale?: boolean
      readonly runtime?: QuotaRuntimeId | undefined
      readonly forceRefresh?: boolean | undefined
    } = {},
  ): Promise<readonly RuntimeProfileSummary[]> {
    const result = await this.listProfilesWithMeta(options)
    return result.profiles
  }

  async listProfilesWithMeta(
    options: {
      readonly includeQuotas?: boolean
      readonly allowStale?: boolean
      readonly runtime?: QuotaRuntimeId | undefined
      readonly forceRefresh?: boolean | undefined
    } = {},
  ): Promise<
    { readonly profiles: readonly RuntimeProfileSummary[]; readonly cached: boolean; readonly stale: boolean }
  > {
    const config = await this.#loadConfigOrDefault()
    const codexApp = config.apps.codex ?? {
      defaultProfile: 'default',
      profiles: {
        default: { displayName: 'Default', dataMode: 'shared' as const },
      },
    }
    const defaultProfileId = codexApp.defaultProfile || 'default'
    const profileEntries = Object.entries(codexApp.profiles)
    if (!profileEntries.some(([id]) => id === 'default')) {
      profileEntries.unshift(['default', { displayName: 'Default', dataMode: 'shared' }])
    }

    const quotaMap = new Map<string, QuotaEntry>()
    let cached = false
    let stale = false
    if (options.includeQuotas !== false && this.#quotaService) {
      const snapshot = options.runtime && options.forceRefresh
        ? await this.#quotaService.refreshRuntimeQuota(options.runtime)
        : await this.#quotaService.getSnapshot({
          ...(options.allowStale !== undefined ? { allowStale: options.allowStale } : {}),
        })
      cached = snapshot.cached
      stale = snapshot.stale === true
      for (const entry of snapshot.entries) {
        if (entry.kind === 'runtime-subscription' && entry.runtime) {
          quotaMap.set(`${entry.runtime}:${entry.profileId ?? 'default'}`, entry)
          if (entry.aliasProfileIds) {
            for (const aliasId of entry.aliasProfileIds) {
              quotaMap.set(`${entry.runtime}:${aliasId}`, {
                ...entry,
                id: `runtime:${entry.runtime}:${aliasId}`,
                profileId: aliasId,
              })
            }
          }
        }
      }
    }

    const codexSummaries = await Promise.all(
      profileEntries.map(async ([id, profile]): Promise<RuntimeProfileSummary> => {
        const codexHome = resolveCodexProfileHome(this.#homeDir, id, profile.dataMode, this.#env, this.#userHomeDir)
        const auth = await readCodexAuthMetadata(codexHome)
        const quota = quotaMap.get(`codex:${id}`)
        const accountLabel = auth.accountLabel ?? quota?.accountLabel
        const planLabel = auth.planLabel ?? quota?.planLabel
        return {
          runtime: 'codex',
          id,
          displayName: profile.displayName,
          dataMode: profile.dataMode,
          isDefault: id === defaultProfileId,
          authStatus: auth.authenticated ? 'authenticated' : 'unauthenticated',
          ...(accountLabel ? { accountLabel } : {}),
          ...(planLabel ? { planLabel } : {}),
          ...(quota ? { quota } : {}),
        }
      }),
    )

    const otherRuntimes: Array<{ runtime: QuotaRuntimeId; displayName: string }> = [
      { runtime: 'claude-code', displayName: 'Claude Code' },
      { runtime: 'agy', displayName: 'AGY' },
      { runtime: 'dsh', displayName: 'DSH' },
    ]
    const otherSummaries: RuntimeProfileSummary[] = otherRuntimes.map(({ runtime, displayName }) => {
      const quota = quotaMap.get(`${runtime}:default`)
      const authStatus = quota?.status === 'unauthenticated'
        ? 'unauthenticated'
        : quota?.status === 'ok' || quota?.status === 'warning' || quota?.status === 'exhausted'
        ? 'authenticated'
        : 'unknown'
      return {
        runtime,
        id: 'default',
        displayName,
        dataMode: 'shared',
        isDefault: true,
        authStatus,
        ...(quota?.accountLabel ? { accountLabel: quota.accountLabel } : {}),
        ...(quota?.planLabel ? { planLabel: quota.planLabel } : {}),
        ...(quota ? { quota } : {}),
      }
    })

    return {
      profiles: [...codexSummaries, ...otherSummaries],
      cached,
      stale,
    }
  }

  async createProfile(input: {
    readonly runtime?: string
    readonly id: string
    readonly displayName: string
    readonly dataMode?: unknown
  }): Promise<RuntimeProfileSummary> {
    const runtime = normalizeRuntime(input.runtime ?? 'codex')
    if (runtime !== 'codex') {
      throw new RuntimeProfileError(
        'UNSUPPORTED_RUNTIME',
        `Multi-profile registration is currently supported for codex only`,
        400,
      )
    }
    const id = normalizeProfileId(input.id)
    const displayName = input.displayName.trim()
    if (!displayName || displayName.length > 80) {
      throw new RuntimeProfileError('INVALID_DISPLAY_NAME', 'displayName must be 1–80 characters', 400)
    }
    const dataMode = normalizeDataMode(input.dataMode ?? 'host-isolated')

    await mkdir(path.dirname(this.#configPath), { recursive: true })
    if (dataMode === 'host-isolated') {
      const codexHome = resolveCodexProfileHome(this.#homeDir, id, dataMode, this.#env, this.#userHomeDir)
      await mkdir(codexHome, { recursive: true, mode: 0o700 })
    }

    await updateHomeConfigAtomic(current => {
      const codexApp = current.apps.codex ?? {
        defaultProfile: 'default',
        profiles: { default: { displayName: 'Default', dataMode: 'shared' as const } },
      }
      if (Object.hasOwn(codexApp.profiles, id)) {
        throw new RuntimeProfileError('DUPLICATE_PROFILE', `Profile "${id}" already exists`, 409)
      }
      return {
        ...current,
        apps: {
          ...current.apps,
          codex: {
            ...codexApp,
            profiles: {
              ...codexApp.profiles,
              [id]: { displayName, dataMode },
            },
          },
        },
      }
    }, this.#configPath)

    this.#quotaService?.invalidate()
    const profiles = await this.listProfiles({ includeQuotas: false })
    return profiles.find(p => p.runtime === 'codex' && p.id === id)!
  }

  async deleteProfile(runtimeRaw: string, profileIdRaw: string): Promise<void> {
    const runtime = normalizeRuntime(runtimeRaw)
    if (runtime !== 'codex') {
      throw new RuntimeProfileError('UNSUPPORTED_RUNTIME', 'Only codex profiles can be deleted', 400)
    }
    const profileId = normalizeProfileId(profileIdRaw)
    if (profileId === 'default') {
      throw new RuntimeProfileError('CANNOT_DELETE_DEFAULT', 'Cannot delete the default profile', 409)
    }
    await updateHomeConfigAtomic(current => {
      const codexApp = current.apps.codex
      if (!codexApp || !Object.hasOwn(codexApp.profiles, profileId)) {
        throw new RuntimeProfileError('PROFILE_NOT_FOUND', `Profile "${profileId}" not found`, 404)
      }
      if (codexApp.defaultProfile === profileId) {
        throw new RuntimeProfileError(
          'CANNOT_DELETE_DEFAULT',
          `Cannot delete active default profile "${profileId}"`,
          409,
        )
      }
      const nextProfiles = { ...codexApp.profiles }
      delete nextProfiles[profileId]
      return {
        ...current,
        apps: {
          ...current.apps,
          codex: {
            ...codexApp,
            profiles: nextProfiles,
          },
        },
      }
    }, this.#configPath)
    this.#quotaService?.invalidate()
  }

  async setDefaultProfile(runtimeRaw: string, profileIdRaw: string): Promise<RuntimeProfileSummary> {
    const runtime = normalizeRuntime(runtimeRaw)
    if (runtime !== 'codex') {
      throw new RuntimeProfileError('UNSUPPORTED_RUNTIME', 'Only codex supports switching default profile', 400)
    }
    const profileId = normalizeProfileId(profileIdRaw)
    await updateHomeConfigAtomic(current => {
      const codexApp = current.apps.codex
      if (!codexApp || !Object.hasOwn(codexApp.profiles, profileId)) {
        throw new RuntimeProfileError('PROFILE_NOT_FOUND', `Profile "${profileId}" not found`, 404)
      }
      return {
        ...current,
        apps: {
          ...current.apps,
          codex: {
            ...codexApp,
            defaultProfile: profileId,
          },
        },
      }
    }, this.#configPath)
    this.#quotaService?.invalidate()
    const profiles = await this.listProfiles({ includeQuotas: false })
    return profiles.find(p => p.runtime === 'codex' && p.id === profileId)!
  }

  #jobKey(runtime: QuotaRuntimeId, profileId: string): string {
    return `${runtime}:${profileId}`
  }

  getProfileLoginStatus(runtimeRaw: string, profileIdRaw: string): RuntimeProfileLoginJob {
    const runtime = normalizeRuntime(runtimeRaw)
    const profileId = normalizeProfileId(profileIdRaw)
    const existing = this.#loginJobs.get(this.#jobKey(runtime, profileId))
    if (existing) return existing.job
    const ts = this.#now().toISOString()
    return {
      runtime,
      profileId,
      state: 'idle',
      startedAt: ts,
      updatedAt: ts,
    }
  }

  async startProfileLogin(runtimeRaw: string, profileIdRaw: string): Promise<RuntimeProfileLoginJob> {
    const runtime = normalizeRuntime(runtimeRaw)
    if (runtime !== 'codex') {
      throw new RuntimeProfileError('UNSUPPORTED_RUNTIME', 'Interactive login job is supported for codex only', 400)
    }
    const profileId = normalizeProfileId(profileIdRaw)
    const config = await this.#loadConfigOrDefault()
    const profile = config.apps.codex?.profiles[profileId]
    if (!profile) {
      throw new RuntimeProfileError('PROFILE_NOT_FOUND', `Profile "${profileId}" not found`, 404)
    }
    const codexHome = resolveCodexProfileHome(this.#homeDir, profileId, profile.dataMode, this.#env, this.#userHomeDir)
    if (profile.dataMode === 'host-isolated') {
      await mkdir(codexHome, { recursive: true, mode: 0o700 })
    }

    const key = this.#jobKey(runtime, profileId)
    const prev = this.#loginJobs.get(key)
    if (prev && (prev.job.state === 'starting' || prev.job.state === 'awaiting-user')) {
      return prev.job
    }
    if (prev?.cleanupTimer) clearTimeout(prev.cleanupTimer)
    if (prev?.timeoutTimer) clearTimeout(prev.timeoutTimer)

    const startedAt = this.#now().toISOString()
    const record: InternalLoginRecord = {
      job: {
        runtime,
        profileId,
        state: 'starting',
        startedAt,
        updatedAt: startedAt,
      },
    }
    this.#loginJobs.set(key, record)

    const scheduleCleanup = () => {
      if (record.timeoutTimer) {
        clearTimeout(record.timeoutTimer)
        record.timeoutTimer = undefined
      }
      record.cleanupTimer = setTimeout(() => {
        if (this.#loginJobs.get(key) === record) this.#loginJobs.delete(key)
      }, LOGIN_CLEANUP_MS)
      record.cleanupTimer.unref?.()
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.#env,
      CODEX_HOME: codexHome,
    }

    let child: ChildProcess
    try {
      child = this.#spawnLogin('codex', ['login', '--device-auth'], { env }).process
    } catch (error) {
      const ts = this.#now().toISOString()
      record.job = {
        ...record.job,
        state: 'failed',
        message: sanitizeQuotaError(error),
        updatedAt: ts,
        finishedAt: ts,
      }
      scheduleCleanup()
      return record.job
    }
    record.child = child

    const onOutput = (buf: Buffer | string) => {
      if (record.job.state === 'succeeded' || record.job.state === 'failed' || record.job.state === 'timeout') {
        return
      }
      const parsed = parseLoginOutput(buf.toString())
      if (parsed.url || parsed.code) {
        record.job = {
          ...record.job,
          state: 'awaiting-user',
          ...(parsed.url ? { verificationUrl: parsed.url } : {}),
          ...(parsed.code ? { userCode: parsed.code } : {}),
          updatedAt: this.#now().toISOString(),
        }
      }
    }

    child.stdout?.on('data', onOutput)
    child.stderr?.on('data', onOutput)
    child.once('error', error => {
      if (record.job.state === 'succeeded' || record.job.state === 'timeout') return
      const ts = this.#now().toISOString()
      record.job = {
        ...record.job,
        state: 'failed',
        message: sanitizeQuotaError(error),
        updatedAt: ts,
        finishedAt: ts,
      }
      scheduleCleanup()
    })
    child.once('close', code => {
      if (record.job.state === 'timeout') return
      const ts = this.#now().toISOString()
      if (code === 0) {
        this.#quotaService?.invalidate()
        record.job = {
          runtime,
          profileId,
          state: 'succeeded',
          message: 'Login completed',
          startedAt: record.job.startedAt,
          updatedAt: ts,
          finishedAt: ts,
        }
      } else {
        record.job = {
          runtime,
          profileId,
          state: 'failed',
          message: `codex login exited with code ${code ?? 'unknown'}`,
          startedAt: record.job.startedAt,
          updatedAt: ts,
          finishedAt: ts,
        }
      }
      scheduleCleanup()
    })

    record.timeoutTimer = setTimeout(() => {
      if (record.job.state === 'succeeded' || record.job.state === 'failed') return
      const ts = this.#now().toISOString()
      record.job = {
        runtime,
        profileId,
        state: 'timeout',
        message: 'Login timed out',
        startedAt: record.job.startedAt,
        updatedAt: ts,
        finishedAt: ts,
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already exited process.
      }
      scheduleCleanup()
    }, this.#loginTimeoutMs)
    record.timeoutTimer.unref?.()

    return record.job
  }
}
