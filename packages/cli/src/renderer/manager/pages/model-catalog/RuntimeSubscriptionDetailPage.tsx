import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  QuotaEntry,
  QuotaHistoryPoint,
  QuotaWindow,
  RuntimeProfileLoginJob,
  RuntimeProfileSummary,
} from '../../../../quota/types.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { IconButton } from '../../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../../host-ui/ModelBrandIcon.js'
import {
  clampBarWidth,
  computeWindowBurnProjection,
  formatDurationShort,
  formatQuotaBalanceCompact,
  formatQuotaEntrySubtitle,
  formatQuotaReset,
  formatRuntimeCardTitle,
  formatTimestampCompact,
  quotaErrorNote,
  quotaPaceLabel,
  quotaRemainingTone,
  quotaRuntimeBrand,
  quotaSourceLabel,
  quotaStatusTone,
} from '../../components/quota-format.js'
import { useManagerPermissions } from '../../model/rbac-client.js'

const SERIES_COLORS = ['#16a34a', '#2563eb', '#d97706', '#7c3aed', '#0891b2'] as const

function QuotaHistoryChart({
  points,
  zh,
  locale,
}: {
  readonly points: readonly QuotaHistoryPoint[]
  readonly zh: boolean
  readonly locale: string
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | undefined>(undefined)

  const series = useMemo(() => {
    const map = new Map<string, { readonly id: string; readonly label: string }>()
    for (const point of points) {
      for (const win of point.windows) {
        if (!map.has(win.id)) map.set(win.id, { id: win.id, label: win.label })
      }
    }
    return [...map.values()]
  }, [points])

  const costPoints = useMemo(
    () => points.filter(p => p.windows.length === 0 && typeof p.balanceAmount === 'number'),
    [points],
  )

  if (series.length === 0 && costPoints.length >= 2) {
    const maxCost = Math.max(0.01, ...costPoints.map(p => p.balanceAmount ?? 0))
    const width = 640
    const height = 148
    const padL = 42
    const padR = 14
    const padT = 14
    const padB = 24
    const plotW = width - padL - padR
    const plotH = height - padT - padB
    const barW = Math.max(8, Math.min(36, plotW / costPoints.length - 8))
    return (
      <div data-quota-history-chart="cost">
        <svg
          className="cxq-history-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={zh ? '每日用量趋势' : 'Daily usage trend'}
        >
          {costPoints.map((pt, i) => {
            const val = pt.balanceAmount ?? 0
            const barH = (val / maxCost) * plotH
            const x = padL + (i + 0.5) * (plotW / costPoints.length) - barW / 2
            const y = padT + plotH - barH
            return (
              <g key={pt.fetchedAt}>
                <rect x={x} y={y} width={barW} height={Math.max(2, barH)} rx="4" fill="#16a34a" fillOpacity="0.82">
                  <title>
                    {`${formatTimestampCompact(pt.fetchedAt, locale) ?? pt.fetchedAt} · $${val.toFixed(2)}`}
                  </title>
                </rect>
              </g>
            )
          })}
          <text x={padL} y={height - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="start">
            {formatTimestampCompact(costPoints[0]?.fetchedAt, locale) ?? ''}
          </text>
          <text x={width - padR} y={height - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="end">
            {formatTimestampCompact(costPoints.at(-1)?.fetchedAt, locale) ?? ''}
          </text>
        </svg>
      </div>
    )
  }

  if (points.length < 2 || series.length === 0) {
    return (
      <p className="cxr-quota-note" data-quota-history-empty="true">
        {zh
          ? '已开始记录基线采样（当前采样不足 2 次），后续刷新将自动绘制剩余额度趋势图。'
          : 'Baseline sampling started (fewer than 2 points). Remaining-quota trend chart will appear after subsequent refreshes.'}
      </p>
    )
  }

  const width = 640
  const height = 164
  const padL = 38
  const padR = 14
  const padT = 14
  const padB = 24
  const plotW = width - padL - padR
  const plotH = height - padT - padB
  const windowPoints = points.filter(p => p.windows.length > 0)
  const times = windowPoints.map(p => Date.parse(p.fetchedAt))
  const minT = Math.min(...times)
  const maxT = Math.max(...times)
  const spanT = Math.max(1, maxT - minT)

  const xOf = (ms: number) => padL + ((ms - minT) / spanT) * plotW
  const yOf = (remPct: number) => padT + plotH - (Math.max(0, Math.min(100, remPct)) / 100) * plotH
  const hoveredPoint = hoveredIdx !== undefined ? windowPoints[hoveredIdx] : undefined

  return (
    <div className="cxq-history-wrap" data-quota-history-chart="true">
      {hoveredPoint
        ? (
          <div className="cxq-history-tooltip" data-quota-history-tooltip="true">
            {hoveredPoint.windows.map(w => {
              const used = Math.max(0, Math.min(100, Math.round(w.usedPercent)))
              const rem = Math.max(0, Math.min(100, Math.round(100 - w.usedPercent)))
              return (
                <div key={w.id}>
                  {w.label} · {zh ? `剩余 ${rem}% / 已用 ${used}%` : `${rem}% left / ${used}% used`}
                </div>
              )
            })}
          </div>
        )
        : null}
      <svg
        className="cxq-history-svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={zh ? '剩余额度历史趋势图' : 'Remaining quota history chart'}
        onMouseLeave={() => setHoveredIdx(undefined)}
      >
        <defs>
          {series.map((s, idx) => {
            const color = SERIES_COLORS[idx % SERIES_COLORS.length]!
            return (
              <linearGradient key={s.id} id={`cxq-grad-${idx}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity="0.22" />
                <stop offset="100%" stopColor={color} stopOpacity="0.02" />
              </linearGradient>
            )
          })}
        </defs>
        {[0, 50, 100].map(tick => (
          <g key={tick}>
            <line
              x1={padL}
              y1={yOf(tick)}
              x2={width - padR}
              y2={yOf(tick)}
              stroke="var(--cx-border)"
              strokeDasharray={tick === 50 ? '3 3' : undefined}
              strokeWidth="1"
            />
            <text x={padL - 6} y={yOf(tick) + 3} fill="var(--cx-muted)" fontSize="10" textAnchor="end">
              {tick}%
            </text>
          </g>
        ))}
        {series.map((s, idx) => {
          const color = SERIES_COLORS[idx % SERIES_COLORS.length]!
          const coords = windowPoints.flatMap(point => {
            const found = point.windows.find(w => w.id === s.id)
            if (!found) return []
            const rem = Math.max(0, Math.min(100, 100 - found.usedPercent))
            return [{ x: xOf(Date.parse(point.fetchedAt)), y: yOf(rem) }]
          })
          if (coords.length < 2) return null
          const d = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
          const areaD = `${d} L ${coords.at(-1)!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${
            coords[0]!.x.toFixed(1)
          } ${(padT + plotH).toFixed(1)} Z`
          return (
            <g key={s.id}>
              <path d={areaD} fill={`url(#cxq-grad-${idx})`} />
              <path d={d} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
            </g>
          )
        })}
        {windowPoints.map((pt, i) => {
          const x = xOf(Date.parse(pt.fetchedAt))
          const first = pt.windows[0]
          const rem = first ? Math.max(0, Math.min(100, Math.round(100 - first.usedPercent))) : 0
          const used = first ? Math.max(0, Math.min(100, Math.round(first.usedPercent))) : 0
          return (
            <g key={`${pt.fetchedAt}-${i}`}>
              <circle
                cx={x}
                cy={yOf(rem)}
                r={hoveredIdx === i ? 4 : 2.5}
                fill={SERIES_COLORS[0]}
                onMouseEnter={() => setHoveredIdx(i)}
              >
                <title>
                  {`${formatTimestampCompact(pt.fetchedAt, locale) ?? pt.fetchedAt} · ${
                    zh ? `剩余 ${rem}% / 已用 ${used}%` : `${rem}% left / ${used}% used`
                  }`}
                </title>
              </circle>
            </g>
          )
        })}
        <text x={padL} y={height - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="start">
          {formatTimestampCompact(windowPoints[0]?.fetchedAt, locale) ?? ''}
        </text>
        <text x={width - padR} y={height - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="end">
          {formatTimestampCompact(windowPoints.at(-1)?.fetchedAt, locale) ?? ''}
        </text>
      </svg>
      <div className="cxq-history-legend">
        {series.map((s, idx) => (
          <span key={s.id} className="cxq-history-legend-item">
            <span
              className="cxq-history-swatch"
              style={{ background: SERIES_COLORS[idx % SERIES_COLORS.length] }}
              aria-hidden="true"
            />
            <span>{s.label}</span>
          </span>
        ))}
      </div>
    </div>
  )
}

function WindowProjectionCard({
  win,
  displayName,
  zh,
}: {
  readonly win: QuotaWindow
  readonly displayName: string
  readonly zh: boolean
}) {
  const projection = computeWindowBurnProjection(win)
  const resetText = formatQuotaReset(win.resetAt, zh)
  const remPct = Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
  const usedPct = Math.max(0, Math.min(100, Math.round(win.usedPercent)))
  const tone = quotaRemainingTone(win.remainingPercent)

  const burnRateLabel = projection?.burnRatePerHour !== undefined
    ? projection.windowSeconds >= 86_400
      ? `${(projection.burnRatePerDay ?? 0).toFixed(1)}% / ${zh ? '天' : 'd'}`
      : `${projection.burnRatePerHour.toFixed(1)}% / ${zh ? '小时' : 'h'}`
    : '—'
  const paceValue = projection
    ? projection.paceRatio !== undefined
      ? `${quotaPaceLabel(projection.paceTone, zh)} (${projection.paceRatio.toFixed(2)}×)`
      : quotaPaceLabel(projection.paceTone, zh)
    : '—'
  const exhaustionText = (() => {
    if (!projection) return '—'
    if (projection.paceTone === 'exhausted') return zh ? '已耗尽' : 'Exhausted'
    if (projection.estimatedExhaustionSeconds === undefined) return zh ? '不会耗尽' : 'Won’t exhaust'
    if (projection.estimatedExhaustionSeconds >= projection.remainingSeconds) {
      return zh ? '重置前充足' : 'Lasts past reset'
    }
    return zh
      ? `约 ${formatDurationShort(projection.estimatedExhaustionSeconds, true)}后`
      : `~${formatDurationShort(projection.estimatedExhaustionSeconds, false)}`
  })()

  return (
    <div className="cxq-window-card" data-detail-window-id={win.id}>
      <div className="cxq-window-head">
        <span className="cxms-sub-name">{win.label}</span>
        <span className="cxq-window-pct-group">
          <span className="cxq-window-remaining" data-tone={tone}>
            {zh ? `剩余 ${remPct}%` : `${remPct}% left`}
          </span>
          <span className="cxq-window-used">
            {zh ? `已用 ${usedPct}%` : `${usedPct}% used`}
          </span>
        </span>
      </div>
      <div
        className="cxr-quota-bar cxr-quota-bar--pace"
        role="progressbar"
        aria-label={`${displayName} ${win.label}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clampBarWidth(win.remainingPercent))}
      >
        <span
          className="cxr-quota-bar-fill"
          data-tone={tone}
          style={{ width: `${clampBarWidth(win.remainingPercent)}%` }}
        />
        {projection
          ? (
            <span
              className="cxr-quota-pace-marker"
              style={{ left: `${clampBarWidth(100 - projection.elapsedPercent)}%` }}
              title={zh
                ? `理想剩余参考 ${Math.round(100 - projection.elapsedPercent)}%`
                : `Target remaining pace ${Math.round(100 - projection.elapsedPercent)}%`}
              aria-hidden="true"
            />
          )
          : null}
      </div>
      <div className="cxq-pace-legend">
        <span>{zh ? `剩余 ${remPct}%` : `${remPct}% left`}</span>
        {projection
          ? (
            <span>
              {zh
                ? `竖线：时间剩余 ${Math.round(100 - projection.elapsedPercent)}%`
                : `Marker: ${Math.round(100 - projection.elapsedPercent)}% time left`}
            </span>
          )
          : null}
        {projection?.projectedAtResetPercent !== undefined && projection.paceTone !== 'exhausted'
          ? (
            <span>
              {zh
                ? `预计重置时剩余 ${Math.max(0, Math.round(100 - projection.projectedAtResetPercent))}%`
                : `Projected left at reset ${Math.max(0, Math.round(100 - projection.projectedAtResetPercent))}%`}
            </span>
          )
          : null}
      </div>
      <dl className="cxq-kpi-grid">
        <div className="cxq-kpi-item">
          <dt>{zh ? '当前速率' : 'Burn rate'}</dt>
          <dd>{burnRateLabel}</dd>
        </div>
        <div className="cxq-kpi-item">
          <dt>{zh ? '消耗节奏' : 'Pace'}</dt>
          <dd>{paceValue}</dd>
        </div>
        <div className="cxq-kpi-item">
          <dt>{zh ? '耗尽预估' : 'Exhaustion ETA'}</dt>
          <dd>{exhaustionText}</dd>
        </div>
        <div className="cxq-kpi-item">
          <dt>{zh ? '距离重置' : 'Time to reset'}</dt>
          <dd>{resetText ?? '—'}</dd>
        </div>
      </dl>
    </div>
  )
}

export function RuntimeSubscriptionDetailPage({
  profile: initialProfile,
  groupedProfiles: initialGroupedProfiles,
  locale,
  onBack,
  onDeleted,
  onMutated,
  onHeaderActionsChange,
  showHeaderBar = false,
}: {
  readonly profile: RuntimeProfileSummary
  readonly groupedProfiles?: readonly RuntimeProfileSummary[]
  readonly locale: string
  readonly onBack: () => void
  readonly onDeleted: () => void
  readonly onMutated: () => void
  readonly onHeaderActionsChange?: ((actions: ReactNode) => void) | undefined
  readonly showHeaderBar?: boolean
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const pageRef = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(pageRef.current?.ownerDocument.defaultView)
  const canManage = policy.can('host.models.manage')

  const [profile, setProfile] = useState<RuntimeProfileSummary>(initialProfile)
  const [groupProfiles, setGroupProfiles] = useState<readonly RuntimeProfileSummary[]>(
    initialGroupedProfiles ?? [initialProfile],
  )
  const [history, setHistory] = useState<readonly QuotaHistoryPoint[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [busyKey, setBusyKey] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loginJobs, setLoginJobs] = useState<Readonly<Record<string, RuntimeProfileLoginJob>>>({})

  const initialGroupKey = (initialGroupedProfiles ?? [initialProfile]).map(p => `${p.runtime}:${p.id}`).join(',')
  useEffect(() => {
    setProfile(initialProfile)
    setGroupProfiles(
      initialGroupedProfiles && initialGroupedProfiles.length > 0
        ? initialGroupedProfiles
        : [initialProfile],
    )
  }, [initialProfile.runtime, initialProfile.id, initialGroupKey])

  const entryId = profile.quota?.id ?? `runtime:${profile.runtime}:${profile.id}`
  const quota: QuotaEntry | undefined = profile.quota
  const getFetch = () => {
    const view = pageRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    return view?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
  }

  const loadHistory = useCallback(async () => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    try {
      const res = await fetchFn(`/api/quotas/history?entryId=${encodeURIComponent(entryId)}`, {
        credentials: 'same-origin',
      })
      if (!res.ok) return
      const payload = await res.json() as { readonly points?: readonly QuotaHistoryPoint[] }
      if (Array.isArray(payload.points)) setHistory(payload.points)
    } catch {
      // Ignore history fetch errors.
    }
  }, [entryId])

  const refreshProfile = useCallback(async (forceRefresh = true) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    setRefreshing(true)
    setError(undefined)
    try {
      if (forceRefresh) {
        await fetchFn('/api/quotas?refresh=1', { credentials: 'same-origin' }).catch(() => undefined)
      }
      const res = await fetchFn('/api/runtime-profiles', { credentials: 'same-origin' })
      if (res.ok) {
        const data = await res.json() as { readonly profiles?: readonly RuntimeProfileSummary[] }
        if (Array.isArray(data.profiles)) {
          const matched = data.profiles.find(p => p.runtime === profile.runtime && p.id === profile.id)
          if (matched) setProfile(matched)
          setGroupProfiles(current =>
            current.map(item => data.profiles!.find(p => p.runtime === item.runtime && p.id === item.id) ?? item)
          )
        }
      }
      await loadHistory()
    } catch {
      setError(zh ? '刷新失败，请稍后重试' : 'Refresh failed')
    } finally {
      setRefreshing(false)
    }
  }, [loadHistory, profile.id, profile.runtime, zh])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  useEffect(() => {
    const active = Object.values(loginJobs).filter(
      job => job.state === 'starting' || job.state === 'awaiting-user',
    )
    if (active.length === 0) return
    const timer = setInterval(() => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      for (const job of active) {
        void (async () => {
          try {
            const res = await fetchFn(
              `/api/runtime-profiles/${encodeURIComponent(job.runtime)}/${encodeURIComponent(job.profileId)}/login`,
              { credentials: 'same-origin' },
            )
            if (!res.ok) return
            const payload = await res.json() as { readonly job?: RuntimeProfileLoginJob }
            if (!payload.job) return
            const nextJob = payload.job
            setLoginJobs(current => ({ ...current, [`${nextJob.runtime}:${nextJob.profileId}`]: nextJob }))
            if (nextJob.state === 'succeeded') {
              await refreshProfile(true)
              onMutated()
            }
          } catch {
            // Retry next poll.
          }
        })()
      }
    }, 2_000)
    return () => clearInterval(timer)
  }, [loginJobs, onMutated, refreshProfile])

  const handleSetDefault = useCallback(async (target: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = `${target.runtime}:${target.id}`
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(target.runtime)}/${encodeURIComponent(target.id)}/default`,
        { method: 'POST', credentials: 'same-origin' },
      )
      if (!res.ok) {
        setError(zh ? `设为默认失败 (HTTP ${res.status})` : `Failed to set default (HTTP ${res.status})`)
        return
      }
      await refreshProfile(false)
      onMutated()
    } finally {
      setBusyKey(undefined)
    }
  }, [onMutated, refreshProfile, zh])

  const handleStartLogin = useCallback(async (target: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = `${target.runtime}:${target.id}`
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(target.runtime)}/${encodeURIComponent(target.id)}/login`,
        { method: 'POST', credentials: 'same-origin' },
      )
      const payload = await res.json().catch(() => ({})) as {
        readonly job?: RuntimeProfileLoginJob
        readonly message?: string
        readonly error?: string
      }
      if (!res.ok) {
        setError(payload.message ?? payload.error ?? `HTTP ${res.status}`)
        return
      }
      if (payload.job) {
        setLoginJobs(current => ({ ...current, [key]: payload.job! }))
      }
    } finally {
      setBusyKey(undefined)
    }
  }, [])

  const handleDelete = useCallback(async (target: RuntimeProfileSummary) => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    const key = `${target.runtime}:${target.id}`
    setBusyKey(key)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(target.runtime)}/${encodeURIComponent(target.id)}`,
        { method: 'DELETE', credentials: 'same-origin' },
      )
      if (!res.ok) {
        setError(zh ? `删除账号失败 (HTTP ${res.status})` : `Failed to delete profile (HTTP ${res.status})`)
        return
      }
      if (target.id === profile.id || groupProfiles.length <= 1) {
        onDeleted()
        return
      }
      setGroupProfiles(current => current.filter(item => item.id !== target.id))
      onMutated()
    } finally {
      setBusyKey(undefined)
    }
  }, [groupProfiles.length, onDeleted, onMutated, profile.id, zh])

  const primaryKey = `${profile.runtime}:${profile.id}`
  const primaryJob = loginJobs[primaryKey]
  const canSetDefault = canManage && profile.runtime === 'codex' && !profile.isDefault
  const canLogin = canManage && profile.runtime === 'codex'
  const canDelete = canManage && profile.runtime === 'codex' && profile.id !== 'default' && !profile.isDefault
  const busyPrimary = busyKey === primaryKey

  const actionsRef = useRef({
    profile,
    handleStartLogin,
    handleSetDefault,
    handleDelete,
    refreshProfile,
  })
  actionsRef.current = {
    profile,
    handleStartLogin,
    handleSetDefault,
    handleDelete,
    refreshProfile,
  }

  // Push pure 32x32 icon-only actions into the top-right Host ManagerHeader!
  const headerActions = useMemo<ReactNode>(
    () => (
      <>
        {canLogin
          ? (
            <IconButton
              tag="button"
              icon="permissions"
              label={zh ? '登录账号' : 'Sign in'}
              disabled={busyPrimary || primaryJob?.state === 'starting' || primaryJob?.state === 'awaiting-user'}
              data-detail-header-login="true"
              onClick={() => void actionsRef.current.handleStartLogin(actionsRef.current.profile)}
            />
          )
          : null}
        {canSetDefault
          ? (
            <IconButton
              tag="button"
              icon="enable-plugin"
              label={zh ? '设为默认' : 'Set default'}
              disabled={busyPrimary}
              data-detail-header-default="true"
              onClick={() => void actionsRef.current.handleSetDefault(actionsRef.current.profile)}
            />
          )
          : null}
        <IconButton
          tag="button"
          icon="reload-plugin"
          label={zh ? '刷新额度' : 'Refresh quota'}
          loading={refreshing}
          data-detail-header-refresh="true"
          onClick={() => void actionsRef.current.refreshProfile(true)}
        />
        {quota?.dashboardUrl
          ? (
            <IconButton
              tag="a"
              href={quota.dashboardUrl}
              target="_blank"
              rel="noopener noreferrer"
              icon="external-link"
              label={zh ? '官方控制台' : 'Open console'}
              data-detail-header-console="true"
            />
          )
          : null}
        {canDelete
          ? (
            <IconButton
              tag="button"
              icon="delete"
              theme="danger"
              label={zh ? `删除 ${profile.displayName}` : `Delete ${profile.displayName}`}
              disabled={busyPrimary}
              data-detail-header-delete="true"
              onClick={() => void actionsRef.current.handleDelete(actionsRef.current.profile)}
            />
          )
          : null}
      </>
    ),
    [
      busyPrimary,
      canDelete,
      canLogin,
      canSetDefault,
      primaryJob?.state,
      profile.displayName,
      quota?.dashboardUrl,
      refreshing,
      zh,
    ],
  )

  useEffect(() => {
    onHeaderActionsChange?.(headerActions)
  }, [headerActions, onHeaderActionsChange])

  useEffect(() => {
    if (!onHeaderActionsChange) return
    return () => onHeaderActionsChange(undefined)
  }, [onHeaderActionsChange])

  const effectiveStatus = quota?.status ?? (profile.authStatus === 'authenticated' ? 'ok' : 'unauthenticated')
  const tone = quotaStatusTone(effectiveStatus)
  const title = formatRuntimeCardTitle(profile)
  const subtitle = formatQuotaEntrySubtitle(
    {
      ...(profile.accountLabel ? { accountLabel: profile.accountLabel } : {}),
      status: effectiveStatus,
      authStatus: profile.authStatus,
    },
    zh,
  )
  const details = quota?.details
  const hasCapacityDetails = Boolean(
    quota?.balance
      || details?.approxLocalMessages
      || details?.approxCloudMessages
      || details?.resetCreditsAvailable !== undefined
      || details?.renewalAt
      || (details?.modelGroups && details.modelGroups.length > 0),
  )
  const note = quota ? quotaErrorNote(quota, zh) : undefined

  return (
    <section
      ref={pageRef}
      className="cxr-page cxq-detail-page"
      data-runtime-subscription-detail={primaryKey}
    >
      {showHeaderBar
        ? (
          <div className="cxms-subscriptions-actions" style={{ justifyContent: 'space-between' }}>
            <IconButton
              tag="button"
              icon="back"
              label={zh ? '返回模型服务' : 'Back to model services'}
              onClick={onBack}
            />
            <div className="cxms-subscriptions-actions" data-detail-fallback-actions="true">
              {headerActions}
            </div>
          </div>
        )
        : null}

      <div className="cxq-detail-card">
        <div className="cxq-detail-identity">
          <span className="cxms-sub-icon-box" aria-hidden="true">
            <ModelBrandIcon brand={quotaRuntimeBrand(profile.runtime)} kind="provider" />
            <span className="cxr-quota-tile-dot" data-tone={tone} />
          </span>
          <div>
            <div className="cxms-sub-title-row">
              <h2 className="cxq-detail-title">{title}</h2>
              {profile.planLabel ? <span className="cxr-quota-plan-pill">{profile.planLabel}</span> : null}
            </div>
            <div className="cxms-sub-meta-row">
              {subtitle ? <span>{subtitle}</span> : null}
              {quota ? <span>{quotaSourceLabel(quota.source, zh)}</span> : null}
              {quota?.fetchedAt
                ? (
                  <span>
                    {zh ? '更新于 ' : 'Updated '}
                    {formatTimestampCompact(quota.fetchedAt, locale)}
                  </span>
                )
                : null}
            </div>
          </div>
        </div>

        {error ? <p className="cxms-profile-error" role="alert">{error}</p> : null}
        {note && effectiveStatus !== 'unauthenticated' ? <p className="cxr-quota-note">{note}</p> : null}

        {Object.values(loginJobs)
          .filter(job => job.state !== 'idle')
          .map(job => (
            <div
              key={`${job.runtime}:${job.profileId}`}
              className="cxms-profile-login-box"
              data-profile-login-state={job.state}
            >
              <span>
                {job.state === 'starting'
                  ? (zh ? '正在启动登录流程...' : 'Starting login flow...')
                  : job.state === 'awaiting-user'
                  ? (zh ? '请在浏览器完成授权：' : 'Complete authorization in browser:')
                  : job.state === 'succeeded'
                  ? (zh ? '登录成功' : 'Signed in successfully')
                  : (job.message ?? (zh ? '登录失败' : 'Login failed'))}
              </span>
              {job.verificationUrl
                ? (
                  <a
                    className="cxr-quota-console-link"
                    href={job.verificationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>{job.verificationUrl}</span>
                    <HostIcon token="external-link" size={11} />
                  </a>
                )
                : null}
              {job.userCode ? <span className="cxms-profile-login-code">{job.userCode}</span> : null}
            </div>
          ))}
      </div>

      <div className="cxq-detail-card">
        <h3 className="cxq-section-title">{zh ? '配额窗口与消耗节奏' : 'Quota windows & burn projection'}</h3>
        {quota && quota.windows.length > 0
          ? quota.windows.map(win => <WindowProjectionCard key={win.id} win={win} displayName={title} zh={zh} />)
          : <p className="cxr-quota-note">{zh ? '暂无可用配额窗口数据' : 'No quota windows available'}</p>}
      </div>

      {hasCapacityDetails
        ? (
          <div className="cxq-detail-card">
            <h3 className="cxq-section-title">{zh ? '积分与容量预估' : 'Credits & capacity'}</h3>
            <dl className="cxmsd-quota-balance-grid">
              {quota?.balance
                ? (
                  <div className="cxmsd-quota-balance-item">
                    <dt>{quota.balance.label ?? (zh ? '余额' : 'Balance')}</dt>
                    <dd>{formatQuotaBalanceCompact(quota.balance)}</dd>
                  </div>
                )
                : null}
              {details?.approxLocalMessages
                ? (
                  <div className="cxmsd-quota-balance-item">
                    <dt>{zh ? '预计本地消息数' : 'Approx. local messages'}</dt>
                    <dd>{details.approxLocalMessages[0]}–{details.approxLocalMessages[1]}</dd>
                  </div>
                )
                : null}
              {details?.approxCloudMessages
                ? (
                  <div className="cxmsd-quota-balance-item">
                    <dt>{zh ? '预计云端消息数' : 'Approx. cloud messages'}</dt>
                    <dd>{details.approxCloudMessages[0]}–{details.approxCloudMessages[1]}</dd>
                  </div>
                )
                : null}
              {details?.resetCreditsAvailable !== undefined
                ? (
                  <div className="cxmsd-quota-balance-item">
                    <dt>{zh ? '可用重置卡' : 'Reset credits'}</dt>
                    <dd>{details.resetCreditsAvailable}</dd>
                  </div>
                )
                : null}
              {details?.renewalAt
                ? (
                  <div className="cxmsd-quota-balance-item">
                    <dt>{zh ? '续期时间' : 'Renews at'}</dt>
                    <dd>{formatTimestampCompact(details.renewalAt, locale)}</dd>
                  </div>
                )
                : null}
              {details?.modelGroups && details.modelGroups.length > 0
                ? (
                  <div className="cxmsd-quota-balance-item">
                    <dt>{zh ? '模型分组' : 'Model groups'}</dt>
                    <dd>{details.modelGroups.join(' · ')}</dd>
                  </div>
                )
                : null}
            </dl>
          </div>
        )
        : null}

      <div className="cxq-detail-card">
        <h3 className="cxq-section-title">{zh ? '历史剩余额度趋势' : 'Historical remaining quota'}</h3>
        <QuotaHistoryChart points={history} zh={zh} locale={locale} />
      </div>

      {profile.runtime === 'codex' && groupProfiles.length > 0
        ? (
          <div className="cxq-detail-card" data-associated-profiles="true">
            <h3 className="cxq-section-title">{zh ? '关联配置 (Profiles)' : 'Associated profiles'}</h3>
            <div className="cxq-profiles-list">
              {groupProfiles.map(item => {
                const itemKey = `${item.runtime}:${item.id}`
                const itemBusy = busyKey === itemKey
                const itemJob = loginJobs[itemKey]
                const itemCanDefault = canManage && !item.isDefault
                const itemCanDelete = canManage && item.id !== 'default' && !item.isDefault
                return (
                  <div key={itemKey} className="cxq-profile-item" data-associated-profile-id={item.id}>
                    <div className="cxq-profile-item-info">
                      <div className="cxms-sub-title-row">
                        <span className="cxms-sub-name">{item.displayName}</span>
                        {item.isDefault ? <span className="cxr-quota-badge">{zh ? '默认' : 'Default'}</span> : null}
                        <span className="cxr-quota-badge">
                          {item.dataMode === 'host-isolated' ? (zh ? '独立' : 'isolated') : (zh ? '共享' : 'shared')}
                        </span>
                      </div>
                      <span className="cxr-quota-note">{item.id}</span>
                    </div>
                    <div className="cxq-profile-item-actions">
                      {itemCanDefault
                        ? (
                          <IconButton
                            tag="button"
                            icon="enable-plugin"
                            label={zh ? `将 ${item.displayName} 设为默认` : `Set ${item.displayName} default`}
                            disabled={itemBusy}
                            onClick={() => void handleSetDefault(item)}
                          />
                        )
                        : null}
                      {canManage
                        ? (
                          <IconButton
                            tag="button"
                            icon="permissions"
                            label={zh ? `登录 ${item.displayName}` : `Sign in ${item.displayName}`}
                            disabled={itemBusy || itemJob?.state === 'starting' || itemJob?.state === 'awaiting-user'}
                            onClick={() => void handleStartLogin(item)}
                          />
                        )
                        : null}
                      {itemCanDelete
                        ? (
                          <IconButton
                            tag="button"
                            icon="delete"
                            theme="danger"
                            label={zh ? `删除 ${item.displayName}` : `Delete ${item.displayName}`}
                            disabled={itemBusy}
                            onClick={() => void handleDelete(item)}
                          />
                        )
                        : null}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )
        : null}
    </section>
  )
}
