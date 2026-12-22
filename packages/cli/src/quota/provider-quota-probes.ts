import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { HomeConfig, HomeConfigModelServiceProvider } from '../config/home-config.js'
import { modelServicesOf } from '../launcher/model-service-projection.js'
import {
  buildQuotaWindow,
  computeQuotaStatusFromBalance,
  computeQuotaStatusFromWindows,
  parseIsoTimestamp,
  type QuotaBalance,
  type QuotaEntry,
  type QuotaEntryDetails,
  type QuotaEntryKind,
  type QuotaHistoryPoint,
  type QuotaRuntimeId,
  type QuotaWindow,
  sanitizeQuotaError,
} from './types.js'

const execFileAsync = promisify(execFile)
const PROBE_TIMEOUT_MS = 10_000
const SSH_HOST_RE = /^[A-Za-z0-9._-]+$/u

export type ProviderFetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>
export type ProviderExecCommandFn = (
  cmd: string,
  args: readonly string[],
  opts: { readonly timeoutMs: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>

async function defaultProviderExecCommand(
  cmd: string,
  args: readonly string[],
  opts: { readonly timeoutMs: number },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const result = await execFileAsync(cmd, [...args], {
    timeout: opts.timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
  })
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  }
}

export interface ProviderQuotaAdapterInput {
  readonly id: string
  readonly kind: QuotaEntryKind
  readonly runtime?: QuotaRuntimeId
  readonly profileId?: string
  readonly providerId?: string
  readonly displayName: string
  readonly baseUrl: string
  readonly apiKey: string | undefined
  readonly sshHost?: string | undefined
  readonly fetchFn: ProviderFetchFn
  readonly execCommand?: ProviderExecCommandFn | undefined
  readonly now: () => Date
}

export interface ProviderQuotaAdapter {
  readonly key: string
  readonly matches: (provider: Pick<HomeConfigModelServiceProvider, 'id' | 'baseUrl'>) => boolean
  readonly probe: (input: ProviderQuotaAdapterInput) => Promise<QuotaEntry>
}

interface OpenCodeAllowanceSnapshot {
  readonly usedPercent?: number
  readonly resetAt?: string
  readonly detail?: string
  readonly updatedAt: string
}

const openCodeAllowanceTelemetry = new Map<string, OpenCodeAllowanceSnapshot>()

/** Passive hook to record `opencode.allowance` response headers if observed from upstream calls. */
export function recordOpenCodeAllowanceHeaders(
  providerId: string,
  headers: Headers | Readonly<Record<string, string | undefined>>,
  now: Date = new Date(),
): void {
  const get = (name: string): string | undefined => {
    if (headers instanceof Headers) return headers.get(name) ?? undefined
    const target = name.toLowerCase()
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === target) return value
    }
    return undefined
  }
  const rawUsed = get('x-opencode-allowance-used-percent') ?? get('opencode-allowance-used')
  const rawReset = get('x-opencode-allowance-reset-at') ?? get('opencode-allowance-reset')
  const rawDetail = get('opencode-allowance') ?? get('x-opencode-allowance')
  if (!rawUsed && !rawDetail) return
  const usedPercent = rawUsed !== undefined ? Number(rawUsed) : undefined
  openCodeAllowanceTelemetry.set(providerId, {
    ...(usedPercent !== undefined && Number.isFinite(usedPercent) ? { usedPercent } : {}),
    ...(rawReset ? { resetAt: rawReset } : {}),
    ...(rawDetail ? { detail: rawDetail.slice(0, 120) } : {}),
    updatedAt: now.toISOString(),
  })
}

export function clearOpenCodeAllowanceTelemetry(): void {
  openCodeAllowanceTelemetry.clear()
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

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return ''
  }
}

async function fetchJsonWithTimeout(
  fetchFn: ProviderFetchFn,
  url: string,
  headers: Record<string, string>,
): Promise<{ readonly ok: boolean; readonly status: number; readonly data: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  timer.unref?.()
  try {
    const res = await fetchFn(url, { method: 'GET', headers, signal: controller.signal })
    if (!res.ok) return { ok: false, status: res.status, data: undefined }
    const data = await res.json().catch(() => undefined)
    return { ok: true, status: res.status, data }
  } finally {
    clearTimeout(timer)
  }
}

