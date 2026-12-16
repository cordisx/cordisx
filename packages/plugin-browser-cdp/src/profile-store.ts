import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BrowserConfigLayer,
  BrowserLaunchConfig,
  BrowserMeshAccessLevel,
  BrowserProfile,
  BrowserProfileMode,
  BrowserViewportMode,
  PublicBrowserLaunchConfig,
  PublicBrowserProfile,
} from './types.js'
import { authorizeBrowserCapability, type BrowserPolicyLike } from './rbac.js'
import { validateAndSanitizeLaunchConfig } from './launch-sanitizer.js'

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const VALID_MODES = new Set<BrowserProfileMode>(['auto-discover', 'manual-cdp', 'managed-launch'])
const VALID_VIEWPORT_MODES = new Set<BrowserViewportMode>(['fit-pane', 'native'])
const SAFE_AVATAR_DATA_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml);base64,/iu
const VALID_ACCESS_LEVELS = new Set<BrowserMeshAccessLevel>([
  'disabled',
  'view-only',
  'comment-inspect',
  'interact',
  'full-control',
])

export const BUILTIN_DEFAULT_BROWSER_PROFILES: readonly BrowserProfile[] = Object.freeze([
  Object.freeze({
    id: 'local-chrome-discover',
    name: '本机 Chrome 自动发现',
    description: '扫描已开启 chrome://inspect/#remote-debugging 的本机 Chrome/Edge/Brave/Arc，无需重启浏览器。',
    mode: 'auto-discover',
    enabled: true,
    autoDiscoverPorts: Object.freeze([9222, 9223]),
    meshAccessLevel: 'comment-inspect',
  }),
  Object.freeze({
    id: 'managed-isolated-chrome',
    name: '隔离托管 Chrome 实例',
    description: '启动独立 user-data-dir 与随机调试端口的隔离 Chrome 实例用于审查与自动化。',
    mode: 'managed-launch',
    enabled: true,
    launchConfig: Object.freeze({
      headless: false,
      windowSize: Object.freeze({ width: 1280, height: 800 }),
    }),
    meshAccessLevel: 'comment-inspect',
  }),
])

export interface PersistedBrowserProfileStoreFile {
  readonly version: 1
  readonly platform: {
    readonly profiles: readonly BrowserProfile[]
    readonly lockedIds: readonly string[]
  }
  readonly users: Readonly<Record<string, { readonly profiles: readonly BrowserProfile[] }>>
}

export interface LayeredProfileResolution {
  readonly profiles: readonly PublicBrowserProfile[]
  readonly rawById: ReadonlyMap<string, BrowserProfile>
  readonly lockedIds: readonly string[]
  readonly canManagePlatform: boolean
  readonly canLaunchPrivileged: boolean
}

export interface UpsertProfileResult {
  readonly ok: boolean
  readonly status: number
  readonly error?: string | undefined
  readonly message?: string | undefined
  readonly profile?: PublicBrowserProfile | undefined
}

function isSafeText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length <= maxLength && !CONTROL_CHAR_PATTERN.test(value)
}

function extractCdpHostLabel(cdpUrl: string | undefined): string | undefined {
  if (!cdpUrl) return undefined
  try {
    const parsed = new URL(cdpUrl)
    return parsed.hostname
  } catch {
    return undefined
  }
}

function sanitizeAvatarUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64 * 1024 || CONTROL_CHAR_PATTERN.test(trimmed)) return undefined
  if (SAFE_AVATAR_DATA_RE.test(trimmed)) return trimmed
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:') return trimmed
  } catch { /* invalid */ }
  return undefined
}

export function isValidCdpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:'
      || parsed.protocol === 'wss:'
  } catch {
    return false
  }
}

function toPublicLaunchConfig(config: BrowserLaunchConfig | undefined): PublicBrowserLaunchConfig | undefined {
  if (!config) return undefined
  return {
    executablePath: config.executablePath,
    runAsUser: config.runAsUser,
    userDataDir: config.userDataDir,
    profileDirectory: config.profileDirectory,
    headless: Boolean(config.headless ?? false),
    proxyServer: config.proxyServer,
    noProxy: config.noProxy,
    windowSize: config.windowSize,
    extraArgs: config.extraArgs,
    envKeys: config.env ? Object.keys(config.env) : undefined,
    startUrl: config.startUrl,
  }
}

