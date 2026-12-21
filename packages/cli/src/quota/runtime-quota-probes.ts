import { execFile } from 'node:child_process'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { HomeConfig } from '../config/home-config.js'
import { probeDeepSeekBalance } from './provider-quota-probes.js'
import {
  buildQuotaWindow,
  computeQuotaStatusFromWindows,
  parseIsoTimestamp,
  type QuotaEntry,
  type QuotaWindow,
  type RuntimeProfileDataMode,
  sanitizeQuotaError,
} from './types.js'

const execFileAsync = promisify(execFile)
const PROBE_TIMEOUT_MS = 6_000
const MAX_SESSION_SCAN_FILES = 16
const MAX_SESSION_TAIL_BYTES = 256 * 1024

export type QuotaFetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface RuntimeProbeContext {
  readonly homeDir: string
  readonly userHomeDir?: string
  readonly config: HomeConfig | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchFn: QuotaFetchFn
  readonly now: () => Date
  readonly readKeychain?: (service: string) => Promise<string | undefined>
}

export interface SafeJwtClaims {
  readonly email?: string
  readonly planType?: string
}

/**
 * Decode ONLY non-sensitive display claims (`email`, `chatgpt_plan_type`) from a JWT.
 * Never returns, logs, or stores the raw token string or any secret claim.
 */
export function decodeNonSensitiveJwtClaims(token: string | undefined): SafeJwtClaims {
  if (!token || typeof token !== 'string') return {}
  const parts = token.split('.')
  if (parts.length < 2) return {}
  try {
    const payloadRaw = Buffer.from(parts[1]!, 'base64url').toString('utf8')
    const payload = JSON.parse(payloadRaw) as Record<string, unknown>
    const email = typeof payload.email === 'string' && payload.email.trim()
      ? payload.email.trim()
      : undefined
    const authClaim = payload['https://api.openai.com/auth']
    const authRecord = authClaim && typeof authClaim === 'object' && !Array.isArray(authClaim)
      ? authClaim as Record<string, unknown>
      : undefined
    const rawPlan = typeof authRecord?.chatgpt_plan_type === 'string'
      ? authRecord.chatgpt_plan_type
      : typeof payload.chatgpt_plan_type === 'string'
      ? payload.chatgpt_plan_type
      : undefined
    const planType = rawPlan && rawPlan.trim() ? rawPlan.trim() : undefined
    return {
      ...(email ? { email } : {}),
      ...(planType ? { planType } : {}),
    }
  } catch {
    return {}
  }
}

export function resolveCodexProfileHome(
  cordisxHomeDir: string,
  profileId: string,
  dataMode: RuntimeProfileDataMode,
  env: Readonly<Record<string, string | undefined>>,
  userHomeDir = os.homedir(),
): string {
  if (dataMode === 'host-isolated') {
    return path.join(path.resolve(cordisxHomeDir), 'apps', 'codex', 'profiles', profileId, 'codex-home')
  }
  const explicit = env.CODEX_HOME?.trim()
  if (explicit) return path.resolve(explicit)
  return path.join(userHomeDir, '.codex')
}

export function resolveClaudeConfigDir(
  env: Readonly<Record<string, string | undefined>>,
  userHomeDir = os.homedir(),
): string {
  const explicit = env.CLAUDE_CONFIG_DIR?.trim()
  if (explicit) return path.resolve(explicit)
  return path.join(userHomeDir, '.claude')
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

async function fetchWithTimeout(
  fetchFn: QuotaFetchFn,
  url: string,
  init: RequestInit,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    return await fetchFn(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function parseCodexWindow(raw: unknown, id: string, label: string): QuotaWindow | undefined {
  const obj = asRecord(raw)
  if (!obj) return undefined
  const used = asNumber(obj.used_percent) ?? asNumber(obj.usedPercent)
  if (used === undefined) return undefined
  const resetAt = parseIsoTimestamp(obj.reset_at ?? obj.resets_at ?? obj.resetAt)
  return buildQuotaWindow({
    id,
    label,
    usedPercent: used,
    ...(resetAt ? { resetAt } : {}),
  })
}

async function collectRecentJsonlFiles(rootDir: string, limit: number): Promise<string[]> {
  const results: Array<{ path: string; mtimeMs: number }> = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 4) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const info = await stat(fullPath)
          results.push({ path: fullPath, mtimeMs: info.mtimeMs })
        } catch {
          // Ignore unreadable files.
        }
      }
    }
  }
  await walk(rootDir, 0)
  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return results.slice(0, limit).map(item => item.path)
}

