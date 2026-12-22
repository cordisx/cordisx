import type { QuotaBalance, QuotaHistoryPoint, QuotaWindow } from '../../../quota/types.js'
import { computeWindowBurnProjection } from './quota-format.js'

export type QuotaCyclePaceTone = 'ok' | 'warning' | 'danger' | 'exhausted'

export interface QuotaCyclePoint {
  readonly ts: number
  readonly fetchedAt: string
  readonly usedPercent: number
  readonly remainingPercent: number
}

export interface QuotaCycleSummary {
  readonly id: string
  readonly label: string
  readonly startMs: number
  readonly endMs: number
  readonly resetAtMs?: number
  readonly isCurrent: boolean
  readonly points: readonly QuotaCyclePoint[]
  readonly peakUsedPercent: number
  readonly minRemainingPercent: number
  readonly burnRate: number
  readonly rateUnit: 'day' | 'hour'
  readonly paceTone: QuotaCyclePaceTone
}

export interface QuotaForecastSegment {
  readonly fromMs: number
  readonly fromRemainingPercent: number
  readonly toMs: number
  readonly toRemainingPercent: number
  readonly exhaustAtMs?: number
  readonly resetAtMs?: number
  readonly projectedRemainingAtReset?: number
  readonly burnRatePerUnit: number
  readonly rateUnit: 'day' | 'hour'
}

export interface QuotaCycleSeriesAnalysis {
  readonly seriesId: string
  readonly label: string
  readonly windowSeconds: number
  readonly rateUnit: 'day' | 'hour'
  readonly cycles: readonly QuotaCycleSummary[]
  readonly forecast?: QuotaForecastSegment
  readonly domainMinMs: number
  readonly domainMaxMs: number
}

export interface QuotaIntervalBucketInfo {
  readonly key: string
  readonly label: string
  readonly windowSeconds: number
  readonly rateUnit: 'day' | 'hour'
}

export interface QuotaIntervalSeriesDescriptor {
  readonly id: string
  readonly label: string
  readonly seriesName: string
  readonly windowSeconds: number
  readonly bucket: QuotaIntervalBucketInfo
}

export interface QuotaIntervalBucket {
  readonly key: string
  readonly label: string
  readonly windowSeconds: number
  readonly rateUnit: 'day' | 'hour'
  readonly series: readonly QuotaIntervalSeriesDescriptor[]
}

export interface AlignedCycleEntry {
  readonly seriesId: string
  readonly seriesName: string
  readonly seriesIndex: number
  readonly color: string
  readonly cycle: QuotaCycleSummary
}

export interface AlignedCycleColumn {
  readonly id: string
  readonly label: string
  readonly isCurrent: boolean
  readonly sortMs: number
  readonly resetAtMs?: number
  readonly entries: readonly AlignedCycleEntry[]
}

export interface CostHistoryDayPoint {
  readonly ts: number
  readonly fetchedAt: string
  readonly label: string
  readonly amount: number
}