/**
 * Project an internal `BrowserProfile` to a frontend-safe `PublicBrowserProfile`.
 * Never exposes raw `cdpUrl` port/wsPath tokens or secret environment variable values.
 */
export function toPublicBrowserProfile(
  profile: BrowserProfile,
  meta: { readonly layer: BrowserConfigLayer; readonly locked: boolean; readonly overridden: boolean },
): PublicBrowserProfile {
  return {
    id: profile.id,
    name: profile.name,
    description: profile.description,
    mode: profile.mode,
    enabled: profile.enabled,
    targetNodeId: profile.targetNodeId,
    hasCdpUrl: Boolean(profile.cdpUrl && profile.cdpUrl.trim().length > 0),
    cdpHostLabel: extractCdpHostLabel(profile.cdpUrl),
    autoDiscoverPaths: profile.autoDiscoverPaths,
    autoDiscoverPorts: profile.autoDiscoverPorts,
    launchConfig: toPublicLaunchConfig(profile.launchConfig),
    viewportMode: profile.viewportMode && VALID_VIEWPORT_MODES.has(profile.viewportMode)
      ? profile.viewportMode
      : 'fit-pane',
    accountLabel: profile.accountLabel,
    accountAvatarUrl: profile.accountAvatarUrl,
    incognito: profile.incognito,
    meshZoneIds: profile.meshZoneIds,
    meshAccessLevel: profile.meshAccessLevel ?? 'disabled',
    layer: meta.layer,
    locked: meta.locked,
    overridden: meta.overridden,
    updatedAt: profile.updatedAt,
  }
}

function sanitizePorts(ports: unknown): readonly number[] | undefined {
  if (!Array.isArray(ports)) return undefined
  const out: number[] = []
  const seen = new Set<number>()
  for (const item of ports) {
    const num = typeof item === 'number' ? item : Number(item)
    if (!Number.isInteger(num) || num < 1024 || num > 65535 || seen.has(num)) continue
    seen.add(num)
    out.push(num)
    if (out.length >= 16) break
  }
  return out.length > 0 ? out : undefined
}

function sanitizePaths(paths: unknown): readonly string[] | undefined {
  if (!Array.isArray(paths)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of paths) {
    if (!isSafeText(item, 512)) continue
    const trimmed = item.trim()
    if (!trimmed || trimmed.includes('..') || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= 16) break
  }
  return out.length > 0 ? out : undefined
}

function sanitizeZoneIds(zones: unknown): readonly string[] | undefined {
  if (!Array.isArray(zones)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of zones) {
    if (!isSafeText(item, 128)) continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= 16) break
  }
  return out.length > 0 ? out : undefined
}

/**
 * 3-layer (`default` -> `platform` -> `user`) browser profile store with platform locking,
 * RBAC validation for privileged launch configs, and optional JSON file persistence.
 */
export class BrowserProfileStore {
  private readonly filePath?: string | undefined
  private readonly defaults: readonly BrowserProfile[]
  private platformProfiles = new Map<string, BrowserProfile>()
  private lockedIds = new Set<string>()
  private userProfiles = new Map<string, Map<string, BrowserProfile>>()
  private loaded = false

