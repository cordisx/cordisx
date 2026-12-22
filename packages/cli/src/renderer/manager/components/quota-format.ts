import {
  inferProviderBrand,
  type ModelBrandChoice,
  type ProviderBrandChoice,
} from '../../../model-selector-branding.js'
import type {
  QuotaBalance,
  QuotaEntry,
  QuotaRuntimeId,
  QuotaStatus,
  QuotaWindow,
  RuntimeProfileSummary,
} from '../../../quota/types.js'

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

/** Remaining-% tone matching Antigravity native UI: >=30% emerald, >15% amber, <=15% red. */
export function quotaRemainingTone(remainingPercent: number): 'ok' | 'warning' | 'danger' {
  if (!Number.isFinite(remainingPercent)) return 'ok'
  if (remainingPercent <= 15) return 'danger'
  if (remainingPercent < 30) return 'warning'
  return 'ok'
}

/** Sort rank keeping active/live entries first, error/unsupported middle, unauthenticated strictly bottom. */
export function quotaStatusSortRank(status: QuotaStatus | undefined): number {
  switch (status) {
    case 'ok':
    case 'warning':
    case 'exhausted':
      return 0
    case 'error':
    case 'unsupported':
      return 1
    case 'unauthenticated':
    default:
      return 2
  }
}

export function formatQuotaBalanceCompact(balance: QuotaBalance): string {
  const currency = balance.currency.toUpperCase()
  const symbol = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : ''
  const num = Number.isFinite(balance.amount) ? balance.amount : 0
  const formatted = num.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return symbol ? `${symbol}${formatted}` : `${formatted} ${currency}`
}

/**
 * Clean de-duplicated card titles:
 * `Codex`, `AGY`, `Claude Code`, `DSH` — never `AGY · AGY`, `Claude Code · Claude Code`, or `Codex · Default`.
 * Only appends ` · <displayName>` for non-default isolated accounts.
 */
export function formatRuntimeCardTitle(
  profile: Pick<RuntimeProfileSummary, 'runtime' | 'id' | 'displayName' | 'dataMode' | 'isDefault'>,
): string {
  const rtLabel = quotaRuntimeLabel(profile.runtime)
  const display = profile.displayName.trim()
  if (!rtLabel) return display || profile.id
  if (profile.runtime !== 'codex') return rtLabel
  const lower = display.toLowerCase()
  if (profile.isDefault || profile.id === 'default' || lower === 'default' || lower === 'codex') {
    return rtLabel
  }
  if (profile.dataMode === 'host-isolated' && display) {
    return `${rtLabel} · ${display}`
  }
  return rtLabel
}

/** Quiet de-duplicated entry title for Popover rows (never `Codex (Default)`). */
export function formatQuotaEntryTitle(
  entry: Pick<QuotaEntry, 'runtime' | 'profileId' | 'displayName'>,
): string {
  if (!entry.runtime) return entry.displayName
  const rtLabel = quotaRuntimeLabel(entry.runtime)
  if (!rtLabel) return entry.displayName
  if (entry.runtime !== 'codex') return rtLabel
  if (!entry.profileId || entry.profileId === 'default') return rtLabel
  const cleaned = entry.displayName.replace(/^Codex\s*[·(]\s*/i, '').replace(/\)$/, '').trim()
  if (!cleaned || cleaned.toLowerCase() === 'default') return rtLabel
  return `${rtLabel} · ${cleaned}`
}

/** Quiet subtitle: email when authenticated, `未登录`/`Signed out` when unauthenticated, never raw English errors. */
export function formatQuotaEntrySubtitle(
  input: {
    readonly accountLabel?: string
    readonly status?: QuotaStatus
    readonly authStatus?: RuntimeProfileSummary['authStatus']
  },
  zh: boolean,
): string | undefined {
  if (input.accountLabel?.trim()) return input.accountLabel.trim()
  if (input.status === 'unauthenticated' || input.authStatus === 'unauthenticated') {
    return zh ? '未登录' : 'Signed out'
  }
  return undefined
}

export interface AggregatedRuntimeGroup {
  readonly key: string
  readonly runtime: QuotaRuntimeId
  readonly primary: RuntimeProfileSummary
  readonly profiles: readonly RuntimeProfileSummary[]
}

/**
 * Aggregate same-account runtime profiles into ONE row per account.
 * Groups by `(runtime, normalizedAccountLabel)` when authenticated, OR `(runtime, 'shared')` when shared.
 */