export interface CostHistoryAnalysis {
  readonly days: readonly CostHistoryDayPoint[]
  readonly totalCost: number
  readonly avgDailyCost: number
  readonly maxCost: number
  readonly projectedCycleSpend?: number
  readonly projectedRemainingUsd?: number
  readonly daysUntilReset?: number
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

function inferWindowSeconds(label: string, explicitSeconds?: number): number {
  if (typeof explicitSeconds === 'number' && Number.isFinite(explicitSeconds) && explicitSeconds > 0) {
    return explicitSeconds
  }
  const lower = label.toLowerCase()
  const dayMatch = /(\d+)\s*d/.exec(lower)
  if (dayMatch) return Number(dayMatch[1]) * 86_400
  const hourMatch = /(\d+)\s*h/.exec(lower)
  if (hourMatch) return Number(hourMatch[1]) * 3_600
  const minMatch = /(\d+)\s*m/.exec(lower)
  if (minMatch) return Number(minMatch[1]) * 60
  return 7 * 86_400
}

export function extractQuotaSeriesName(label: string): string {
  const sepIdx = label.indexOf('·')
  if (sepIdx > 0) {
    const prefix = label.slice(0, sepIdx).trim()
    if (prefix) return prefix
  }
  return label.trim() || label
}

export function resolveQuotaIntervalBucket(win: {
  readonly id: string
  readonly label: string
  readonly windowSeconds?: number | undefined
}): QuotaIntervalBucketInfo {
  if (typeof win.windowSeconds === 'number' && Number.isFinite(win.windowSeconds) && win.windowSeconds > 0) {
    const secs = win.windowSeconds
    if (secs >= 86_400) {
      const days = Math.round(secs / 86_400)
      if (days >= 1 && Math.abs(secs - days * 86_400) <= 600) {
        return { key: `${days}d`, label: `${days}d`, windowSeconds: days * 86_400, rateUnit: 'day' }
      }
    }
    if (secs >= 3_600) {
      const hours = Math.round(secs / 3_600)
      if (hours >= 1 && Math.abs(secs - hours * 3_600) <= 120) {
        return {
          key: `${hours}h`,
          label: `${hours}h`,
          windowSeconds: hours * 3_600,
          rateUnit: hours >= 24 ? 'day' : 'hour',
        }
      }
    }
    if (secs >= 60) {
      const mins = Math.round(secs / 60)
      return { key: `${mins}m`, label: `${mins}m`, windowSeconds: mins * 60, rateUnit: 'hour' }
    }
  }

  const sepIdx = win.label.indexOf('·')
  const candidate = sepIdx > 0 ? win.label.slice(sepIdx + 1).trim() : win.label.trim()
  const unitMatch = /(?:^|[^a-z0-9])(\d+)\s*([hdm])(?=$|[^a-z0-9])/i.exec(candidate)
  if (unitMatch) {
    const amount = Number(unitMatch[1])
    const unit = unitMatch[2]!.toLowerCase()
    if (Number.isFinite(amount) && amount > 0) {
      const mult = unit === 'd' ? 86_400 : unit === 'h' ? 3_600 : 60
      const windowSeconds = amount * mult
      return {
        key: `${amount}${unit}`,
        label: `${amount}${unit}`,
        windowSeconds,
        rateUnit: windowSeconds >= 86_400 ? 'day' : 'hour',
      }
    }
  }

  const fallbackLabel = candidate || win.label.trim() || win.id
  const fallbackSecs = inferWindowSeconds(fallbackLabel)
  return {
    key: fallbackLabel.toLowerCase(),
    label: fallbackLabel,
    windowSeconds: fallbackSecs,
    rateUnit: fallbackSecs >= 86_400 ? 'day' : 'hour',
  }
}

export function groupHistorySeriesByInterval(
  points: readonly QuotaHistoryPoint[],
  activeWindows?: readonly QuotaWindow[] | undefined,
): readonly QuotaIntervalBucket[] {
  const activeById = new Map<string, QuotaWindow>()
  if (activeWindows) {
    for (const win of activeWindows) {
      activeById.set(win.id, win)
    }
  }

  const seriesMap = new Map<
    string,
    { id: string; label: string; windowSeconds?: number | undefined }
  >()
  for (const point of points) {
    for (const win of point.windows) {
      const existing = seriesMap.get(win.id)
      const activeWin = activeById.get(win.id)
      const resolvedSecs = win.windowSeconds ?? activeWin?.windowSeconds ?? existing?.windowSeconds
      if (!existing) {
        seriesMap.set(win.id, {
          id: win.id,
          label: activeWin?.label ?? win.label,
          ...(resolvedSecs !== undefined ? { windowSeconds: resolvedSecs } : {}),
        })
      } else {
        existing.label = win.label
        if (resolvedSecs !== undefined) existing.windowSeconds = resolvedSecs
      }
    }
  }

  const bucketMap = new Map<string, { info: QuotaIntervalBucketInfo; series: QuotaIntervalSeriesDescriptor[] }>()
  for (const item of seriesMap.values()) {
    const bucketInfo = resolveQuotaIntervalBucket(item)
    const descriptor: QuotaIntervalSeriesDescriptor = {
      id: item.id,
      label: item.label,
      seriesName: extractQuotaSeriesName(item.label),
      windowSeconds: bucketInfo.windowSeconds,
      bucket: bucketInfo,
    }
    let group = bucketMap.get(bucketInfo.key)
    if (!group) {
      group = { info: bucketInfo, series: [] }
      bucketMap.set(bucketInfo.key, group)
    }
    group.series.push(descriptor)
  }

  return [...bucketMap.values()]
    .map(group => ({
      key: group.info.key,
      label: group.info.label,
      windowSeconds: group.info.windowSeconds,
      rateUnit: group.info.rateUnit,
      series: group.series,
    }))
    .sort((a, b) => b.windowSeconds - a.windowSeconds)
}

export function alignSeriesCycles(
  seriesList: readonly {
    readonly seriesId: string
    readonly seriesName: string
    readonly color: string
    readonly windowSeconds: number
    readonly cycles: readonly QuotaCycleSummary[]
  }[],
  windowSeconds: number,
): readonly AlignedCycleColumn[] {
  const toleranceMs = Math.max(3_600_000, windowSeconds * 1_000 * 0.15)
  const columns: {
    id: string
    label: string
    isCurrent: boolean
    sortMs: number
    resetAtMs?: number | undefined
    entries: AlignedCycleEntry[]
  }[] = []

  seriesList.forEach((series, seriesIndex) => {
    for (const cycle of series.cycles) {
      const match = columns.find(col => {
        if (cycle.isCurrent && col.isCurrent) return true
        if (!cycle.isCurrent && !col.isCurrent) {
          if (cycle.resetAtMs !== undefined && col.resetAtMs !== undefined) {
            return Math.abs(cycle.resetAtMs - col.resetAtMs) <= toleranceMs
          }
          return col.label === cycle.label
        }
        return false
      })
      const entry: AlignedCycleEntry = {
        seriesId: series.seriesId,
        seriesName: series.seriesName,
        seriesIndex,
        color: series.color,
        cycle,
      }
      if (match) {
        match.entries.push(entry)
        if (cycle.resetAtMs !== undefined && match.resetAtMs === undefined) {
          match.resetAtMs = cycle.resetAtMs
          match.label = cycle.label
        }
        if (cycle.startMs > match.sortMs && cycle.isCurrent) {
          match.sortMs = cycle.startMs
        }
      } else {
        columns.push({
          id: `col-${columns.length}-${cycle.id}`,
          label: cycle.label,
          isCurrent: cycle.isCurrent,
          sortMs: cycle.resetAtMs ?? cycle.startMs,
          ...(cycle.resetAtMs !== undefined ? { resetAtMs: cycle.resetAtMs } : {}),
          entries: [entry],
        })
      }
    }
  })

  columns.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? 1 : -1
    return a.sortMs - b.sortMs
  })

  return columns.map(col => ({
    id: col.id,
    label: col.label,
    isCurrent: col.isCurrent,
    sortMs: col.sortMs,
    ...(col.resetAtMs !== undefined ? { resetAtMs: col.resetAtMs } : {}),
    entries: col.entries.sort((a, b) => a.seriesIndex - b.seriesIndex),
  }))
}