  constructor(options: {
    readonly filePath?: string | undefined
    readonly defaults?: readonly BrowserProfile[] | undefined
  } = {}) {
    this.filePath = options.filePath
    this.defaults = options.defaults ?? BUILTIN_DEFAULT_BROWSER_PROFILES
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    if (!this.filePath) return
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedBrowserProfileStoreFile>
      if (parsed.platform?.profiles && Array.isArray(parsed.platform.profiles)) {
        for (const profile of parsed.platform.profiles) {
          if (profile && typeof profile.id === 'string' && PROFILE_ID_PATTERN.test(profile.id)) {
            this.platformProfiles.set(profile.id, profile)
          }
        }
      }
      if (parsed.platform?.lockedIds && Array.isArray(parsed.platform.lockedIds)) {
        for (const id of parsed.platform.lockedIds) {
          if (typeof id === 'string' && PROFILE_ID_PATTERN.test(id)) {
            this.lockedIds.add(id)
          }
        }
      }
      if (parsed.users && typeof parsed.users === 'object') {
        for (const [accountId, entry] of Object.entries(parsed.users)) {
          if (!entry || !Array.isArray(entry.profiles)) continue
          const map = new Map<string, BrowserProfile>()
          for (const profile of entry.profiles) {
            if (profile && typeof profile.id === 'string' && PROFILE_ID_PATTERN.test(profile.id)) {
              map.set(profile.id, profile)
            }
          }
          this.userProfiles.set(accountId, map)
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error
      }
    }
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return
    const usersObj: Record<string, { readonly profiles: readonly BrowserProfile[] }> = {}
    for (const [accountId, map] of this.userProfiles.entries()) {
      usersObj[accountId] = { profiles: [...map.values()] }
    }
    const payload: PersistedBrowserProfileStoreFile = {
      version: 1,
      platform: {
        profiles: [...this.platformProfiles.values()],
        lockedIds: [...this.lockedIds.values()],
      },
      users: usersObj,
    }
    await mkdir(path.dirname(this.filePath), { recursive: true })
    await writeFile(this.filePath, JSON.stringify(payload, null, 2), 'utf8')
  }

  /** Resolve effective merged profiles (`default` -> `platform` -> `user`) for an account. */
  async resolveForAccount(accountId: string, policy: BrowserPolicyLike): Promise<LayeredProfileResolution> {
    await this.ensureLoaded()
    const rawById = new Map<string, BrowserProfile>()
    const layerById = new Map<string, BrowserConfigLayer>()
    const overriddenIds = new Set<string>()

    for (const def of this.defaults) {
      rawById.set(def.id, def)
      layerById.set(def.id, 'default')
    }
    for (const [id, plat] of this.platformProfiles.entries()) {
      rawById.set(id, plat)
      layerById.set(id, 'platform')
    }
    const userMap = this.userProfiles.get(accountId)
    if (userMap) {
      for (const [id, userProfile] of userMap.entries()) {
        if (this.lockedIds.has(id)) continue
        if (rawById.has(id)) overriddenIds.add(id)
        rawById.set(id, userProfile)
        layerById.set(id, 'user')
      }
    }

    const profiles: PublicBrowserProfile[] = []
    for (const [id, profile] of rawById.entries()) {
      profiles.push(
        toPublicBrowserProfile(profile, {
          layer: layerById.get(id) ?? 'default',
          locked: this.lockedIds.has(id),
          overridden: overriddenIds.has(id),
        }),
      )
    }

    return {
      profiles,
      rawById,
      lockedIds: [...this.lockedIds],
      canManagePlatform: authorizeBrowserCapability(policy, 'manage-platform').allowed,
      canLaunchPrivileged: authorizeBrowserCapability(policy, 'launch-privileged').allowed,
    }
  }

  /** Retrieve the effective raw server-side profile by ID for connecting/launching. */
  async getEffectiveProfile(
    accountId: string,
    profileId: string,
    policy: BrowserPolicyLike,
  ): Promise<BrowserProfile | undefined> {
    const resolved = await this.resolveForAccount(accountId, policy)
    return resolved.rawById.get(profileId)
  }

