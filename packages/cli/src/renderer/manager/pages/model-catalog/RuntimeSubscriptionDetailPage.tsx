import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from 'tdesign-react/es/button/index.js'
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
  formatQuotaBalance,
  formatQuotaReset,
  formatTimestampCompact,
  quotaErrorNote,
  quotaPaceLabel,
  quotaRuntimeBrand,
  quotaRuntimeLabel,
  quotaSourceLabel,
  quotaStatusLabel,
  quotaStatusTone,
  quotaWindowTone,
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
  const series = useMemo(() => {
    const map = new Map<string, { readonly id: string; readonly label: string }>()
    for (const point of points) {
      for (const win of point.windows) {
        if (!map.has(win.id)) map.set(win.id, { id: win.id, label: win.label })
      }
    }
    return [...map.values()]
  }, [points])

  if (points.length < 2 || series.length === 0) {
    return (
      <p className="cxr-quota-note" data-quota-history-empty="true">
        {zh
          ? '已开始记录基线采样（当前采样不足 2 次），后续刷新将自动绘制消耗趋势图。'
          : 'Baseline sampling started (fewer than 2 points). Trend chart will appear after subsequent refreshes.'}
      </p>
    )
  }

  const width = 640
  const height = 150
  const padL = 34
  const padR = 14
  const padT = 12
  const padB = 24
  const plotW = width - padL - padR
  const plotH = height - padT - padB
  const times = points.map(p => Date.parse(p.fetchedAt))
  const minT = Math.min(...times)
  const maxT = Math.max(...times)
  const spanT = Math.max(1, maxT - minT)

  const xOf = (ms: number) => padL + ((ms - minT) / spanT) * plotW
  const yOf = (pct: number) => padT + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH

  return (
    <div data-quota-history-chart="true">
      <svg
        className="cxq-history-svg"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={zh ? '历史消耗趋势图' : 'Historical usage trend chart'}
      >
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
            <text
              x={padL - 6}
              y={yOf(tick) + 3}
              fill="var(--cx-muted)"
              fontSize="10"
              textAnchor="end"
            >
              {tick}%
            </text>
          </g>
        ))}
        {series.map((s, idx) => {
          const color = SERIES_COLORS[idx % SERIES_COLORS.length]!
          const coords = points.flatMap(point => {
            const found = point.windows.find(w => w.id === s.id)
            if (!found) return []
            return [{ x: xOf(Date.parse(point.fetchedAt)), y: yOf(found.usedPercent) }]
          })
          if (coords.length < 2) return null
          const d = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ')
          const areaD = `${d} L ${coords.at(-1)!.x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${
            coords[0]!.x.toFixed(1)
          } ${(padT + plotH).toFixed(1)} Z`
          return (
            <g key={s.id}>
              <path d={areaD} fill={color} fillOpacity="0.08" />
              <path d={d} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
            </g>
          )
        })}
        <text x={padL} y={height - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="start">
          {formatTimestampCompact(points[0]?.fetchedAt, locale) ?? ''}
        </text>
        <text x={width - padR} y={height - 6} fill="var(--cx-muted)" fontSize="10" textAnchor="end">
          {formatTimestampCompact(points.at(-1)?.fetchedAt, locale) ?? ''}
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
        <span className="cxr-quota-window-val">{Math.round(win.usedPercent)}%</span>
      </div>
      <div
        className="cxr-quota-bar cxr-quota-bar--pace"
        role="progressbar"
        aria-label={`${displayName} ${win.label}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clampBarWidth(win.usedPercent))}
      >
        <span
          className="cxr-quota-bar-fill"
          data-tone={quotaWindowTone(win.usedPercent)}
          style={{ width: `${clampBarWidth(win.usedPercent)}%` }}
        />
        {projection
          ? (
            <span
              className="cxr-quota-pace-marker"
              style={{ left: `${clampBarWidth(projection.elapsedPercent)}%` }}
              title={zh
                ? `时间进度 ${Math.round(projection.elapsedPercent)}%`
                : `Time elapsed ${Math.round(projection.elapsedPercent)}%`}
              aria-hidden="true"
            />
          )
          : null}
      </div>
      <div className="cxq-pace-legend">
        <span>{zh ? `已用 ${Math.round(win.usedPercent)}%` : `Used ${Math.round(win.usedPercent)}%`}</span>
        {projection
          ? (
            <span>
              {zh
                ? `竖线：时间进度 ${Math.round(projection.elapsedPercent)}%`
                : `Marker: ${Math.round(projection.elapsedPercent)}% elapsed`}
            </span>
          )
          : null}
        {projection?.projectedAtResetPercent !== undefined && projection.paceTone !== 'exhausted'
          ? (
            <span>
              {zh
                ? `预计重置时 ${Math.round(projection.projectedAtResetPercent)}%`
                : `Projected at reset ${Math.round(projection.projectedAtResetPercent)}%`}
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
  locale,
  onBack,
  onDeleted,
  onMutated,
  showHeaderBar = false,
}: {
  readonly profile: RuntimeProfileSummary
  readonly locale: string
  readonly onBack: () => void
  readonly onDeleted: () => void
  readonly onMutated: () => void
  readonly showHeaderBar?: boolean
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const pageRef = useRef<HTMLElement>(null)
  const policy = useManagerPermissions(pageRef.current?.ownerDocument.defaultView)
  const canManage = policy.can('host.models.manage')

  const [profile, setProfile] = useState<RuntimeProfileSummary>(initialProfile)
  const [history, setHistory] = useState<readonly QuotaHistoryPoint[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loginJob, setLoginJob] = useState<RuntimeProfileLoginJob | undefined>(undefined)

  useEffect(() => {
    setProfile(initialProfile)
  }, [initialProfile])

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
        const matched = data.profiles?.find(p => p.runtime === profile.runtime && p.id === profile.id)
        if (matched) setProfile(matched)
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
    if (!loginJob || (loginJob.state !== 'starting' && loginJob.state !== 'awaiting-user')) return
    const timer = setInterval(() => {
      const fetchFn = getFetch()
      if (!fetchFn) return
      void (async () => {
        try {
          const res = await fetchFn(
            `/api/runtime-profiles/${encodeURIComponent(profile.runtime)}/${encodeURIComponent(profile.id)}/login`,
            { credentials: 'same-origin' },
          )
          if (!res.ok) return
          const payload = await res.json() as { readonly job?: RuntimeProfileLoginJob }
          if (!payload.job) return
          setLoginJob(payload.job)
          if (payload.job.state === 'succeeded') {
            await refreshProfile(true)
            onMutated()
          }
        } catch {
          // Retry next poll.
        }
      })()
    }, 2_000)
    return () => clearInterval(timer)
  }, [loginJob, onMutated, profile.id, profile.runtime, refreshProfile])

  const handleSetDefault = async () => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(profile.runtime)}/${encodeURIComponent(profile.id)}/default`,
        { method: 'POST', credentials: 'same-origin' },
      )
      if (!res.ok) {
        setError(zh ? `设为默认失败 (HTTP ${res.status})` : `Failed to set default (HTTP ${res.status})`)
        return
      }
      await refreshProfile(false)
      onMutated()
    } finally {
      setBusy(false)
    }
  }

  const handleStartLogin = async () => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(profile.runtime)}/${encodeURIComponent(profile.id)}/login`,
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
      if (payload.job) setLoginJob(payload.job)
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async () => {
    const fetchFn = getFetch()
    if (!fetchFn) return
    setBusy(true)
    setError(undefined)
    try {
      const res = await fetchFn(
        `/api/runtime-profiles/${encodeURIComponent(profile.runtime)}/${encodeURIComponent(profile.id)}`,
        { method: 'DELETE', credentials: 'same-origin' },
      )
      if (!res.ok) {
        setError(zh ? `删除账号失败 (HTTP ${res.status})` : `Failed to delete profile (HTTP ${res.status})`)
        return
      }
      onDeleted()
    } finally {
      setBusy(false)
    }
  }

  const canSetDefault = canManage && profile.runtime === 'codex' && !profile.isDefault
  const canLogin = canManage && profile.runtime === 'codex'
  const canDelete = canManage && profile.runtime === 'codex' && profile.id !== 'default' && !profile.isDefault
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
      data-runtime-subscription-detail={`${profile.runtime}:${profile.id}`}
    >
      {showHeaderBar
        ? (
          <div className="cxms-subscriptions-actions">
            <Button tag="button" size="small" variant="text" onClick={onBack}>
              <HostIcon token="back" size={14} />
              <span>{zh ? '返回模型服务' : 'Back to model services'}</span>
            </Button>
          </div>
        )
        : null}

      <div className="cxq-detail-card">
        <div className="cxq-detail-hero-top">
          <div className="cxq-detail-identity">
            <span className="cxms-sub-icon-box" aria-hidden="true">
              <ModelBrandIcon brand={quotaRuntimeBrand(profile.runtime)} kind="provider" />
            </span>
            <div>
              <div className="cxms-sub-title-row">
                <h2 className="cxq-detail-title">
                  {quotaRuntimeLabel(profile.runtime)} · {profile.displayName}
                </h2>
                {profile.isDefault ? <span className="cxr-quota-badge">{zh ? '默认' : 'Default'}</span> : null}
                {profile.planLabel ? <span className="cxr-quota-plan-pill">{profile.planLabel}</span> : null}
                {profile.runtime === 'codex' ? <span className="cxr-quota-badge">{profile.dataMode}</span> : null}
                {quota
                  ? (
                    <span className="cxr-quota-status-chip" data-tone={quotaStatusTone(quota.status)}>
                      <span className="cxr-quota-status-dot" aria-hidden="true" />
                      {quotaStatusLabel(quota.status, zh)}
                    </span>
                  )
                  : null}
              </div>
              <div className="cxms-sub-meta-row">
                {profile.accountLabel ? <span>{profile.accountLabel}</span> : null}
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

          <div className="cxq-detail-actions">
            {canSetDefault
              ? (
                <Button
                  tag="button"
                  size="small"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void handleSetDefault()}
                >
                  {zh ? '设为默认' : 'Set default'}
                </Button>
              )
              : null}
            {canLogin
              ? (
                <Button
                  tag="button"
                  size="small"
                  variant="outline"
                  disabled={busy || loginJob?.state === 'starting' || loginJob?.state === 'awaiting-user'}
                  onClick={() => void handleStartLogin()}
                >
                  {zh ? '登录账号' : 'Sign in'}
                </Button>
              )
              : null}
            <IconButton
              tag="button"
              icon="reload-plugin"
              label={zh ? '刷新额度' : 'Refresh quota'}
              loading={refreshing}
              onClick={() => void refreshProfile(true)}
            />
            {quota?.dashboardUrl
              ? (
                <a
                  className="cxr-quota-console-link"
                  href={quota.dashboardUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>{zh ? '官方控制台' : 'Console'}</span>
                  <HostIcon token="external-link" size={12} />
                </a>
              )
              : null}
            {canDelete
              ? (
                <IconButton
                  tag="button"
                  icon="delete"
                  theme="danger"
                  label={zh ? `删除 ${profile.displayName}` : `Delete ${profile.displayName}`}
                  disabled={busy}
                  onClick={() => void handleDelete()}
                />
              )
              : null}
          </div>
        </div>

        {error ? <p className="cxms-profile-error" role="alert">{error}</p> : null}
        {note ? <p className="cxr-quota-note">{note}</p> : null}

        {loginJob && loginJob.state !== 'idle'
          ? (
            <div className="cxms-profile-login-box" data-profile-login-state={loginJob.state}>
              <span>
                {loginJob.state === 'starting'
                  ? (zh ? '正在启动登录流程...' : 'Starting login flow...')
                  : loginJob.state === 'awaiting-user'
                  ? (zh ? '请在浏览器完成授权：' : 'Complete authorization in browser:')
                  : loginJob.state === 'succeeded'
                  ? (zh ? '登录成功' : 'Signed in successfully')
                  : (loginJob.message ?? (zh ? '登录失败' : 'Login failed'))}
              </span>
              {loginJob.verificationUrl
                ? (
                  <a
                    className="cxr-quota-console-link"
                    href={loginJob.verificationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <span>{loginJob.verificationUrl}</span>
                    <HostIcon token="external-link" size={11} />
                  </a>
                )
                : null}
              {loginJob.userCode ? <span className="cxms-profile-login-code">{loginJob.userCode}</span> : null}
            </div>
          )
          : null}
      </div>

      <div className="cxq-detail-card">
        <h3 className="cxq-section-title">{zh ? '配额窗口与消耗节奏' : 'Quota windows & burn projection'}</h3>
        {quota && quota.windows.length > 0
          ? quota.windows.map(win => (
            <WindowProjectionCard
              key={win.id}
              win={win}
              displayName={`${quotaRuntimeLabel(profile.runtime)} ${profile.displayName}`}
              zh={zh}
            />
          ))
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
                    <dd>{formatQuotaBalance(quota.balance)}</dd>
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
        <h3 className="cxq-section-title">{zh ? '历史消耗趋势' : 'Historical consumption trend'}</h3>
        <QuotaHistoryChart points={history} zh={zh} locale={locale} />
      </div>
    </section>
  )
}