async function readCodexSessionRateLimits(codexHome: string): Promise<readonly QuotaWindow[] | undefined> {
  const sessionsDir = path.join(codexHome, 'sessions')
  const files = await collectRecentJsonlFiles(sessionsDir, MAX_SESSION_SCAN_FILES)
  for (const filePath of files) {
    try {
      const info = await stat(filePath)
      const raw = await readFile(filePath, 'utf8')
      const slice = info.size > MAX_SESSION_TAIL_BYTES ? raw.slice(-MAX_SESSION_TAIL_BYTES) : raw
      const lines = slice.split(/\r?\n/).reverse()
      for (const line of lines) {
        if (!line.includes('rate_limits')) continue
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        const payload = asRecord(parsed.payload)
        const rateLimits = asRecord(payload?.rate_limits) ?? asRecord(parsed.rate_limits)
        if (!rateLimits) continue
        const windows: QuotaWindow[] = []
        const primary = parseCodexWindow(rateLimits.primary, 'primary-5h', '5h')
        const secondary = parseCodexWindow(rateLimits.secondary, 'secondary-7d', '7d')
        if (primary) windows.push(primary)
        if (secondary) windows.push(secondary)
        if (windows.length > 0) return windows
      }
    } catch {
      // Try older session file.
    }
  }
  return undefined
}

export interface CodexAuthMetadata {
  readonly authenticated: boolean
  readonly accountLabel?: string
  readonly planLabel?: string
}

export async function readCodexAuthMetadata(codexHome: string): Promise<CodexAuthMetadata> {
  const auth = await readJsonFile(path.join(codexHome, 'auth.json'))
  if (!auth) return { authenticated: false }
  const tokens = asRecord(auth.tokens)
  const accessToken = typeof tokens?.access_token === 'string' && tokens.access_token.trim()
    ? tokens.access_token.trim()
    : undefined
  const idToken = typeof tokens?.id_token === 'string' && tokens.id_token.trim()
    ? tokens.id_token.trim()
    : undefined
  const apiKey = typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim()
    ? auth.OPENAI_API_KEY.trim()
    : undefined
  if (!accessToken && !apiKey) return { authenticated: false }
  const claims = decodeNonSensitiveJwtClaims(idToken)
  return {
    authenticated: true,
    ...(claims.email ? { accountLabel: claims.email } : {}),
    ...(claims.planType ? { planLabel: claims.planType } : {}),
  }
}