function formatMonthDay(ms: number): string {
  const date = new Date(ms)
  return `${date.getMonth() + 1}/${date.getDate()}`
}

function formatHourStamp(ms: number): string {
  const date = new Date(ms)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`
}

function paceToneForBurnRate(
  burnRate: number,
  windowSeconds: number,
  peakUsedPercent: number,
): QuotaCyclePaceTone {
  if (peakUsedPercent >= 99.5) return 'exhausted'
  const unitSeconds = windowSeconds >= 86_400 ? 86_400 : 3_600
  const sustainable = 100 / Math.max(0.25, windowSeconds / unitSeconds)
  const ratio = sustainable > 0 ? burnRate / sustainable : 0
  if (ratio >= 1.5) return 'danger'
  if (ratio >= 1.05) return 'warning'
  return 'ok'
}

export function analyzeQuotaWindowCycles(
  points: readonly QuotaHistoryPoint[],
  seriesId: string,
  activeWindow?: QuotaWindow,
  nowMs = Date.now(),
): QuotaCycleSeriesAnalysis | undefined {
  interface RawSample {
    readonly ts: number
    readonly fetchedAt: string
    readonly usedPercent: number
    readonly remainingPercent: number
    readonly label: string
    readonly windowSeconds?: number
    readonly resetAtMs?: number
  }

  const samples: RawSample[] = []
  let seriesLabel = activeWindow?.label ?? seriesId
  let windowSeconds = inferWindowSeconds(seriesLabel, activeWindow?.windowSeconds)

  for (const point of points) {
    const ts = Date.parse(point.fetchedAt)
    if (!Number.isFinite(ts)) continue
    const win = point.windows.find(item => item.id === seriesId)
    if (!win) continue
    seriesLabel = win.label
    if (win.windowSeconds && win.windowSeconds > 0) {
      windowSeconds = win.windowSeconds
    }
    const used = clampPct(win.usedPercent)
    const parsedReset = win.resetAt ? Date.parse(win.resetAt) : NaN
    samples.push({
      ts,
      fetchedAt: point.fetchedAt,
      usedPercent: used,
      remainingPercent: clampPct(100 - used),
      label: win.label,
      ...(win.windowSeconds ? { windowSeconds: win.windowSeconds } : {}),
      ...(Number.isFinite(parsedReset) ? { resetAtMs: parsedReset } : {}),
    })
  }

  if (samples.length === 0) return undefined
  samples.sort((a, b) => a.ts - b.ts)

  const rateUnit: 'day' | 'hour' = windowSeconds >= 86_400 ? 'day' : 'hour'
  const unitSeconds = rateUnit === 'day' ? 86_400 : 3_600
  const cycleGapMs = windowSeconds * 1_000

  const buckets: RawSample[][] = []
  for (const sample of samples) {
    const currentBucket = buckets.at(-1)
    const prev = currentBucket?.at(-1)
    if (!currentBucket || !prev) {
      buckets.push([sample])
      continue
    }
    const resetShifted = prev.resetAtMs !== undefined
      && sample.resetAtMs !== undefined
      && Math.abs(sample.resetAtMs - prev.resetAtMs) > 3_600_000
    const droppedSharply = prev.usedPercent - sample.usedPercent >= 12
    const gapExceeded = sample.ts - prev.ts > cycleGapMs * 1.05
    if (resetShifted || droppedSharply || gapExceeded) {
      buckets.push([sample])
    } else {
      currentBucket.push(sample)
    }
  }

  const activeProjection = activeWindow ? computeWindowBurnProjection(activeWindow, nowMs) : undefined
  const activeResetMs = activeWindow?.resetAt ? Date.parse(activeWindow.resetAt) : NaN

  const cycles: QuotaCycleSummary[] = buckets.map((bucket, index) => {
    const isCurrent = index === buckets.length - 1
    const first = bucket[0]!
    const last = bucket.at(-1)!
    const startMs = first.ts
    const endMs = last.ts
    const bucketResetMs = last.resetAtMs
      ?? (isCurrent && Number.isFinite(activeResetMs) ? activeResetMs : undefined)
    const peakUsedPercent = bucket.reduce((acc, item) => Math.max(acc, item.usedPercent), 0)
    const minRemainingPercent = clampPct(100 - peakUsedPercent)

    let burnRate = 0
    if (isCurrent && activeProjection) {
      burnRate = rateUnit === 'day'
        ? activeProjection.burnRatePerDay ?? 0
        : activeProjection.burnRatePerHour ?? 0
    } else if (bucketResetMs !== undefined && bucketResetMs > startMs) {
      const cycleStartApprox = bucketResetMs - cycleGapMs
      const effectiveElapsedSec = Math.max(
        unitSeconds * (rateUnit === 'day' ? 0.25 : 0.25),
        Math.min(windowSeconds, (Math.max(endMs, cycleStartApprox) - cycleStartApprox) / 1_000),
      )
      burnRate = peakUsedPercent / (effectiveElapsedSec / unitSeconds)
    } else {
      const spanUnits = Math.max(rateUnit === 'day' ? 0.5 : 0.5, (endMs - startMs) / (unitSeconds * 1_000))
      const cappedSpanUnits = isCurrent
        ? Math.min(windowSeconds / unitSeconds, spanUnits)
        : Math.max(spanUnits, Math.min(windowSeconds / unitSeconds, (windowSeconds / unitSeconds) * 0.5))
      burnRate = peakUsedPercent / Math.max(0.25, cappedSpanUnits)
    }
    const roundedRate = Math.round(Math.max(0, burnRate) * 10) / 10
    const labelStart = bucketResetMs !== undefined ? bucketResetMs - cycleGapMs : startMs
    const labelEnd = bucketResetMs !== undefined ? bucketResetMs : endMs
    const label = rateUnit === 'day'
      ? `${formatMonthDay(labelStart)}–${formatMonthDay(labelEnd)}`
      : formatHourStamp(startMs)

    return {
      id: `${seriesId}-cycle-${index}`,
      label,
      startMs,
      endMs,
      ...(bucketResetMs !== undefined ? { resetAtMs: bucketResetMs } : {}),
      isCurrent,
      points: bucket.map(item => ({
        ts: item.ts,
        fetchedAt: item.fetchedAt,
        usedPercent: item.usedPercent,
        remainingPercent: item.remainingPercent,
      })),
      peakUsedPercent,
      minRemainingPercent,
      burnRate: roundedRate,
      rateUnit,
      paceTone: paceToneForBurnRate(roundedRate, windowSeconds, peakUsedPercent),
    }
  })

  const currentCycle = cycles.at(-1)!
  const latestPoint = currentCycle.points.at(-1)!
  const ratePerUnit = currentCycle.burnRate
  let forecast: QuotaForecastSegment | undefined
  const resetAtMs = currentCycle.resetAtMs
    ?? (Number.isFinite(activeResetMs) && activeResetMs > latestPoint.ts ? activeResetMs : undefined)

  if (ratePerUnit > 0 || resetAtMs !== undefined) {
    const fallbackResetMs = resetAtMs ?? latestPoint.ts + Math.max(unitSeconds * 1_000, cycleGapMs * 0.5)
    const remainingHoursOrDays = Math.max(0, (fallbackResetMs - latestPoint.ts) / (unitSeconds * 1_000))
    const projectedUsedDrop = ratePerUnit * remainingHoursOrDays
    const projectedRemainingAtReset = clampPct(latestPoint.remainingPercent - projectedUsedDrop)
    const exhaustUnits = ratePerUnit > 0 ? latestPoint.remainingPercent / ratePerUnit : undefined
    const exhaustAtMs = exhaustUnits !== undefined && Number.isFinite(exhaustUnits)
      ? latestPoint.ts + exhaustUnits * unitSeconds * 1_000
      : undefined
    const exhaustsBeforeReset = exhaustAtMs !== undefined && exhaustAtMs < fallbackResetMs
    const toMs = exhaustsBeforeReset ? exhaustAtMs! : fallbackResetMs
    const toRemainingPercent = exhaustsBeforeReset ? 0 : projectedRemainingAtReset

    if (toMs > latestPoint.ts) {
      forecast = {
        fromMs: latestPoint.ts,
        fromRemainingPercent: latestPoint.remainingPercent,
        toMs,
        toRemainingPercent,
        ...(exhaustsBeforeReset && exhaustAtMs !== undefined ? { exhaustAtMs } : {}),
        ...(resetAtMs !== undefined ? { resetAtMs } : {}),
        projectedRemainingAtReset,
        burnRatePerUnit: ratePerUnit,
        rateUnit,
      }
    }
  }

  const domainMinMs = samples[0]!.ts
  const domainMaxMs = Math.max(
    samples.at(-1)!.ts,
    forecast?.toMs ?? samples.at(-1)!.ts,
  )

  return {
    seriesId,
    label: seriesLabel,
    windowSeconds,
    rateUnit,
    cycles,
    ...(forecast ? { forecast } : {}),
    domainMinMs,
    domainMaxMs,
  }
}

export function analyzeCostHistory(
  points: readonly QuotaHistoryPoint[],
  activeWindow?: QuotaWindow,
  balance?: QuotaBalance,
  nowMs = Date.now(),
): CostHistoryAnalysis | undefined {
  const days: CostHistoryDayPoint[] = []
  for (const pt of points) {
    if (pt.windows.length > 0 || typeof pt.balanceAmount !== 'number') continue
    const ts = Date.parse(pt.fetchedAt)
    if (!Number.isFinite(ts)) continue
    days.push({
      ts,
      fetchedAt: pt.fetchedAt,
      label: formatMonthDay(ts),
      amount: Math.max(0, pt.balanceAmount),
    })
  }
  if (days.length === 0) return undefined
  days.sort((a, b) => a.ts - b.ts)
  const totalCost = days.reduce((acc, d) => acc + d.amount, 0)
  const avgDailyCost = totalCost / Math.max(1, days.length)
  const maxCost = Math.max(0.01, ...days.map(d => d.amount))

  let projectedCycleSpend: number | undefined
  let projectedRemainingUsd: number | undefined
  let daysUntilReset: number | undefined
  if (activeWindow?.resetAt && balance?.limit !== undefined && balance.limit > 0) {
    const resetMs = Date.parse(activeWindow.resetAt)
    if (Number.isFinite(resetMs) && resetMs > nowMs) {
      daysUntilReset = (resetMs - nowMs) / 86_400_000
      const activeUsed = balance.used ?? Math.max(0, balance.limit - balance.amount)
      const activeDays = days.filter(d => d.amount > 0)
      const effectiveRate = activeDays.length > 0
        ? activeDays.reduce((acc, d) => acc + d.amount, 0) / activeDays.length
        : avgDailyCost
      projectedCycleSpend = activeUsed + effectiveRate * daysUntilReset
      projectedRemainingUsd = Math.max(0, balance.limit - projectedCycleSpend)
    }
  }

  return {
    days,
    totalCost,
    avgDailyCost,
    maxCost,
    ...(projectedCycleSpend !== undefined ? { projectedCycleSpend } : {}),
    ...(projectedRemainingUsd !== undefined ? { projectedRemainingUsd } : {}),
    ...(daysUntilReset !== undefined ? { daysUntilReset } : {}),
  }
}
