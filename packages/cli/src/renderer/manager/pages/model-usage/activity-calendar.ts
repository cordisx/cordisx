import {
  mergeUsageCosts,
  type UsageCostEstimate,
  type UsageOverviewDayBucket,
  type UsageOverviewRange,
} from '../../../../usage-overview-contracts.js'

const DAY_MS = 86_400_000
const CALENDAR_DAYS = 365
const EN_MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

export type UsageActivityViewMode = 'daily' | 'weekly' | 'cumulative'
export type HeatmapIntensityLevel = 0 | 1 | 2 | 3 | 4

export interface ActivityCalendarDayCell {
  readonly date: string
  readonly weekIndex: number
  readonly dayOfWeek: number
  readonly inWindow: boolean
  readonly inSelectedRange: boolean
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly turns: number
  readonly sessions: number
  readonly officialCost: UsageCostEstimate | null
  readonly platformCost: UsageCostEstimate | null
  readonly level: HeatmapIntensityLevel
}

export interface ActivityCalendarWeekBucket {
  readonly weekIndex: number
  readonly startDate: string
  readonly endDate: string
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly turns: number
  readonly sessions: number
  readonly activeDays: number
  readonly officialCost: UsageCostEstimate | null
  readonly platformCost: UsageCostEstimate | null
  readonly level: HeatmapIntensityLevel
  readonly inSelectedRange: boolean
}

export interface ActivityCalendarCumulativePoint {
  readonly date: string
  readonly dayTokens: number
  readonly cumulativeTokens: number
  readonly inSelectedRange: boolean
  readonly bucket: UsageOverviewDayBucket | null
}

export interface ActivityMonthLabel {
  readonly weekIndex: number
  readonly month: number
  readonly year: number
  readonly label: string
}

export interface ActivityCalendarMetrics {
  readonly windowTotalTokens: number
  readonly activeDays: number
  readonly longestStreak: number
  readonly currentStreak: number
  readonly peakDay: {
    readonly date: string
    readonly totalTokens: number
  } | null
}

export interface ActivityCalendarModel {
  readonly startDate: string
  readonly endDate: string
  readonly selectedRangeStartDate: string
  readonly weekCount: number
  readonly weeks: readonly (readonly ActivityCalendarDayCell[])[]
  readonly days: readonly ActivityCalendarDayCell[]
  readonly weeklyBuckets: readonly ActivityCalendarWeekBucket[]
  readonly cumulativePoints: readonly ActivityCalendarCumulativePoint[]
  readonly monthLabels: readonly ActivityMonthLabel[]
  readonly metrics: ActivityCalendarMetrics
}

/** Formats `nowMs` shifted by `tzOffsetMinutes` (`Date.getTimezoneOffset()` convention) into `YYYY-MM-DD`. */
export function formatLocalDateKey(nowMs: number, tzOffsetMinutes: number): string {
  return new Date(nowMs - tzOffsetMinutes * 60_000).toISOString().slice(0, 10)
}

export function parseIsoDateUtcMs(isoDate: string): number {
  return Date.parse(`${isoDate}T00:00:00.000Z`)
}

export function addUtcDays(isoDate: string, deltaDays: number): string {
  const base = parseIsoDateUtcMs(isoDate)
  if (!Number.isFinite(base)) return isoDate
  return new Date(base + deltaDays * DAY_MS).toISOString().slice(0, 10)
}

export function utcDayOfWeek(isoDate: string): number {
  const ms = parseIsoDateUtcMs(isoDate)
  return Number.isFinite(ms) ? new Date(ms).getUTCDay() : 0
}

export function formatMonthLabel(month: number, locale: string): string {
  const clamped = Math.max(1, Math.min(12, month))
  if (locale.toLowerCase().startsWith('zh')) return `${clamped}月`
  return EN_MONTH_SHORT[clamped - 1]!
}

/**
 * Computes a 5-stop intensity bucket (`0` empty .. `4` peak) using a p95-anchored
 * reference scale so one extreme outlier day never flattens normal active days into level 1.
 */
