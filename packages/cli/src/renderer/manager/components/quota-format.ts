import {
  inferProviderBrand,
  type ModelBrandChoice,
  type ProviderBrandChoice,
} from '../../../model-selector-branding.js'
import type { QuotaBalance, QuotaEntry, QuotaRuntimeId, QuotaStatus, QuotaWindow } from '../../../quota/types.js'

export function quotaStatusLabel(status: QuotaStatus, zh: boolean): string {
  switch (status) {
    case 'ok':
      return zh ? '正常' : 'OK'
    case 'warning':
      return zh ? '偏高' : 'High'
    case 'exhausted':
      return zh ? '已耗尽' : 'Exhausted'
    case 'unauthenticated':
      return zh ? '未登录' : 'Signed out'
    case 'unsupported':
      return zh ? '暂不支持' : 'Unsupported'
    case 'error':
      return zh ? '异常' : 'Error'
  }
}

export function quotaStatusTone(status: QuotaStatus): 'ok' | 'warning' | 'danger' | 'muted' {
  switch (status) {
    case 'ok':
      return 'ok'
    case 'warning':
      return 'warning'
    case 'exhausted':
    case 'error':
      return 'danger'
    case 'unauthenticated':
    case 'unsupported':
      return 'muted'
  }
}

export function quotaRuntimeLabel(runtime: QuotaRuntimeId | undefined): string {
  switch (runtime) {
    case 'codex':
      return 'Codex'
    case 'claude-code':
      return 'Claude Code'
    case 'agy':
      return 'AGY'
    case 'dsh':
      return 'DSH'
    default:
      return ''
  }
}

export function quotaRuntimeBrand(
  runtime: QuotaRuntimeId | undefined,
): ProviderBrandChoice | ModelBrandChoice | undefined {
  switch (runtime) {
    case 'codex':
      return 'openai'
    case 'claude-code':
      return 'claude'
    case 'agy':
      return 'antigravity'
    case 'dsh':
      return 'deepseek'
    default:
      return undefined
  }
}

export function quotaEntryBrand(entry: Pick<QuotaEntry, 'kind' | 'runtime' | 'providerId' | 'displayName'>):
  | ProviderBrandChoice
  | ModelBrandChoice
  | undefined
{
  if (entry.runtime) return quotaRuntimeBrand(entry.runtime)
  return inferProviderBrand({
    ...(entry.providerId ? { providerId: entry.providerId } : {}),
    title: entry.displayName,
  })
}

const SUBSCRIPTION_RUNTIME_PATTERN = /^[a-z0-9-]+$/u
const SUBSCRIPTION_PROFILE_PATTERN = /^[\w@.:-]{1,128}$/u

/** Parse and validate `?subscription=<runtime>:<profileId>` from a URL search string. */
export function parseSubscriptionDeepLink(
  search: string,
): { readonly runtime: string; readonly profileId: string } | undefined {
  const raw = new URLSearchParams(search).get('subscription')?.trim()
  if (!raw) return undefined
  const sep = raw.indexOf(':')
  if (sep <= 0) return undefined
  const runtime = raw.slice(0, sep)
  const profileId = raw.slice(sep + 1)
  if (!SUBSCRIPTION_RUNTIME_PATTERN.test(runtime) || !SUBSCRIPTION_PROFILE_PATTERN.test(profileId)) {
    return undefined
  }
  return { runtime, profileId }
}

/** Build the Manager Web target path for a quota entry click. */
export function quotaEntryTargetPath(
  entry: Pick<QuotaEntry, 'kind' | 'runtime' | 'profileId' | 'providerId'>,
): string | undefined {
  if (entry.kind === 'runtime-subscription' && entry.runtime) {
    return `/manager/model-services?subscription=${
      encodeURIComponent(`${entry.runtime}:${entry.profileId ?? 'default'}`)
    }`
  }
  if (entry.kind === 'model-service' && entry.providerId) {
    return `/manager/model-services/${encodeURIComponent(entry.providerId)}`
  }
  return undefined
}

export function formatQuotaBalance(balance: QuotaBalance): string {
  const currency = balance.currency.toUpperCase()
  const symbol = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : ''
  const formatted = Number.isFinite(balance.amount) ? balance.amount.toFixed(2) : '0.00'
  return symbol ? `${symbol}${formatted}` : `${formatted} ${currency}`
}