export function aggregateRuntimeProfiles(
  profiles: readonly RuntimeProfileSummary[],
): readonly AggregatedRuntimeGroup[] {
  const buckets = new Map<string, RuntimeProfileSummary[]>()
  const order: string[] = []
  for (const profile of profiles) {
    const acct = profile.accountLabel?.trim().toLowerCase()
    const key = acct
      ? `${profile.runtime}:acct:${acct}`
      : profile.dataMode === 'shared'
      ? `${profile.runtime}:shared`
      : `${profile.runtime}:id:${profile.id}`
    let list = buckets.get(key)
    if (!list) {
      list = []
      buckets.set(key, list)
      order.push(key)
    }
    list.push(profile)
  }

  const groups: AggregatedRuntimeGroup[] = []
  for (const key of order) {
    const list = buckets.get(key)!
    const primary = list.find(p => p.isDefault)
      ?? list.find(p => (p.quota?.windows.length ?? 0) > 0 || p.quota?.balance !== undefined)
      ?? list[0]!
    groups.push({ key, runtime: primary.runtime, primary, profiles: list })
  }

  return groups.sort((a, b) => {
    const rankA = quotaStatusSortRank(
      a.primary.quota?.status ?? (a.primary.authStatus === 'authenticated' ? 'ok' : 'unauthenticated'),
    )
    const rankB = quotaStatusSortRank(
      b.primary.quota?.status ?? (b.primary.authStatus === 'authenticated' ? 'ok' : 'unauthenticated'),
    )
    return rankA - rankB
  })
}

export interface GroupedQuotaWindowItem {
  readonly window: QuotaWindow
  readonly shortLabel: string
}

export interface QuotaWindowGroup {
  readonly key: string
  readonly brands: readonly (ProviderBrandChoice | ModelBrandChoice)[]
  readonly items: readonly GroupedQuotaWindowItem[]
}

function parseWindowGroup(
  win: QuotaWindow,
): {
  readonly groupKey: string
  readonly brands: readonly (ProviderBrandChoice | ModelBrandChoice)[]
  readonly shortLabel: string
} {
  const sepIdx = win.label.indexOf('·')
  if (sepIdx > 0) {
    const prefix = win.label.slice(0, sepIdx).trim().toLowerCase()
    const suffix = win.label.slice(sepIdx + 1).trim() || win.label
    if (prefix.includes('gemini')) {
      return { groupKey: 'gemini', brands: ['gemini'], shortLabel: suffix }
    }
    if (prefix.includes('claude') && prefix.includes('gpt')) {
      return { groupKey: 'claude-gpt', brands: ['claude', 'openai'], shortLabel: suffix }
    }
    if (prefix.includes('claude')) {
      return { groupKey: 'claude', brands: ['claude'], shortLabel: suffix }
    }
    if (prefix.includes('gpt') || prefix.includes('openai')) {
      return { groupKey: 'openai', brands: ['openai'], shortLabel: suffix }
    }
    return { groupKey: prefix, brands: [], shortLabel: suffix }
  }
  return { groupKey: 'default', brands: [], shortLabel: win.label }
}

/**
 * Return false when a quota group belongs solely to the owning runtime/provider
 * so we do not show a redundant prefix icon (e.g. Gemini inside AGY).
 */
export function shouldShowQuotaGroupBrands(
  ownerBrand: ProviderBrandChoice | ModelBrandChoice | undefined,
  groupBrands: readonly (ProviderBrandChoice | ModelBrandChoice)[],
): boolean {
  if (groupBrands.length === 0) return false
  if (groupBrands.length === 1 && ownerBrand !== undefined) {
    const brand = groupBrands[0]
    if (brand === ownerBrand) return false
    if (ownerBrand === 'antigravity' && brand === 'gemini') return false
  }
  return true
}

/** Group windows by model family (e.g. Gemini, Claude/GPT) and order shorter windows (`5h`) before longer (`7d`/`30d`). */
export function groupQuotaWindows(windows: readonly QuotaWindow[]): readonly QuotaWindowGroup[] {
  const map = new Map<
    string,
    { brands: readonly (ProviderBrandChoice | ModelBrandChoice)[]; items: GroupedQuotaWindowItem[] }
  >()
  for (const win of windows) {
    const parsed = parseWindowGroup(win)
    let entry = map.get(parsed.groupKey)
    if (!entry) {
      entry = { brands: parsed.brands, items: [] }
      map.set(parsed.groupKey, entry)
    }
    entry.items.push({ window: win, shortLabel: parsed.shortLabel })
  }
  const result: QuotaWindowGroup[] = []
  for (const [key, value] of map.entries()) {
    value.items.sort((a, b) => {
      const sa = inferWindowSeconds(a.window) ?? Number.MAX_SAFE_INTEGER
      const sb = inferWindowSeconds(b.window) ?? Number.MAX_SAFE_INTEGER
      return sa - sb
    })
    result.push({ key, brands: value.brands, items: value.items })
  }
  return result
}