export async function probeCodexProfileQuota(
  ctx: RuntimeProbeContext,
  profile: {
    readonly id: string
    readonly displayName: string
    readonly dataMode: RuntimeProfileDataMode
  },
): Promise<QuotaEntry> {
  const fetchedAt = ctx.now().toISOString()
  const userHome = ctx.userHomeDir ?? os.homedir()
  const codexHome = resolveCodexProfileHome(ctx.homeDir, profile.id, profile.dataMode, ctx.env, userHome)
  const auth = await readJsonFile(path.join(codexHome, 'auth.json'))
  const tokens = asRecord(auth?.tokens)
  const accessToken = typeof tokens?.access_token === 'string' && tokens.access_token.trim()
    ? tokens.access_token.trim()
    : undefined
  const idToken = typeof tokens?.id_token === 'string' && tokens.id_token.trim()
    ? tokens.id_token.trim()
    : undefined
  const accountId = typeof tokens?.account_id === 'string' && tokens.account_id.trim()
    ? tokens.account_id.trim()
    : undefined
  const claims = decodeNonSensitiveJwtClaims(idToken)
  const base: Omit<QuotaEntry, 'status' | 'windows' | 'source'> = {
    id: `runtime:codex:${profile.id}`,
    kind: 'runtime-subscription',
    runtime: 'codex',
    profileId: profile.id,
    displayName: profile.id === 'default' ? `Codex (${profile.displayName})` : `Codex · ${profile.displayName}`,
    ...(claims.email ? { accountLabel: claims.email } : {}),
    ...(claims.planType ? { planLabel: claims.planType } : {}),
    fetchedAt,
    dashboardUrl: 'https://chatgpt.com/codex/settings/usage',
  }

  if (!accessToken) {
    const localWindows = await readCodexSessionRateLimits(codexHome)
    if (localWindows && localWindows.length > 0) {
      return {
        ...base,
        status: computeQuotaStatusFromWindows(localWindows),
        windows: localWindows,
        source: 'local-session',
      }
    }
    return {
      ...base,
      status: 'unauthenticated',
      windows: [],
      source: 'config',
    }
  }

  const secrets = [accessToken, idToken ?? ''].filter(Boolean)
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
    }
    if (accountId) headers['chatgpt-account-id'] = accountId
    const res = await fetchWithTimeout(ctx.fetchFn, 'https://chatgpt.com/backend-api/wham/usage', {
      method: 'GET',
      headers,
    })
    if (!res.ok) {
      const localWindows = await readCodexSessionRateLimits(codexHome)
      if (localWindows && localWindows.length > 0) {
        return {
          ...base,
          status: computeQuotaStatusFromWindows(localWindows),
          windows: localWindows,
          source: 'local-session',
          errorMessage: `Live API returned HTTP ${res.status}; showing latest local session snapshot`,
        }
      }
      return {
        ...base,
        status: res.status === 401 || res.status === 403 ? 'unauthenticated' : 'error',
        windows: [],
        source: 'live-api',
        errorMessage: `HTTP ${res.status}`,
      }
    }
    const body = asRecord(await res.json()) ?? {}
    const rateLimit = asRecord(body.rate_limit) ?? asRecord(body.rateLimit)
    const windows: QuotaWindow[] = []
    const primary = parseCodexWindow(rateLimit?.primary_window ?? rateLimit?.primaryWindow, 'primary-5h', '5h')
    const secondary = parseCodexWindow(
      rateLimit?.secondary_window ?? rateLimit?.secondaryWindow,
      'secondary-7d',
      '7d',
    )
    if (primary) windows.push(primary)
    if (secondary) windows.push(secondary)

    const credits = asRecord(body.credits)
    const creditBalanceNum = asNumber(credits?.balance)
    const balance = creditBalanceNum !== undefined
      ? {
        amount: creditBalanceNum,
        currency: 'USD',
        label: 'Credits',
      }
      : undefined
    const planLabel = typeof body.plan_type === 'string' && body.plan_type.trim()
      ? body.plan_type.trim()
      : claims.planType
    const accountLabel = typeof body.email === 'string' && body.email.trim()
      ? body.email.trim()
      : claims.email

    return {
      ...base,
      ...(accountLabel ? { accountLabel } : {}),
      ...(planLabel ? { planLabel } : {}),
      status: computeQuotaStatusFromWindows(windows, 'ok'),
      windows,
      ...(balance ? { balance } : {}),
      source: 'live-api',
    }
  } catch (error) {
    const localWindows = await readCodexSessionRateLimits(codexHome)
    if (localWindows && localWindows.length > 0) {
      return {
        ...base,
        status: computeQuotaStatusFromWindows(localWindows),
        windows: localWindows,
        source: 'local-session',
        errorMessage: sanitizeQuotaError(error, secrets),
      }
    }
    return {
      ...base,
      status: 'error',
      windows: [],
      source: 'live-api',
      errorMessage: sanitizeQuotaError(error, secrets),
    }
  }
}

