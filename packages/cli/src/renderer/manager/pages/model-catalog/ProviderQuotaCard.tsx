import { useCallback, useEffect, useRef, useState } from 'react'
import type { CordisXSessionPrincipalV1 } from '../../../../cli/manager-auth-principal.js'
import type { QuotaEntry, QuotaHistoryPoint } from '../../../../quota/types.js'
import { HostIcon } from '../../../host-ui/HostIcon.js'
import { QuotaHistoryChart } from '../../components/QuotaHistoryChart.js'
import {
  clampBarWidth,
  computeWindowBurnProjection,
  formatDurationShort,
  formatQuotaBalanceCompact,
  formatQuotaReset,
  quotaErrorNote,
  quotaPaceLabel,
  quotaRemainingTone,
  quotaSourceLabel,
  quotaStatusLabel,
  quotaStatusTone,
} from '../../components/quota-format.js'

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

export function ProviderQuotaCard({
  providerId,
  locale,
  embedded = false,
}: {
  readonly providerId: string
  readonly locale: string
  readonly embedded?: boolean
}) {
  const zh = locale.toLowerCase().startsWith('zh')
  const sectionRef = useRef<HTMLElement>(null)
  const [entry, setEntry] = useState<QuotaEntry | undefined>(undefined)
  const [historyPoints, setHistoryPoints] = useState<readonly QuotaHistoryPoint[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const win = (sectionRef.current?.ownerDocument.defaultView
    ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
  const isGuestReadOnly = win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'

  const loadQuota = useCallback(async (forceRefresh = false) => {
    const view = sectionRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const fetchFn = view?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
    if (!fetchFn || isGuestReadOnly) return
    setLoading(true)
    setError(undefined)
    try {
      const qs = forceRefresh ? '?refresh=1' : ''
      const [res, histRes] = await Promise.all([
        fetchFn(`/api/model-services/${encodeURIComponent(providerId)}/quota${qs}`, {
          credentials: 'same-origin',
        }),
        fetchFn(`/api/quotas/history?entryId=${encodeURIComponent(`provider:${providerId}`)}`, {
          credentials: 'same-origin',
        }).catch(() => undefined),
      ])
      if (!res.ok) {
        setError(zh ? `余额查询失败 (HTTP ${res.status})` : `Failed to load quota (HTTP ${res.status})`)
        return
      }
      const data = await res.json() as QuotaEntry
      if (data && typeof data === 'object' && 'status' in data) {
        setEntry(data)
      }
      if (histRes?.ok) {
        const hist = await histRes.json().catch(() => undefined) as { readonly points?: unknown } | undefined
        if (Array.isArray(hist?.points)) {
          setHistoryPoints(hist.points as QuotaHistoryPoint[])
        }
      }
    } catch {
      setError(zh ? '余额接口暂不可用' : 'Quota endpoint unavailable')
    } finally {
      setLoading(false)
    }
  }, [isGuestReadOnly, providerId, zh])

  useEffect(() => {
    if (isGuestReadOnly) return
    void loadQuota(false)
    const view = sectionRef.current?.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const doc = view?.document ?? (typeof document !== 'undefined' ? document : null)
    if (!view || !doc) return
    const onFocus = () => void loadQuota(false)
    const onVisibility = () => {
      if (doc.visibilityState === 'visible') void loadQuota(false)
    }
    view.addEventListener('focus', onFocus)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      view.removeEventListener('focus', onFocus)
      doc.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isGuestReadOnly, loadQuota])

  if (isGuestReadOnly) return null

  const note = entry ? quotaErrorNote(entry, zh) : undefined
  const balance = entry?.balance

  return (
    <section
      ref={sectionRef}
      className={embedded
        ? 'cxmsd-section cxmsd-quota-card cxmsd-quota-card--embedded'
        : 'cxmsd-section cxmsd-quota-card'}
      data-provider-quota-card={providerId}
      aria-label={zh ? '余额与额度' : 'Balance & Quota'}
    >
      <div className="cxmsd-section-header">
        <div className="cxms-subscriptions-actions">
          {embedded ? null : <h3 className="cxmsd-section-title">{zh ? '余额与额度' : 'Balance & Quota'}</h3>}
          {entry
            ? (
              <span className="cxr-quota-badge" data-tone={quotaStatusTone(entry.status)}>
                {quotaStatusLabel(entry.status, zh)}
              </span>
            )
            : null}
          {entry
            ? <span className="cxr-quota-note">{quotaSourceLabel(entry.source, zh)}</span>
            : null}
        </div>
        <div className="cxms-subscriptions-actions">
          {entry?.dashboardUrl
            ? (
              <a
                className="cxr-quota-console-link"
                href={entry.dashboardUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-provider-quota-console-link="true"
              >
                <span>{zh ? '控制台查看' : 'Open console'}</span>
                <HostIcon token="external-link" size={12} />
              </a>
            )
            : null}
        </div>
      </div>

      {error ? <p className="cxms-profile-error" role="alert">{error}</p> : null}
      {!entry && loading
        ? <p className="cxr-quota-note">{zh ? '正在查询余额...' : 'Loading balance...'}</p>
        : null}

      {balance
        ? (
          <dl className="cxmsd-quota-balance-grid">
            <div className="cxmsd-quota-balance-item">
              <dt>{balance.label ?? (zh ? '可用余额' : 'Available balance')}</dt>
              <dd data-provider-quota-amount="true">{formatQuotaBalanceCompact(balance)}</dd>
            </div>
            {balance.granted !== undefined
              ? (
                <div className="cxmsd-quota-balance-item">
                  <dt>{zh ? '赠送余额' : 'Granted'}</dt>
                  <dd>{formatQuotaBalanceCompact({ amount: balance.granted, currency: balance.currency })}</dd>
                </div>
              )
              : null}
            {balance.toppedUp !== undefined
              ? (
                <div className="cxmsd-quota-balance-item">
                  <dt>{zh ? '充值余额' : 'Topped up'}</dt>
                  <dd>{formatQuotaBalanceCompact({ amount: balance.toppedUp, currency: balance.currency })}</dd>
                </div>
              )
              : null}
            {balance.used !== undefined
              ? (
                <div className="cxmsd-quota-balance-item">
                  <dt>{zh ? '已使用' : 'Used'}</dt>
                  <dd>{formatQuotaBalanceCompact({ amount: balance.used, currency: balance.currency })}</dd>
                </div>
              )
              : null}
            {balance.limit !== undefined
              ? (
                <div className="cxmsd-quota-balance-item">
                  <dt>{zh ? '额度上限' : 'Limit'}</dt>
                  <dd>{formatQuotaBalanceCompact({ amount: balance.limit, currency: balance.currency })}</dd>
                </div>
              )
              : null}
          </dl>
        )
        : null}

      {entry?.windows.map(win => {
        const resetLabel = formatQuotaReset(win.resetAt, zh)
        const remPct = Math.max(0, Math.min(100, Math.round(win.remainingPercent)))
        const usedPct = Math.max(0, Math.min(100, Math.round(win.usedPercent)))
        const tone = quotaRemainingTone(win.remainingPercent)
        const projection = computeWindowBurnProjection(win)
        const rateSummary = projection?.burnRatePerHour !== undefined
          ? projection.windowSeconds >= 86_400
            ? `${(projection.burnRatePerDay ?? 0).toFixed(1)}%/${zh ? '天' : 'd'}`
            : `${projection.burnRatePerHour.toFixed(1)}%/${zh ? '时' : 'h'}`
          : undefined
        const etaSummary = projection && projection.paceTone !== 'exhausted'
            && projection.estimatedExhaustionSeconds !== undefined
            && projection.estimatedExhaustionSeconds < projection.remainingSeconds
          ? (zh
            ? `预计约 ${formatDurationShort(projection.estimatedExhaustionSeconds, true)}耗尽`
            : `ETA ~${formatDurationShort(projection.estimatedExhaustionSeconds, false)}`)
          : undefined
        return (
          <div key={win.id} className="cxr-quota-window">
            <div className="cxr-quota-window-row">
              <span>
                {win.label}
                {resetLabel ? ` · ${resetLabel}` : ''}
                {win.detail ? ` (${win.detail})` : ''}
              </span>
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
              aria-label={`${providerId} ${win.label}`}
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
                    aria-hidden="true"
                  />
                )
                : null}
            </div>
            {projection
              ? (
                <div className="cxq-pace-legend">
                  <span>{quotaPaceLabel(projection.paceTone, zh)}</span>
                  {rateSummary ? <span>{rateSummary}</span> : null}
                  {etaSummary ? <span>{etaSummary}</span> : null}
                </div>
              )
              : null}
          </div>
        )
      })}

      {historyPoints.length > 0
        ? (
          <div className="cxmsd-quota-history">
            <h4 className="cxq-section-title">{zh ? '历史消耗' : 'Usage History'}</h4>
            <QuotaHistoryChart
              points={historyPoints}
              activeWindows={entry?.windows}
              balance={entry?.balance}
              zh={zh}
              locale={locale}
            />
          </div>
        )
        : null}

      {note ? <p className="cxr-quota-note">{note}</p> : null}
    </section>
  )
}