export function computeIntensityScaleRef(positiveValues: readonly number[]): number {
  const valid = positiveValues.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b)
  if (valid.length === 0) return 0
  if (valid.length < 4) return valid.at(-1)!
  const p95Index = Math.min(valid.length - 1, Math.floor((valid.length - 1) * 0.95))
  return valid[p95Index]!
}

export function computeIntensityLevel(value: number, scaleRef: number): HeatmapIntensityLevel {
  if (!Number.isFinite(value) || value <= 0 || scaleRef <= 0) return 0
  const ratio = Math.min(1, value / scaleRef)
  if (ratio <= 0.15) return 1
  if (ratio <= 0.4) return 2
  if (ratio <= 0.72) return 3
  return 4
}

export function selectedRangeStartFor(endDate: string, startDate: string, range: UsageOverviewRange): string {
  if (range === '24h') return endDate
  if (range === '7d') return addUtcDays(endDate, -6)
  if (range === '30d') return addUtcDays(endDate, -29)
  return startDate
}

/**
 * Computes streak & peak metrics across observed daily buckets.
 * - `longestStreak`: longest consecutive run of active days (`totalTokens > 0`) in `byDay`.
 * - `currentStreak`: consecutive run ending on `endDate`, or ending on `endDate - 1` if today has no activity yet.
 * - `peakDay`: highest-token day within `[startDate..endDate]` (tie-breaking toward the more recent date).
 */
export function computeActivityMetrics(input: {
  readonly byDay: readonly UsageOverviewDayBucket[]
  readonly startDate: string
  readonly endDate: string
}): ActivityCalendarMetrics {
  const { byDay, startDate, endDate } = input
  const activeDates: string[] = []
  const activeSet = new Set<string>()
  let windowTotalTokens = 0
  let activeDays = 0
  let peakDay: { readonly date: string; readonly totalTokens: number } | null = null

  for (const bucket of byDay) {
    if (bucket.totalTokens <= 0) continue
    if (!activeSet.has(bucket.date)) {
      activeSet.add(bucket.date)
      activeDates.push(bucket.date)
    }
    if (bucket.date >= startDate && bucket.date <= endDate) {
      windowTotalTokens += bucket.totalTokens
      activeDays += 1
      if (
        !peakDay
        || bucket.totalTokens > peakDay.totalTokens
        || (bucket.totalTokens === peakDay.totalTokens && bucket.date > peakDay.date)
      ) {
        peakDay = { date: bucket.date, totalTokens: bucket.totalTokens }
      }
    }
  }

  activeDates.sort()
  let longestStreak = 0
  let run = 0
  let prevDate: string | null = null
  for (const date of activeDates) {
    if (prevDate && addUtcDays(prevDate, 1) === date) {
      run += 1
    } else {
      run = 1
    }
    if (run > longestStreak) longestStreak = run
    prevDate = date
  }

  const yesterday = addUtcDays(endDate, -1)
  let currentStreak = 0
  let cursor: string | null = activeSet.has(endDate)
    ? endDate
    : activeSet.has(yesterday)
    ? yesterday
    : null
  while (cursor && activeSet.has(cursor)) {
    currentStreak += 1
    cursor = addUtcDays(cursor, -1)
  }

  return {
    windowTotalTokens,
    activeDays,
    longestStreak,
    currentStreak,
    peakDay,
  }
}

/**
 * Builds the complete 365-day (`7 rows × 52–53 cols`) contribution calendar model,
 * weekly aggregated buckets, cumulative growth curve, bottom month labels, and streak/peak metrics.
 */
