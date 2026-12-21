import type { QuotaBalance, QuotaEntry, QuotaRuntimeId, QuotaStatus } from '../../../quota/types.js'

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

export function formatQuotaBalance(balance: QuotaBalance): string {
  const currency = balance.currency.toUpperCase()
  const symbol = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : ''
  const formatted = Number.isFinite(balance.amount) ? balance.amount.toFixed(2) : '0.00'
  return symbol ? `${symbol}${formatted}` : `${formatted} ${currency}`
}

export function formatQuotaReset(resetAt: string | undefined, zh: boolean, nowMs = Date.now()): string | undefined {
  if (!resetAt) return undefined
  const targetMs = Date.parse(resetAt)
  if (!Number.isFinite(targetMs)) return undefined
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return zh ? '即将重置' : 'Resetting soon'
  const totalMinutes = Math.floor(diffMs / 60_000)
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return zh ? `${days}天${hours}小时后重置` : `Resets in ${days}d ${hours}h`
  if (hours > 0) return zh ? `${hours}小时${minutes}分钟后重置` : `Resets in ${hours}h ${minutes}m`
  return zh ? `${Math.max(1, minutes)}分钟后重置` : `Resets in ${Math.max(1, minutes)}m`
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