  /** Create or update a profile in the specified layer (`user` or `platform`). */
  async upsertProfile(input: {
    readonly accountId: string
    readonly layer: 'user' | 'platform'
    readonly profile: Partial<BrowserProfile>
    readonly locked?: boolean | undefined
    readonly policy: BrowserPolicyLike
  }): Promise<UpsertProfileResult> {
    await this.ensureLoaded()
    const { accountId, layer, profile, locked, policy } = input

    if (layer === 'platform') {
      const decision = authorizeBrowserCapability(policy, 'manage-platform')
      if (!decision.allowed) {
        return {
          ok: false,
          status: 403,
          error: 'FORBIDDEN',
          message: `Requires ${decision.requiredScope ?? 'host.settings.platform'}`,
        }
      }
    } else {
      const decision = authorizeBrowserCapability(policy, 'manage-profiles')
      if (!decision.allowed) {
        return {
          ok: false,
          status: 403,
          error: 'FORBIDDEN',
          message: `Requires ${decision.requiredScope ?? 'browser.manage-profiles'}`,
        }
      }
    }

    const id = typeof profile.id === 'string' ? profile.id.trim().toLowerCase() : ''
    if (!PROFILE_ID_PATTERN.test(id)) {
      return {
        ok: false,
        status: 400,
        error: 'INVALID_PROFILE_ID',
        message: 'Profile id must match ^[a-z0-9][a-z0-9._-]{0,63}$.',
      }
    }

    if (layer === 'user' && this.lockedIds.has(id)) {
      return {
        ok: false,
        status: 403,
        error: 'PROFILE_LOCKED_BY_PLATFORM',
        message: `Profile "${id}" is locked by platform policy and cannot be overridden.`,
      }
    }

    const name = typeof profile.name === 'string' ? profile.name.trim() : ''
    if (!name || !isSafeText(name, 128)) {
      return {
        ok: false,
        status: 400,
        error: 'INVALID_PROFILE_NAME',
        message: 'Profile name is required and must be <= 128 printable characters.',
      }
    }

    const mode = profile.mode
    if (!mode || !VALID_MODES.has(mode)) {
      return {
        ok: false,
        status: 400,
        error: 'INVALID_MODE',
        message: 'mode must be one of auto-discover, manual-cdp, or managed-launch.',
      }
    }

    let cdpUrl: string | undefined
    if (profile.cdpUrl !== undefined && profile.cdpUrl.trim() !== '') {
      const trimmed = profile.cdpUrl.trim()
      if (!isSafeText(trimmed, 1024) || !isValidCdpUrl(trimmed)) {
        return {
          ok: false,
          status: 400,
          error: 'INVALID_CDP_URL',
          message: 'cdpUrl must be a valid http(s):// or ws(s):// endpoint URL.',
        }
      }
      cdpUrl = trimmed
    } else if (mode === 'manual-cdp' && !profile.targetNodeId) {
      return {
        ok: false,
        status: 400,
        error: 'CDP_URL_REQUIRED',
        message: 'manual-cdp profiles require cdpUrl or targetNodeId.',
      }
    }

    let sanitizedLaunch: BrowserLaunchConfig | undefined
    if (mode === 'managed-launch' || profile.launchConfig !== undefined) {
      const validated = validateAndSanitizeLaunchConfig(profile.launchConfig, policy)
      if (!validated.ok) {
        const forbidden = validated.issues.some(issue => issue.code === 'PRIVILEGED_OPTION_FORBIDDEN')
        return {
          ok: false,
          status: forbidden ? 403 : 400,
          error: forbidden ? 'PRIVILEGED_OPTION_FORBIDDEN' : 'INVALID_LAUNCH_CONFIG',
          message: validated.issues.map(issue => issue.message).join(' '),
        }
      }
      sanitizedLaunch = {
        executablePath: validated.config.executablePath,
        runAsUser: validated.config.runAsUser,
        userDataDir: validated.config.userDataDir,
        profileDirectory: validated.config.profileDirectory,
        headless: validated.config.headless,
        proxyServer: validated.config.proxyServer,
        noProxy: validated.config.noProxy,
        windowSize: validated.config.windowSize,
        extraArgs: validated.config.extraArgs.length > 0 ? validated.config.extraArgs : undefined,
        env: Object.keys(validated.config.env).length > 0 ? validated.config.env : undefined,
        startUrl: validated.config.startUrl,
      }
    }

    const meshAccessLevel = profile.meshAccessLevel && VALID_ACCESS_LEVELS.has(profile.meshAccessLevel)
      ? profile.meshAccessLevel
      : 'disabled'

    const viewportMode: BrowserViewportMode = profile.viewportMode && VALID_VIEWPORT_MODES.has(profile.viewportMode)
      ? profile.viewportMode
      : 'fit-pane'

    const saved: BrowserProfile = {
      id,
      name,
      description: isSafeText(profile.description, 512) ? profile.description.trim() || undefined : undefined,
      mode,
      enabled: profile.enabled ?? true,
      targetNodeId: isSafeText(profile.targetNodeId, 128) ? profile.targetNodeId.trim() || undefined : undefined,
      cdpUrl,
      autoDiscoverPaths: sanitizePaths(profile.autoDiscoverPaths),
      autoDiscoverPorts: sanitizePorts(profile.autoDiscoverPorts),
      launchConfig: sanitizedLaunch,
      viewportMode,
      accountLabel: isSafeText(profile.accountLabel, 64) ? profile.accountLabel.trim() || undefined : undefined,
      accountAvatarUrl: sanitizeAvatarUrl(profile.accountAvatarUrl),
      incognito: typeof profile.incognito === 'boolean' ? profile.incognito : undefined,
      meshZoneIds: sanitizeZoneIds(profile.meshZoneIds),
      meshAccessLevel,
      updatedAt: new Date().toISOString(),
    }

    if (layer === 'platform') {
      this.platformProfiles.set(id, saved)
      if (locked === true) {
        this.lockedIds.add(id)
      } else if (locked === false) {
        this.lockedIds.delete(id)
      }
    } else {
      let map = this.userProfiles.get(accountId)
      if (!map) {
        map = new Map<string, BrowserProfile>()
        this.userProfiles.set(accountId, map)
      }
      map.set(id, saved)
    }

    await this.persist()
    const baseHasId = this.defaults.some(item => item.id === id) || this.platformProfiles.has(id)
    return {
      ok: true,
      status: 200,
      profile: toPublicBrowserProfile(saved, {
        layer,
        locked: this.lockedIds.has(id),
        overridden: layer === 'user' && baseHasId,
      }),
    }
  }