export function buildActivityCalendarModel(input: {
  readonly byDay: readonly UsageOverviewDayBucket[]
  readonly range: UsageOverviewRange
  readonly locale: string
  readonly endDate?: string
  readonly nowMs?: number
  readonly tzOffsetMinutes?: number
}): ActivityCalendarModel {
  const tzOffset = input.tzOffsetMinutes ?? new Date().getTimezoneOffset()
  const endDate = input.endDate ?? formatLocalDateKey(input.nowMs ?? Date.now(), tzOffset)
  const startDate = addUtcDays(endDate, -(CALENDAR_DAYS - 1))
  const selectedRangeStartDate = selectedRangeStartFor(endDate, startDate, input.range)

  const bucketByDate = new Map<string, UsageOverviewDayBucket>()
  for (const bucket of input.byDay) {
    const existing = bucketByDate.get(bucket.date)
    if (!existing) {
      bucketByDate.set(bucket.date, bucket)
    } else {
      bucketByDate.set(bucket.date, {
        date: bucket.date,
        totalTokens: existing.totalTokens + bucket.totalTokens,
        inputTokens: existing.inputTokens + bucket.inputTokens,
        cachedInputTokens: existing.cachedInputTokens + bucket.cachedInputTokens,
        outputTokens: existing.outputTokens + bucket.outputTokens,
        turns: existing.turns + bucket.turns,
        sessions: existing.sessions + bucket.sessions,
        officialCost: mergeUsageCosts([
          { estimate: existing.officialCost, totalTokens: existing.totalTokens },
          { estimate: bucket.officialCost, totalTokens: bucket.totalTokens },
        ]),
        platformCost: mergeUsageCosts([
          { estimate: existing.platformCost, totalTokens: existing.totalTokens },
          { estimate: bucket.platformCost, totalTokens: bucket.totalTokens },
        ]),
      })
    }
  }

  const normalizedByDay = [...bucketByDate.values()].sort((a, b) => a.date.localeCompare(b.date))

  const gridStartDate = addUtcDays(startDate, -utcDayOfWeek(startDate))
  const gridEndDate = addUtcDays(endDate, 6 - utcDayOfWeek(endDate))
  const totalGridDays = Math.round((parseIsoDateUtcMs(gridEndDate) - parseIsoDateUtcMs(gridStartDate)) / DAY_MS) + 1
  const weekCount = Math.max(1, Math.round(totalGridDays / 7))

  const positiveDailyTotals: number[] = []
  for (let offset = 0; offset < CALENDAR_DAYS; offset += 1) {
    const date = addUtcDays(startDate, offset)
    const tokens = bucketByDate.get(date)?.totalTokens ?? 0
    if (tokens > 0) positiveDailyTotals.push(tokens)
  }
  const dailyScaleRef = computeIntensityScaleRef(positiveDailyTotals)

  const weeks: ActivityCalendarDayCell[][] = []
  const days: ActivityCalendarDayCell[] = []
  const cumulativePoints: ActivityCalendarCumulativePoint[] = []
  let runningTotal = 0

  for (let w = 0; w < weekCount; w += 1) {
    const col: ActivityCalendarDayCell[] = []
    for (let d = 0; d < 7; d += 1) {
      const date = addUtcDays(gridStartDate, w * 7 + d)
      const inWindow = date >= startDate && date <= endDate
      const inSelectedRange = inWindow && date >= selectedRangeStartDate && date <= endDate
      const bucket = inWindow ? bucketByDate.get(date) : undefined
      const totalTokens = bucket?.totalTokens ?? 0
      const cell: ActivityCalendarDayCell = {
        date,
        weekIndex: w,
        dayOfWeek: d,
        inWindow,
        inSelectedRange,
        totalTokens,
        inputTokens: bucket?.inputTokens ?? 0,
        cachedInputTokens: bucket?.cachedInputTokens ?? 0,
        outputTokens: bucket?.outputTokens ?? 0,
        turns: bucket?.turns ?? 0,
        sessions: bucket?.sessions ?? 0,
        officialCost: bucket?.officialCost ?? null,
        platformCost: bucket?.platformCost ?? null,
        level: inWindow ? computeIntensityLevel(totalTokens, dailyScaleRef) : 0,
      }
      col.push(cell)
      if (inWindow) {
        days.push(cell)
        runningTotal += totalTokens
        cumulativePoints.push({
          date,
          dayTokens: totalTokens,
          cumulativeTokens: runningTotal,
          inSelectedRange,
          bucket: bucket ?? null,
        })
      }
    }
    weeks.push(col)
  }

  // Weekly aggregated buckets
  const rawWeeks = weeks.map((col, weekIndex) => {
    const inWindowCells = col.filter(c => c.inWindow)
    const start = inWindowCells[0]?.date ?? col[0]!.date
    const end = inWindowCells.at(-1)?.date ?? col.at(-1)!.date
    let totalTokens = 0
    let inputTokens = 0
    let cachedInputTokens = 0
    let outputTokens = 0
    let turns = 0
    let sessions = 0
    let activeDays = 0
    let inSelectedRange = false
    const officialItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[] = []
    const platformItems: { readonly estimate: UsageCostEstimate | null; readonly totalTokens: number }[] = []

    for (const cell of inWindowCells) {
      totalTokens += cell.totalTokens
      inputTokens += cell.inputTokens
      cachedInputTokens += cell.cachedInputTokens
      outputTokens += cell.outputTokens
      turns += cell.turns
      sessions += cell.sessions
      if (cell.totalTokens > 0) activeDays += 1
      if (cell.inSelectedRange) inSelectedRange = true
      if (cell.totalTokens > 0 || cell.officialCost) {
        officialItems.push({ estimate: cell.officialCost, totalTokens: cell.totalTokens })
      }
      if (cell.totalTokens > 0 || cell.platformCost) {
        platformItems.push({ estimate: cell.platformCost, totalTokens: cell.totalTokens })
      }
    }
    return {
      weekIndex,
      startDate: start,
      endDate: end,
      totalTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      turns,
      sessions,
      activeDays,
      officialCost: mergeUsageCosts(officialItems),
      platformCost: mergeUsageCosts(platformItems),
      inSelectedRange,
    }
  })

  const weeklyScaleRef = computeIntensityScaleRef(rawWeeks.map(w => w.totalTokens))
  const weeklyBuckets: ActivityCalendarWeekBucket[] = rawWeeks.map(w => ({
    ...w,
    level: computeIntensityLevel(w.totalTokens, weeklyScaleRef),
  }))

  // Month labels aligned along the bottom of the grid with collision spacing
  const monthLabels: ActivityMonthLabel[] = []
  for (let w = 0; w < weekCount; w += 1) {
    const inWindowCells = weeks[w]!.filter(c => c.inWindow)
    if (inWindowCells.length === 0) continue
    if (w === 0) {
      const first = inWindowCells[0]!
      const [yearStr, monthStr] = first.date.split('-')
      const year = Number(yearStr)
      const month = Number(monthStr)
      monthLabels.push({ weekIndex: 0, month, year, label: formatMonthLabel(month, input.locale) })
      continue
    }
    const firstOfMonth = inWindowCells.find(c => c.date.endsWith('-01'))
    if (!firstOfMonth) continue
    const [yearStr, monthStr] = firstOfMonth.date.split('-')
    const year = Number(yearStr)
    const month = Number(monthStr)
    const prev = monthLabels.at(-1)
    if (prev && prev.weekIndex === 0 && w <= 2) {
      monthLabels[monthLabels.length - 1] = {
        weekIndex: w,
        month,
        year,
        label: formatMonthLabel(month, input.locale),
      }
    } else if (!prev || w - prev.weekIndex >= 3) {
      monthLabels.push({
        weekIndex: w,
        month,
        year,
        label: formatMonthLabel(month, input.locale),
      })
    }
  }

  const metrics = computeActivityMetrics({
    byDay: normalizedByDay,
    startDate,
    endDate,
  })

  return {
    startDate,
    endDate,
    selectedRangeStartDate,
    weekCount,
    weeks,
    days,
    weeklyBuckets,
    cumulativePoints,
    monthLabels,
    metrics,
  }
}
