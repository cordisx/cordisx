export function formatCompactTokens(value: number): string {
  const n = Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/u, '')}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 100_000_000 ? 1 : 2).replace(/\.?0+$/u, '')}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/u, '')}K`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2).replace(/\.?0+$/u, '')}K`
  return String(n)
}

export function formatExactTokens(value: number, locale: string): string {
  const n = Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  try {
    return new Intl.NumberFormat(locale).format(n)
  } catch {
    return n.toLocaleString('en-US')
  }
}

export function formatPercent(ratio: number, digits = 1): string {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0
  if (clamped === 0) return '0%'
  if (clamped < 0.001) return '<0.1%'
  const pct = clamped * 100
  return `${pct >= 99.95 ? '100' : pct.toFixed(digits).replace(/\.0+$/u, '')}%`
}

export function formatShortDate(isoDate: string): string {
  const parts = isoDate.split('-')
  if (parts.length === 3) return `${parts[1]}-${parts[2]}`
  return isoDate
}

export function formatRelativeActivity(isoTimestamp: string, locale: string, nowMs = Date.now()): string {
  const parsed = Date.parse(isoTimestamp)
  if (!Number.isFinite(parsed)) return isoTimestamp
  const zh = locale.toLowerCase().startsWith('zh')
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000))
  if (diffSec < 60) return zh ? '刚刚' : 'Just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return zh ? `${diffMin} 分钟前` : `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return zh ? `${diffHr} 小时前` : `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 14) return zh ? `${diffDay} 天前` : `${diffDay}d ago`
  return formatShortDate(new Date(parsed).toISOString().slice(0, 10))
}