  /** Delete a profile override (in `user` layer) or platform profile (in `platform` layer). */
  async deleteProfile(input: {
    readonly accountId: string
    readonly layer: 'user' | 'platform'
    readonly profileId: string
    readonly policy: BrowserPolicyLike
  }): Promise<{ readonly ok: boolean; readonly status: number; readonly error?: string | undefined }> {
    await this.ensureLoaded()
    const { accountId, layer, profileId, policy } = input

    if (layer === 'platform') {
      if (!authorizeBrowserCapability(policy, 'manage-platform').allowed) {
        return { ok: false, status: 403, error: 'FORBIDDEN' }
      }
      this.platformProfiles.delete(profileId)
      this.lockedIds.delete(profileId)
      await this.persist()
      return { ok: true, status: 200 }
    }

    if (!authorizeBrowserCapability(policy, 'manage-profiles').allowed) {
      return { ok: false, status: 403, error: 'FORBIDDEN' }
    }
    if (this.lockedIds.has(profileId)) {
      return { ok: false, status: 403, error: 'PROFILE_LOCKED_BY_PLATFORM' }
    }
    this.userProfiles.get(accountId)?.delete(profileId)
    await this.persist()
    return { ok: true, status: 200 }
  }

  /** Toggle platform lock on a profile ID (platform admin only). */
  async setPlatformLock(input: {
    readonly profileId: string
    readonly locked: boolean
    readonly policy: BrowserPolicyLike
  }): Promise<{ readonly ok: boolean; readonly status: number; readonly error?: string | undefined }> {
    await this.ensureLoaded()
    if (!authorizeBrowserCapability(input.policy, 'manage-platform').allowed) {
      return { ok: false, status: 403, error: 'FORBIDDEN' }
    }
    if (input.locked) {
      this.lockedIds.add(input.profileId)
    } else {
      this.lockedIds.delete(input.profileId)
    }
    await this.persist()
    return { ok: true, status: 200 }
  }
}