export function formatDurationShort(seconds: number, zh: boolean): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return zh ? '即将' : 'soon'
  const totalMinutes = Math.max(1, Math.floor(seconds / 60))
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return zh ? `${days}天${hours}小时` : `${days}d ${hours}h`
  if (hours > 0) return zh ? `${hours}小时${minutes}分` : `${hours}h ${minutes}m`
  return zh ? `${minutes}分钟` : `${minutes}m`
}

export function formatQuotaReset(resetAt: string | undefined, zh: boolean, nowMs = Date.now()): string | undefined {
  if (!resetAt) return undefined
  const targetMs = Date.parse(resetAt)
  if (!Number.isFinite(targetMs)) return undefined
  const diffSeconds = (targetMs - nowMs) / 1000
  if (diffSeconds <= 0) return zh ? '即将重置' : 'Resetting soon'
  return zh
    ? `${formatDurationShort(diffSeconds, true)}后重置`
    : `Resets in ${formatDurationShort(diffSeconds, false)}`
}

export function formatQuotaResetCompact(
  resetAt: string | undefined,
  zh: boolean,
  nowMs = Date.now(),
): string | undefined {
  if (!resetAt) return undefined
  const targetMs = Date.parse(resetAt)
  if (!Number.isFinite(targetMs)) return undefined
  const diffSeconds = (targetMs - nowMs) / 1000
  if (diffSeconds <= 0) return zh ? '即将重置' : 'Soon'
  return formatDurationShort(diffSeconds, zh)
}

export type QuotaPaceTone = 'comfortable' | 'steady' | 'fast' | 'exhausted'

export interface WindowBurnProjection {
  readonly windowSeconds: number
  readonly elapsedSeconds: number
  readonly remainingSeconds: number
  readonly elapsedPercent: number
  readonly burnRatePerHour?: number
  readonly burnRatePerDay?: number
  readonly paceRatio?: number
  readonly paceTone: QuotaPaceTone
  readonly projectedAtResetPercent?: number
  readonly estimatedExhaustionSeconds?: number
}

export function inferWindowSeconds(window: Pick<QuotaWindow, 'windowSeconds' | 'label'>): number | undefined {
  if (typeof window.windowSeconds === 'number' && Number.isFinite(window.windowSeconds) && window.windowSeconds > 0) {
    return window.windowSeconds
  }
  const match = /(?:^|[^a-z0-9])(\d+)\s*([hdm])(?=$|[^a-z0-9])/i.exec(window.label)
  if (!match) return undefined
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const unit = match[2]!.toLowerCase()
  if (unit === 'h') return amount * 3_600
  if (unit === 'd') return amount * 86_400
  if (unit === 'm') return amount * 60
  return undefined
}