function baseEntry(input: ProviderQuotaAdapterInput, dashboardUrl?: string) {
  return {
    id: input.id,
    kind: input.kind,
    ...(input.runtime ? { runtime: input.runtime } : {}),
    ...(input.profileId ? { profileId: input.profileId } : {}),
    ...(input.providerId ? { providerId: input.providerId } : {}),
    displayName: input.displayName,
    fetchedAt: input.now().toISOString(),
    ...(dashboardUrl ? { dashboardUrl } : {}),
  }
}

export async function probeDeepSeekBalance(input: ProviderQuotaAdapterInput): Promise<QuotaEntry> {
  const base = baseEntry(input, 'https://platform.deepseek.com/usage')
  if (!input.apiKey) {
    return { ...base, status: 'unauthenticated', windows: [], source: 'config' }
  }
  const url = 'https://api.deepseek.com/user/balance'
  try {
    const res = await fetchJsonWithTimeout(input.fetchFn, url, {
      authorization: `Bearer ${input.apiKey}`,
      accept: 'application/json',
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
    const body = asRecord(res.data) ?? {}
    const infos = Array.isArray(body.balance_infos) ? body.balance_infos : []
    const primary = asRecord(infos[0])
    if (!primary) {
      return {
        ...base,
        status: body.is_available === false ? 'exhausted' : 'ok',
        windows: [],
        source: 'live-api',
      }
    }
    const total = asNumber(primary.total_balance) ?? 0
    const granted = asNumber(primary.granted_balance)
    const toppedUp = asNumber(primary.topped_up_balance)
    const currency = typeof primary.currency === 'string' && primary.currency.trim()
      ? primary.currency.trim().toUpperCase()
      : 'CNY'
    const balance: QuotaBalance = {
      amount: total,
      currency,
      ...(granted !== undefined ? { granted } : {}),
      ...(toppedUp !== undefined ? { toppedUp } : {}),
      label: 'Balance',
    }
    return {
      ...base,
      status: body.is_available === false ? 'exhausted' : computeQuotaStatusFromBalance(balance),
      windows: [],
      balance,
      source: 'live-api',
    }
  } catch (error) {
    return {
      ...base,
      status: 'error',
      windows: [],
      source: 'live-api',
      errorMessage: sanitizeQuotaError(error, [input.apiKey]),
    }
  }
}

export async function probeOpenRouterQuota(input: ProviderQuotaAdapterInput): Promise<QuotaEntry> {
  const base = baseEntry(input, 'https://openrouter.ai/settings/credits')
  if (!input.apiKey) {
    return { ...base, status: 'unauthenticated', windows: [], source: 'config' }
  }
  const headers = { authorization: `Bearer ${input.apiKey}`, accept: 'application/json' }
  try {
    const [creditsRes, keyRes] = await Promise.all([
      fetchJsonWithTimeout(input.fetchFn, 'https://openrouter.ai/api/v1/credits', headers),
      fetchJsonWithTimeout(input.fetchFn, 'https://openrouter.ai/api/v1/key', headers),
    ])
    if (!creditsRes.ok && !keyRes.ok) {
      const code = creditsRes.status || keyRes.status
      return {
        ...base,
        status: code === 401 || code === 403 ? 'unauthenticated' : 'error',
        windows: [],
        source: 'live-api',
        errorMessage: `HTTP ${code}`,
      }
    }
    const creditsData = asRecord(asRecord(creditsRes.data)?.data) ?? asRecord(creditsRes.data) ?? {}
    const keyData = asRecord(asRecord(keyRes.data)?.data) ?? asRecord(keyRes.data) ?? {}
    const totalCredits = asNumber(creditsData.total_credits)
    const totalUsage = asNumber(creditsData.total_usage)
    const limit = asNumber(keyData.limit)
    const limitRemaining = asNumber(keyData.limit_remaining)
    const usageDaily = asNumber(keyData.usage_daily)
    const usageWeekly = asNumber(keyData.usage_weekly)
    const usageMonthly = asNumber(keyData.usage_monthly)

    const remainingAmount = totalCredits !== undefined && totalUsage !== undefined
      ? Math.max(0, Math.round((totalCredits - totalUsage) * 10_000) / 10_000)
      : limitRemaining ?? 0
    const balance: QuotaBalance = {
      amount: remainingAmount,
      currency: 'USD',
      ...(totalUsage !== undefined ? { used: totalUsage } : {}),
      ...(limit !== undefined ? { limit } : totalCredits !== undefined ? { limit: totalCredits } : {}),
      ...(limitRemaining !== undefined ? { limitRemaining } : {}),
      label: 'Credits',
    }
    const windows: QuotaWindow[] = []
    if (limit !== undefined && limit > 0) {
      const used = Math.max(0, limit - (limitRemaining ?? remainingAmount))
      const detail = [
        usageDaily !== undefined ? `d:${usageDaily.toFixed(2)}` : undefined,
        usageWeekly !== undefined ? `w:${usageWeekly.toFixed(2)}` : undefined,
        usageMonthly !== undefined ? `m:${usageMonthly.toFixed(2)}` : undefined,
      ].filter(Boolean).join(' ')
      windows.push(buildQuotaWindow({
        id: 'key-limit',
        label: 'Key Limit',
        usedPercent: (used / limit) * 100,
        ...(detail ? { detail } : {}),
      }))
    } else if (totalCredits !== undefined && totalCredits > 0 && totalUsage !== undefined) {
      windows.push(buildQuotaWindow({
        id: 'credits',
        label: 'Credits',
        usedPercent: (totalUsage / totalCredits) * 100,
      }))
    }
    return {
      ...base,
      status: windows.length > 0
        ? computeQuotaStatusFromWindows(windows)
        : computeQuotaStatusFromBalance(balance),
      windows,
      balance,
      source: 'live-api',
    }
  } catch (error) {
    return {
      ...base,
      status: 'error',
      windows: [],
      source: 'live-api',
      errorMessage: sanitizeQuotaError(error, [input.apiKey]),
    }
  }
}

function formatOpenCodePlanLabel(product: unknown): string | undefined {
  if (typeof product !== 'string') return undefined
  const trimmed = product.trim()
  if (!trimmed) return undefined
  if (trimmed.toLowerCase() === 'go') return 'Go'
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

export async function probeOpenCodeQuota(input: ProviderQuotaAdapterInput): Promise<QuotaEntry> {
  const base = baseEntry(input, 'https://opencode.ai')
  const key = input.apiKey?.trim()
  if (key && key.startsWith('oc_sk_')) {
    const headers = { authorization: `Bearer ${key}`, accept: 'application/json' }
    try {
      const [usageRes, statusRes] = await Promise.all([
        fetchJsonWithTimeout(input.fetchFn, 'https://opencode.ai/zen/go/v1/usage', headers),
        fetchJsonWithTimeout(input.fetchFn, 'https://opencode.ai/console/api/go/status', headers).catch(() => ({
          ok: false,
          status: 0,
          data: undefined,
        })),
      ])
      if (usageRes.ok) {
        const body = asRecord(usageRes.data) ?? {}
        const usage = asRecord(body.usage) ?? body
        const windows: QuotaWindow[] = []
        const specs: ReadonlyArray<{
          readonly key: string
          readonly id: string
          readonly label: string
          readonly windowSeconds: number
        }> = [
          { key: 'rolling', id: 'rolling-5h', label: '5h', windowSeconds: 18_000 },
          { key: 'weekly', id: 'weekly-7d', label: '7d', windowSeconds: 604_800 },
          { key: 'monthly', id: 'monthly-30d', label: '30d', windowSeconds: 2_592_000 },
        ]
        for (const spec of specs) {
          const rawWin = asRecord(usage[spec.key])
          if (!rawWin) continue
          const percent = asNumber(rawWin.percent ?? rawWin.used_percent ?? rawWin.usedPercent)
          if (percent === undefined) continue
          const resetAt = parseIsoTimestamp(rawWin.resetsAt ?? rawWin.resetAt ?? rawWin.resets_at)
          windows.push(buildQuotaWindow({
            id: spec.id,
            label: spec.label,
            usedPercent: percent,
            windowSeconds: spec.windowSeconds,
            ...(resetAt ? { resetAt } : {}),
          }))
        }

        const statusBody = statusRes.ok ? asRecord(statusRes.data) : undefined
        const planLabel = formatOpenCodePlanLabel(statusBody?.product)
        const renewalAt = parseIsoTimestamp(statusBody?.termEndsAt ?? statusBody?.term_ends_at)
        const details: QuotaEntryDetails | undefined = renewalAt ? { renewalAt } : undefined

        if (windows.length > 0) {
          return {
            ...base,
            ...(planLabel ? { planLabel } : {}),
            ...(details ? { details } : {}),
            status: computeQuotaStatusFromWindows(windows),
            windows,
            source: 'live-api',
          }
        }
      }
    } catch {
      // Fall through to passive telemetry or clean unsupported note.
    }
  }
  const passive = input.providerId ? openCodeAllowanceTelemetry.get(input.providerId) : undefined
  if (passive && passive.usedPercent !== undefined) {
    const windows = [buildQuotaWindow({
      id: 'opencode-allowance',
      label: 'Allowance',
      usedPercent: passive.usedPercent,
      ...(passive.resetAt ? { resetAt: passive.resetAt } : {}),
      ...(passive.detail ? { detail: passive.detail } : {}),
    })]
    return {
      ...base,
      status: computeQuotaStatusFromWindows(windows),
      windows,
      fetchedAt: passive.updatedAt,
      source: 'response-header',
    }
  }
  return {
    ...base,
    status: 'unsupported',
    windows: [],
    source: 'config',
    errorMessage: 'OpenCode Go 未公开 REST 余额接口，可在控制台查看',
  }
}

export async function probeMoonshotBalance(input: ProviderQuotaAdapterInput): Promise<QuotaEntry> {
  const base = baseEntry(input, 'https://platform.moonshot.cn/console/pay')
  if (!input.apiKey) {
    return { ...base, status: 'unauthenticated', windows: [], source: 'config' }
  }
  try {
    const res = await fetchJsonWithTimeout(input.fetchFn, 'https://api.moonshot.cn/v1/users/me/balance', {
      authorization: `Bearer ${input.apiKey}`,
      accept: 'application/json',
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
    const data = asRecord(asRecord(res.data)?.data) ?? asRecord(res.data) ?? {}
    const available = asNumber(data.available_balance) ?? 0
    const voucher = asNumber(data.voucher_balance)
    const cash = asNumber(data.cash_balance)
    const balance: QuotaBalance = {
      amount: available,
      currency: 'CNY',
      ...(voucher !== undefined ? { granted: voucher } : {}),
      ...(cash !== undefined ? { toppedUp: cash } : {}),
      label: 'Balance',
    }
    return {
      ...base,
      status: computeQuotaStatusFromBalance(balance),
      windows: [],
      balance,
      source: 'live-api',
    }
  } catch (error) {
    return {
      ...base,
      status: 'error',
      windows: [],
      source: 'live-api',
      errorMessage: sanitizeQuotaError(error, [input.apiKey]),
    }
  }
}

export async function probeSiliconFlowBalance(input: ProviderQuotaAdapterInput): Promise<QuotaEntry> {
  const base = baseEntry(input, 'https://cloud.siliconflow.cn/account/ak')
  if (!input.apiKey) {
    return { ...base, status: 'unauthenticated', windows: [], source: 'config' }
  }
  try {
    const res = await fetchJsonWithTimeout(input.fetchFn, 'https://api.siliconflow.cn/v1/user/info', {
      authorization: `Bearer ${input.apiKey}`,
      accept: 'application/json',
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
    const data = asRecord(asRecord(res.data)?.data) ?? asRecord(res.data) ?? {}
    const total = asNumber(data.totalBalance) ?? asNumber(data.balance) ?? 0
    const charge = asNumber(data.chargeBalance)
    const gift = asNumber(data.balance)
    const balance: QuotaBalance = {
      amount: total,
      currency: 'CNY',
      ...(gift !== undefined ? { granted: gift } : {}),
      ...(charge !== undefined ? { toppedUp: charge } : {}),
      label: 'Balance',
    }
    return {
      ...base,
      status: computeQuotaStatusFromBalance(balance),
      windows: [],
      balance,
      source: 'live-api',
    }
  } catch (error) {
    return {
      ...base,
      status: 'error',
      windows: [],
      source: 'live-api',
      errorMessage: sanitizeQuotaError(error, [input.apiKey]),
    }
  }
}

function portOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).port
  } catch {
    return ''
  }
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

function isArkConnectorProvider(provider: Pick<HomeConfigModelServiceProvider, 'id' | 'baseUrl'>): boolean {
  const id = provider.id.toLowerCase()
  if (id.includes('agent-plan') || id.includes('ark-connector')) return true
  const host = hostOf(provider.baseUrl)
  const port = portOf(provider.baseUrl)
  return isLoopbackHost(host) && port === '18322'
}

export function resolveArkConnectorSshHost(
  config: HomeConfig | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const raw = resolveProviderApiKey(config, 'CORDISX_ARK_CONNECTOR_SSH_HOST', env)?.trim()
  if (!raw || !SSH_HOST_RE.test(raw)) return undefined
  return raw
}

export async function runArkConnectorJson(
  args: readonly string[],
  options: {
    readonly sshHost?: string | undefined
    readonly execCommand?: ProviderExecCommandFn | undefined
  },
): Promise<{ readonly ok: boolean; readonly data: unknown; readonly errorMessage?: string }> {
  const exec = options.execCommand ?? defaultProviderExecCommand
  const tryExec = async (cmd: string, cmdArgs: readonly string[]) => {
    const res = await exec(cmd, cmdArgs, { timeoutMs: PROBE_TIMEOUT_MS })
    const stdout = res.stdout.trim()
    if (!stdout) throw new Error('Empty ark-connector output')
    return JSON.parse(stdout) as Record<string, unknown>
  }
  try {
    const parsed = await tryExec('ark-connector', args)
    if (parsed.ok === false) {
      const errObj = asRecord(parsed.error)
      return {
        ok: false,
        data: parsed,
        errorMessage: typeof errObj?.message === 'string' ? errObj.message : 'ark-connector command failed',
      }
    }
    return { ok: true, data: parsed.data ?? parsed }
  } catch (localError) {
    if (options.sshHost && SSH_HOST_RE.test(options.sshHost)) {
      try {
        const parsed = await tryExec(
          'ssh',
          ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', options.sshHost, 'ark-connector', ...args],
        )
        if (parsed.ok === false) {
          const errObj = asRecord(parsed.error)
          return {
            ok: false,
            data: parsed,
            errorMessage: typeof errObj?.message === 'string' ? errObj.message : 'ark-connector command failed',
          }
        }
        return { ok: true, data: parsed.data ?? parsed }
      } catch (sshError) {
        return { ok: false, data: undefined, errorMessage: sanitizeQuotaError(sshError) }
      }
    }
    return { ok: false, data: undefined, errorMessage: sanitizeQuotaError(localError) }
  }
}

export function parseArkConnectorUsageHistory(data: unknown): readonly QuotaHistoryPoint[] {
  const body = asRecord(data)
  const entries = Array.isArray(body?.entries) ? body.entries : []
  const points: QuotaHistoryPoint[] = []
  for (const raw of entries) {
    const item = asRecord(raw)
    if (!item) continue
    const rawDate = typeof item.date === 'string' ? item.date.trim() : ''
    const amount = asNumber(item.amount)
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(rawDate) || amount === undefined) continue
    const fetchedAt = parseIsoTimestamp(`${rawDate}T12:00:00+08:00`)
    if (!fetchedAt) continue
    points.push({
      fetchedAt,
      windows: [],
      balanceAmount: Math.round(amount * 10_000) / 10_000,
    })
  }
  return points.sort((a, b) => Date.parse(a.fetchedAt) - Date.parse(b.fetchedAt))
}

export async function probeArkConnectorQuota(input: ProviderQuotaAdapterInput): Promise<QuotaEntry> {
  const base = baseEntry(input, 'https://console.volcengine.com/ark')
  try {
    const [usageRes, planRes] = await Promise.all([
      runArkConnectorJson(['usage', '--json'], { sshHost: input.sshHost, execCommand: input.execCommand }),
      runArkConnectorJson(['plan', '--json'], { sshHost: input.sshHost, execCommand: input.execCommand }).catch(() => ({
        ok: false,
        data: undefined,
        errorMessage: undefined,
      })),
    ])
    if (!usageRes.ok) {
      const msg = usageRes.errorMessage ?? 'ark-connector unavailable'
      const unauth = /login|auth|unauthoriz|sign.?in|not logged/iu.test(msg)
      return {
        ...base,
        status: unauth ? 'unauthenticated' : 'error',
        windows: [],
        source: 'live-api',
        errorMessage: sanitizeQuotaError(msg, input.apiKey ? [input.apiKey] : []),
      }
    }
    const usageBody = asRecord(usageRes.data) ?? {}
    const rawWindows = Array.isArray(usageBody.windows) ? usageBody.windows : []
    const primary = rawWindows.map(asRecord).find(w => w?.level === 'subscribe_window')
      ?? rawWindows.map(asRecord).find(Boolean)
    const quota = asRecord(primary?.quota)
    const addon = asRecord(usageBody.addon)
    const addonQuota = asRecord(addon?.quota)
    const total = asNumber(quota?.total) ?? 0
    const used = asNumber(quota?.used) ?? 0
    const remaining = asNumber(quota?.remaining) ?? Math.max(0, total - used)
    const addonRemaining = asNumber(addonQuota?.remaining)
    const unit = typeof quota?.unit === 'string' && quota.unit.trim() ? quota.unit.trim().toUpperCase() : 'USD'
    const resetAt = parseIsoTimestamp(quota?.resetAt)
    const usedPercent = total > 0 ? (used / total) * 100 : 0

    const balance: QuotaBalance = {
      amount: Math.round(remaining * 100) / 100,
      currency: unit,
      used: Math.round(used * 10_000) / 10_000,
      ...(total > 0 ? { limit: Math.round(total * 100) / 100 } : {}),
      limitRemaining: Math.round(remaining * 100) / 100,
      ...(addonRemaining !== undefined && addonRemaining > 0
        ? { toppedUp: Math.round(addonRemaining * 100) / 100 }
        : {}),
      label: 'Agent Plan',
    }

    const windows: QuotaWindow[] = total > 0
      ? [
        buildQuotaWindow({
          id: 'subscribe-window',
          label: '30d',
          usedPercent,
          windowSeconds: 2_592_000,
          ...(resetAt ? { resetAt } : {}),
          detail: `$${remaining.toFixed(2)} / $${total.toFixed(2)}`,
        }),
      ]
      : []

    const planBody = planRes.ok ? asRecord(planRes.data) : undefined
    const planType = typeof planBody?.planType === 'string' ? planBody.planType.toLowerCase() : ''
    const planName = typeof planBody?.name === 'string' && planBody.name.trim() ? planBody.name.trim() : undefined
    const planLabel = planType.includes('team') ? 'Team' : planName
    const fetchedAt = parseIsoTimestamp(usageBody.updatedAt) ?? input.now().toISOString()

    return {
      ...base,
      fetchedAt,
      ...(planLabel ? { planLabel } : {}),
      status: windows.length > 0
        ? computeQuotaStatusFromWindows(windows)
        : computeQuotaStatusFromBalance(balance),
      windows,
      balance,
      source: 'live-api',
    }
  } catch (error) {
    return {
      ...base,
      status: 'error',
      windows: [],
      source: 'live-api',
      errorMessage: sanitizeQuotaError(error, input.apiKey ? [input.apiKey] : []),
    }
  }
}

export const DEFAULT_PROVIDER_QUOTA_ADAPTERS: readonly ProviderQuotaAdapter[] = [
  {
    key: 'ark-connector',
    matches: isArkConnectorProvider,
    probe: probeArkConnectorQuota,
  },
  {
    key: 'deepseek',
    matches: p => p.id.toLowerCase().includes('deepseek') || hostOf(p.baseUrl) === 'api.deepseek.com',
    probe: probeDeepSeekBalance,
  },
  {
    key: 'openrouter',
    matches: p => p.id.toLowerCase().includes('openrouter') || hostOf(p.baseUrl).endsWith('openrouter.ai'),
    probe: probeOpenRouterQuota,
  },
  {
    key: 'opencode',
    matches: p => p.id.toLowerCase().includes('opencode') || hostOf(p.baseUrl).endsWith('opencode.ai'),
    probe: probeOpenCodeQuota,
  },
  {
    key: 'moonshot',
    matches: p => p.id.toLowerCase().includes('moonshot') || hostOf(p.baseUrl) === 'api.moonshot.cn',
    probe: probeMoonshotBalance,
  },
  {
    key: 'siliconflow',
    matches: p => p.id.toLowerCase().includes('siliconflow') || hostOf(p.baseUrl) === 'api.siliconflow.cn',
    probe: probeSiliconFlowBalance,
  },
]

export function resolveProviderApiKey(
  config: HomeConfig | undefined,
  apiKeyEnv: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const stored = config?.environmentVariables.find(entry => entry.name === apiKeyEnv)
  if (stored !== undefined) {
    if (!stored.enabled) return undefined
    const trimmed = stored.value.trim()
    return trimmed || undefined
  }
  const envVal = env[apiKeyEnv]?.trim()
  return envVal || undefined
}

export function findProviderQuotaAdapter(
  provider: Pick<HomeConfigModelServiceProvider, 'id' | 'baseUrl'>,
  adapters: readonly ProviderQuotaAdapter[] = DEFAULT_PROVIDER_QUOTA_ADAPTERS,
): ProviderQuotaAdapter | undefined {
  return adapters.find(adapter => adapter.matches(provider))
}

export async function probeProviderQuota(params: {
  readonly provider: HomeConfigModelServiceProvider
  readonly config: HomeConfig | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchFn: ProviderFetchFn
  readonly execCommand?: ProviderExecCommandFn | undefined
  readonly now: () => Date
  readonly adapters?: readonly ProviderQuotaAdapter[]
}): Promise<QuotaEntry> {
  const adapter = findProviderQuotaAdapter(params.provider, params.adapters)
  if (!adapter) {
    return {
      id: `provider:${params.provider.id}`,
      kind: 'model-service',
      providerId: params.provider.id,
      displayName: params.provider.displayName,
      status: 'unsupported',
      windows: [],
      fetchedAt: params.now().toISOString(),
      source: 'config',
      errorMessage: 'No quota adapter registered for this provider',
    }
  }
  const apiKey = resolveProviderApiKey(params.config, params.provider.apiKeyEnv, params.env)
  const sshHost = resolveArkConnectorSshHost(params.config, params.env)
  return await adapter.probe({
    id: `provider:${params.provider.id}`,
    kind: 'model-service',
    providerId: params.provider.id,
    displayName: params.provider.displayName,
    baseUrl: params.provider.baseUrl,
    apiKey,
    ...(sshHost ? { sshHost } : {}),
    fetchFn: params.fetchFn,
    ...(params.execCommand ? { execCommand: params.execCommand } : {}),
    now: params.now,
  })
}

export async function probeAllModelServiceQuotas(params: {
  readonly config: HomeConfig | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly fetchFn: ProviderFetchFn
  readonly execCommand?: ProviderExecCommandFn | undefined
  readonly now: () => Date
  readonly adapters?: readonly ProviderQuotaAdapter[]
}): Promise<readonly QuotaEntry[]> {
  if (!params.config) return []
  const services = modelServicesOf(params.config.providers).filter(provider => provider.enabled !== false)
  const supported = services.filter(provider => findProviderQuotaAdapter(provider, params.adapters) !== undefined)
  return await Promise.all(
    supported.map(provider => probeProviderQuota({ ...params, provider })),
  )
}