async function readMacKeychainClaudeCredentials(): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined
  try {
    const { stdout } = await execFileAsync(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: 1_500, maxBuffer: 64 * 1024 },
    )
    const trimmed = stdout.trim()
    return trimmed || undefined
  } catch {
    return undefined
  }
}

function parseClaudeWindow(raw: unknown, id: string, label: string): QuotaWindow | undefined {
  const obj = asRecord(raw)
  if (!obj) return undefined
  const utilization = asNumber(obj.utilization) ?? asNumber(obj.used_percent)
  if (utilization === undefined) return undefined
  const resetAt = parseIsoTimestamp(obj.resets_at ?? obj.reset_at)
  return buildQuotaWindow({
    id,
    label,
    usedPercent: utilization,
    ...(resetAt ? { resetAt } : {}),
  })
}

export async function probeClaudeCodeQuota(ctx: RuntimeProbeContext): Promise<QuotaEntry> {
  const fetchedAt = ctx.now().toISOString()
  const userHome = ctx.userHomeDir ?? os.homedir()
  const claudeDir = resolveClaudeConfigDir(ctx.env, userHome)
  let creds = await readJsonFile(path.join(claudeDir, '.credentials.json'))
  if (!creds) {
    const rawKeychain = await (ctx.readKeychain ?? readMacKeychainClaudeCredentials)('Claude Code-credentials')
    if (rawKeychain) {
      try {
        creds = asRecord(JSON.parse(rawKeychain))
      } catch {
        creds = undefined
      }
    }
  }
  const oauth = asRecord(creds?.claudeAiOauth) ?? creds
  const accessToken = typeof oauth?.accessToken === 'string' && oauth.accessToken.trim()
    ? oauth.accessToken.trim()
    : undefined
  const planLabel = typeof oauth?.subscriptionType === 'string' && oauth.subscriptionType.trim()
    ? oauth.subscriptionType.trim()
    : typeof oauth?.rateLimitTier === 'string' && oauth.rateLimitTier.trim()
    ? oauth.rateLimitTier.trim()
    : undefined
  const base: Omit<QuotaEntry, 'status' | 'windows' | 'source'> = {
    id: 'runtime:claude-code:default',
    kind: 'runtime-subscription',
    runtime: 'claude-code',
    profileId: 'default',
    displayName: 'Claude Code',
    ...(planLabel ? { planLabel } : {}),
    fetchedAt,
    dashboardUrl: 'https://claude.ai/settings/usage',
  }
  if (!accessToken) {
    return {
      ...base,
      status: 'unauthenticated',
      windows: [],
      source: 'config',
    }
  }
  const expiresAt = asNumber(oauth?.expiresAt)
  if (expiresAt !== undefined && expiresAt > 0 && expiresAt < ctx.now().getTime()) {
    return {
      ...base,
      status: 'unauthenticated',
      windows: [],
      source: 'config',
      errorMessage: 'OAuth token expired',
    }
  }
  try {
    const res = await fetchWithTimeout(ctx.fetchFn, 'https://api.anthropic.com/api/oauth/usage', {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        accept: 'application/json',
      },
    })
    if (!res.ok) {
      return {
        ...base,
        status: res.status === 401 || res.status === 403 ? 'unauthenticated' : 'error',
        windows: [],
        source: 'live-api',
        errorMessage: `HTTP ${res.status}`,
      }
    }
    const body = asRecord(await res.json()) ?? {}
    const windows: QuotaWindow[] = []
    const fiveHour = parseClaudeWindow(body.five_hour, 'five-hour', '5h')
    const sevenDay = parseClaudeWindow(body.seven_day, 'seven-day', '7d')
    if (fiveHour) windows.push(fiveHour)
    if (sevenDay) windows.push(sevenDay)
    return {
      ...base,
      status: computeQuotaStatusFromWindows(windows, 'ok'),
      windows,
      source: 'live-api',
    }
  } catch (error) {
    return {
      ...base,
      status: 'error',
      windows: [],
      source: 'live-api',
      errorMessage: sanitizeQuotaError(error, [accessToken]),
    }
  }
}