export function computeWindowBurnProjection(
  window: QuotaWindow,
  nowMs = Date.now(),
): WindowBurnProjection | undefined {
  const windowSeconds = inferWindowSeconds(window)
  if (!windowSeconds || !window.resetAt) return undefined
  const resetMs = Date.parse(window.resetAt)
  if (!Number.isFinite(resetMs)) return undefined

  const remainingSeconds = Math.max(0, (resetMs - nowMs) / 1000)
  const elapsedSeconds = Math.max(0, Math.min(windowSeconds, windowSeconds - remainingSeconds))
  const elapsedPercent = Math.max(0, Math.min(100, (elapsedSeconds / windowSeconds) * 100))
  const used = Math.max(0, Math.min(100, window.usedPercent))

  if (used >= 100) {
    const burnRatePerHour = elapsedSeconds >= 60 ? used / (elapsedSeconds / 3_600) : undefined
    return {
      windowSeconds,
      elapsedSeconds,
      remainingSeconds,
      elapsedPercent,
      ...(burnRatePerHour !== undefined ? { burnRatePerHour, burnRatePerDay: burnRatePerHour * 24 } : {}),
      paceTone: 'exhausted',
      projectedAtResetPercent: 100,
      estimatedExhaustionSeconds: 0,
    }
  }

  if (used <= 0) {
    return {
      windowSeconds,
      elapsedSeconds,
      remainingSeconds,
      elapsedPercent,
      burnRatePerHour: 0,
      burnRatePerDay: 0,
      paceRatio: 0,
      paceTone: 'comfortable',
      projectedAtResetPercent: 0,
    }
  }

  if (elapsedSeconds < 60) {
    return {
      windowSeconds,
      elapsedSeconds,
      remainingSeconds,
      elapsedPercent,
      paceTone: 'comfortable',
    }
  }

  const elapsedHours = elapsedSeconds / 3_600
  const burnRatePerHour = used / elapsedHours
  const burnRatePerDay = burnRatePerHour * 24
  const paceRatio = elapsedPercent > 0 ? used / elapsedPercent : undefined
  const paceTone: QuotaPaceTone = paceRatio === undefined
    ? 'steady'
    : paceRatio <= 0.85
    ? 'comfortable'
    : paceRatio <= 1.1
    ? 'steady'
    : 'fast'
  const projectedAtResetPercent = burnRatePerHour * (windowSeconds / 3_600)
  const remainingPercent = Math.max(0, 100 - used)
  const estimatedExhaustionSeconds = burnRatePerHour > 0
    ? (remainingPercent / burnRatePerHour) * 3_600
    : undefined

  return {
    windowSeconds,
    elapsedSeconds,
    remainingSeconds,
    elapsedPercent,
    burnRatePerHour,
    burnRatePerDay,
    ...(paceRatio !== undefined ? { paceRatio } : {}),
    paceTone,
    projectedAtResetPercent,
    ...(estimatedExhaustionSeconds !== undefined ? { estimatedExhaustionSeconds } : {}),
  }
}

export function quotaPaceLabel(tone: QuotaPaceTone, zh: boolean): string {
  switch (tone) {
    case 'comfortable':
      return zh ? '充裕' : 'Comfortable'
    case 'steady':
      return zh ? '平稳' : 'Steady'
    case 'fast':
      return zh ? '偏快' : 'Fast'
    case 'exhausted':
      return zh ? '已耗尽' : 'Exhausted'
  }
}

export function worstQuotaAlertLevel(entries: readonly QuotaEntry[]): 'none' | 'warning' | 'exhausted' {
  let hasWarning = false
  for (const entry of entries) {
    if (entry.status === 'exhausted') return 'exhausted'
    if (entry.status === 'warning') hasWarning = true
    for (const win of entry.windows) {
      if (win.usedPercent >= 100) return 'exhausted'
      if (win.usedPercent >= 85) hasWarning = true
    }
  }
  return hasWarning ? 'warning' : 'none'
}

export function quotaErrorNote(entry: QuotaEntry, zh: boolean): string | undefined {
  if (!entry.errorMessage) return undefined
  const hasUsefulData = entry.windows.length > 0 || entry.balance !== undefined
  if (hasUsefulData && /operation was aborted|AbortError|Request timed out/i.test(entry.errorMessage)) {
    return undefined
  }
  if (entry.providerId?.toLowerCase().includes('opencode') && entry.status === 'unsupported') {
    return zh
      ? 'OpenCode Go 未公开 REST 余额接口，可在控制台查看'
      : 'OpenCode Go has no public REST balance endpoint; view in console'
  }
  return entry.errorMessage
}

export function quotaSourceLabel(source: QuotaEntry['source'], zh: boolean): string {
  switch (source) {
    case 'live-api':
      return zh ? '实时接口' : 'Live API'
    case 'local-session':
      return zh ? '本地会话' : 'Local session'
    case 'response-header':
      return zh ? '响应头' : 'Header'
    case 'config':
      return zh ? '本地配置' : 'Config'
  }
}

export function clampBarWidth(percent: number): number {
  if (!Number.isFinite(percent)) return 0
  return Math.max(0, Math.min(100, percent))
}

export function quotaWindowTone(usedPercent: number): 'ok' | 'warning' | 'danger' {
  if (usedPercent >= 100) return 'danger'
  if (usedPercent >= 85) return 'warning'
  return 'ok'
}

export function formatTimestampCompact(iso: string | undefined, locale: string): string | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return undefined
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms))
  } catch {
    return iso.slice(0, 16).replace('T', ' ')
  }
}
