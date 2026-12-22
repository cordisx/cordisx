export type QuotaEntryKind = 'runtime-subscription' | 'model-service'

export type QuotaRuntimeId = 'codex' | 'claude-code' | 'agy' | 'dsh'

export type QuotaStatus =
  | 'ok'
  | 'warning'
  | 'exhausted'
  | 'unauthenticated'
  | 'unsupported'
  | 'error'

export type QuotaSource =
  | 'live-api'
  | 'local-session'
  | 'response-header'
  | 'config'

export interface QuotaWindow {
  readonly id: string
  readonly label: string
  readonly usedPercent: number
  readonly remainingPercent: number
  readonly windowSeconds?: number
  readonly resetAfterSeconds?: number
  readonly resetAt?: string
  readonly detail?: string
}

export interface QuotaBalance {
  readonly amount: number
  readonly currency: string
  readonly granted?: number
  readonly toppedUp?: number
  readonly used?: number
  readonly limit?: number
  readonly limitRemaining?: number
  readonly label?: string
}

export interface QuotaEntryDetails {
  readonly approxLocalMessages?: readonly [number, number]
  readonly approxCloudMessages?: readonly [number, number]
  readonly resetCreditsAvailable?: number
  readonly renewalAt?: string
  readonly modelGroups?: readonly string[]
}

export interface QuotaHistoryWindowPoint {
  readonly id: string
  readonly label: string
  readonly usedPercent: number
  readonly windowSeconds?: number
  readonly resetAt?: string
}

export interface QuotaHistoryPoint {
  readonly fetchedAt: string
  readonly windows: readonly QuotaHistoryWindowPoint[]
  readonly balanceAmount?: number
}

export interface QuotaEntry {
  readonly id: string
  readonly kind: QuotaEntryKind
  readonly runtime?: QuotaRuntimeId
  readonly profileId?: string
  readonly aliasProfileIds?: readonly string[]
  readonly providerId?: string
  readonly displayName: string
  readonly accountLabel?: string
  readonly planLabel?: string
  readonly status: QuotaStatus
  readonly windows: readonly QuotaWindow[]
  readonly balance?: QuotaBalance
  readonly details?: QuotaEntryDetails
  readonly fetchedAt: string
  readonly source: QuotaSource
  readonly dashboardUrl?: string
  readonly errorMessage?: string
}

export interface QuotaSnapshot {
  readonly entries: readonly QuotaEntry[]
  readonly fetchedAt: string
  readonly cached: boolean
  readonly stale?: boolean
}

export type RuntimeProfileDataMode = 'shared' | 'host-isolated'

export type RuntimeProfileAuthStatus =
  | 'authenticated'
  | 'unauthenticated'
  | 'unknown'

export interface RuntimeProfileSummary {
  readonly runtime: QuotaRuntimeId
  readonly id: string
  readonly displayName: string
  readonly dataMode: RuntimeProfileDataMode
  readonly isDefault: boolean
  readonly authStatus: RuntimeProfileAuthStatus
  readonly accountLabel?: string
  readonly planLabel?: string
  readonly quota?: QuotaEntry
}

export type RuntimeProfileLoginState =
  | 'idle'
  | 'starting'
  | 'awaiting-user'
  | 'succeeded'
  | 'failed'
  | 'timeout'

export interface RuntimeProfileLoginJob {
  readonly runtime: QuotaRuntimeId
  readonly profileId: string
  readonly state: RuntimeProfileLoginState
  readonly verificationUrl?: string
  readonly userCode?: string
  readonly message?: string
  readonly startedAt: string
  readonly updatedAt: string
  readonly finishedAt?: string
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10))
}

export function buildQuotaWindow(input: {
  readonly id: string
  readonly label: string
  readonly usedPercent: number
  readonly windowSeconds?: number
  readonly resetAfterSeconds?: number
  readonly resetAt?: string
  readonly detail?: string
}): QuotaWindow {
  const usedPercent = clampPercent(input.usedPercent)
  const remainingPercent = clampPercent(100 - usedPercent)
  return {
    id: input.id,
    label: input.label,
    usedPercent,
    remainingPercent,
    ...(typeof input.windowSeconds === 'number' && Number.isFinite(input.windowSeconds) && input.windowSeconds > 0
      ? { windowSeconds: input.windowSeconds }
      : {}),
    ...(typeof input.resetAfterSeconds === 'number' && Number.isFinite(input.resetAfterSeconds)
        && input.resetAfterSeconds >= 0
      ? { resetAfterSeconds: input.resetAfterSeconds }
      : {}),
    ...(input.resetAt ? { resetAt: input.resetAt } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
  }
}

export function computeQuotaStatusFromWindows(
  windows: readonly QuotaWindow[],
  fallback: QuotaStatus = 'ok',
): QuotaStatus {
  if (windows.length === 0) return fallback
  const maxUsed = windows.reduce((acc, w) => Math.max(acc, w.usedPercent), 0)
  if (maxUsed >= 100) return 'exhausted'
  if (maxUsed >= 85) return 'warning'
  return 'ok'
}

export function computeQuotaStatusFromBalance(balance: QuotaBalance): QuotaStatus {
  if (balance.amount <= 0) return 'exhausted'
  if (typeof balance.limit === 'number' && balance.limit > 0) {
    const used = balance.used ?? Math.max(0, balance.limit - (balance.limitRemaining ?? balance.amount))
    const usedPercent = (used / balance.limit) * 100
    if (usedPercent >= 100) return 'exhausted'
    if (usedPercent >= 85) return 'warning'
  }
  return 'ok'
}

export function parseIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 10_000_000_000 ? value : value * 1000
    return new Date(ms).toISOString()
  }
  return undefined
}

export function sanitizeQuotaError(error: unknown, secrets: readonly string[] = []): string {
  const raw = error instanceof Error ? error.message : String(error ?? 'Unknown error')
  let sanitized = raw.replaceAll(/[\r\n\t]+/g, ' ').trim().slice(0, 240)
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      sanitized = sanitized.replaceAll(secret, '[redacted]')
    }
  }
  sanitized = sanitized
    .replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replaceAll(/\b(sk-[A-Za-z0-9_-]{8,}|oc_sk_[A-Za-z0-9_-]{6,})/g, '[redacted]')
  return sanitized || 'Request failed'
}