export async function probeAgyQuota(ctx: RuntimeProbeContext): Promise<QuotaEntry> {
  const fetchedAt = ctx.now().toISOString()
  const userHome = ctx.userHomeDir ?? os.homedir()
  const agyDir = path.join(userHome, '.gemini', 'antigravity')
  const installed = await pathExists(agyDir)
  return {
    id: 'runtime:agy:default',
    kind: 'runtime-subscription',
    runtime: 'agy',
    profileId: 'default',
    displayName: 'AGY',
    status: installed ? 'unsupported' : 'unauthenticated',
    windows: [],
    fetchedAt,
    source: 'config',
    errorMessage: installed
      ? 'Local AGY session detected; no public quota API available'
      : 'AGY local config not detected',
  }
}

function readDeepSeekKeyFromContext(ctx: RuntimeProbeContext): string | undefined {
  const envVal = ctx.env.DEEPSEEK_API_KEY?.trim()
  if (envVal) return envVal
  const stored = ctx.config?.environmentVariables.find(entry => entry.name === 'DEEPSEEK_API_KEY' && entry.enabled)
  if (stored?.value?.trim()) return stored.value.trim()
  return undefined
}

export async function probeDshQuota(ctx: RuntimeProbeContext): Promise<QuotaEntry> {
  const fetchedAt = ctx.now().toISOString()
  const userHome = ctx.userHomeDir ?? os.homedir()
  const dshDir = path.join(userHome, '.config', 'dsh')
  const installed = await pathExists(dshDir)
  const deepseekKey = readDeepSeekKeyFromContext(ctx)
  if (deepseekKey) {
    const probed = await probeDeepSeekBalance({
      id: 'runtime:dsh:default',
      kind: 'runtime-subscription',
      runtime: 'dsh',
      profileId: 'default',
      displayName: 'DSH (DeepSeek)',
      baseUrl: 'https://api.deepseek.com',
      apiKey: deepseekKey,
      fetchFn: ctx.fetchFn,
      now: ctx.now,
    })
    return probed
  }
  return {
    id: 'runtime:dsh:default',
    kind: 'runtime-subscription',
    runtime: 'dsh',
    profileId: 'default',
    displayName: 'DSH',
    status: installed ? 'unsupported' : 'unauthenticated',
    windows: [],
    fetchedAt,
    source: 'config',
    dashboardUrl: 'https://platform.deepseek.com/usage',
    errorMessage: installed
      ? 'DSH detected; configure DEEPSEEK_API_KEY to query balance'
      : 'DSH local config not detected',
  }
}

export async function probeAllRuntimeQuotas(ctx: RuntimeProbeContext): Promise<readonly QuotaEntry[]> {
  const codexApp = ctx.config?.apps.codex
  const codexProfiles: Array<{ id: string; displayName: string; dataMode: RuntimeProfileDataMode }> = []
  if (codexApp && Object.keys(codexApp.profiles).length > 0) {
    for (const [id, profile] of Object.entries(codexApp.profiles)) {
      codexProfiles.push({ id, displayName: profile.displayName, dataMode: profile.dataMode })
    }
  } else {
    codexProfiles.push({ id: 'default', displayName: 'Default', dataMode: 'shared' })
  }
  if (!codexProfiles.some(p => p.id === 'default')) {
    codexProfiles.unshift({ id: 'default', displayName: 'Default', dataMode: 'shared' })
  }
  const tasks: Array<Promise<QuotaEntry>> = [
    ...codexProfiles.map(profile => probeCodexProfileQuota(ctx, profile)),
    probeClaudeCodeQuota(ctx),
    probeAgyQuota(ctx),
    probeDshQuota(ctx),
  ]
  return await Promise.all(tasks)
}
