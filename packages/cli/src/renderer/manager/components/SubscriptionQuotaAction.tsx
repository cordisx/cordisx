import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CordisXSessionPrincipalV1 } from '../../../cli/manager-auth-principal.js'
import type { QuotaEntry, QuotaSnapshot } from '../../../quota/types.js'
import { HostThemeProjection } from '../../host-theme.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { IconButton } from '../../host-ui/IconButton.js'
import { ModelBrandIcon } from '../../host-ui/ModelBrandIcon.js'
import type { ManagerNavRailPosition } from '../model/ui-preferences.js'
import {
  clampBarWidth,
  formatQuotaBalance,
  formatQuotaResetCompact,
  quotaEntryBrand,
  quotaEntryTargetPath,
  quotaErrorNote,
  quotaStatusLabel,
  quotaStatusTone,
  quotaWindowTone,
  worstQuotaAlertLevel,
} from './quota-format.js'

type PrincipalWindow = Window & {
  readonly __cordisxSessionPrincipalV1?: CordisXSessionPrincipalV1
}

function ClockMiniIcon() {
  return (
    <svg className="cxr-quota-mini-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 4.8V8l2.2 1.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function WalletMiniIcon() {
  return (
    <svg className="cxr-quota-mini-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="3.5" width="12" height="9" rx="2" stroke="currentColor" strokeWidth="1.4" />
      <path d="M10.5 8h3.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="11" cy="8" r="0.6" fill="currentColor" />
    </svg>
  )
}

function isLiveEntry(entry: QuotaEntry): boolean {
  return entry.windows.length > 0 || entry.balance !== undefined
}

function QuotaEntryCard({
  entry,
  zh,
  onSelect,
}: {
  readonly entry: QuotaEntry
  readonly zh: boolean
  readonly onSelect: (entry: QuotaEntry) => void
}) {
  const note = quotaErrorNote(entry, zh)
  const brand = quotaEntryBrand(entry)
  const compact = !isLiveEntry(entry)
  const tone = quotaStatusTone(entry.status)

  return (
    <div
      className="cxr-quota-item"
      data-quota-entry-id={entry.id}
      data-quota-status={entry.status}
      data-compact={compact ? 'true' : undefined}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(entry)}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(entry)
      }}
    >
      <div className="cxr-quota-item-head">
        <span className="cxr-quota-brand-tile" aria-hidden="true">
          <ModelBrandIcon brand={brand} kind="provider" />
        </span>
        <div className="cxr-quota-item-heading">
          <div className="cxr-quota-item-top">
            <span className="cxr-quota-item-name">{entry.displayName}</span>
            {entry.planLabel ? <span className="cxr-quota-plan-pill">{entry.planLabel}</span> : null}
            <span className="cxr-quota-status-chip" data-tone={tone}>
              <span className="cxr-quota-status-dot" data-tone={tone} aria-hidden="true" />
              {quotaStatusLabel(entry.status, zh)}
            </span>
          </div>
          {entry.accountLabel
            ? <span className="cxr-quota-item-account">{entry.accountLabel}</span>
            : null}
        </div>
      </div>

      {entry.balance
        ? (
          <div className="cxr-quota-balance-row">
            <span className="cxr-quota-meta-label">
              <WalletMiniIcon />
              <span>{entry.balance.label ?? (zh ? '余额' : 'Balance')}</span>
            </span>
            <span className="cxr-quota-balance-amount">{formatQuotaBalance(entry.balance)}</span>
          </div>
        )
        : null}

      {entry.windows.length > 0
        ? (
          <div className="cxr-quota-windows">
            {entry.windows.map(win => {
              const resetCompact = formatQuotaResetCompact(win.resetAt, zh)
              return (
                <div key={win.id} className="cxr-quota-window">
                  <div className="cxr-quota-window-row">
                    <span className="cxr-quota-window-label">
                      <span>{win.label}</span>
                      {resetCompact
                        ? (
                          <span className="cxr-quota-reset-meta">
                            <ClockMiniIcon />
                            {resetCompact}
                          </span>
                        )
                        : null}
                    </span>
                    <span className="cxr-quota-window-val">{Math.round(win.usedPercent)}%</span>
                  </div>
                  <div
                    className="cxr-quota-bar"
                    role="progressbar"
                    aria-label={`${entry.displayName} ${win.label}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(clampBarWidth(win.usedPercent))}
                  >
                    <span
                      className="cxr-quota-bar-fill"
                      data-tone={quotaWindowTone(win.usedPercent)}
                      style={{ width: `${clampBarWidth(win.usedPercent)}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        )
        : null}

      {note && compact ? <p className="cxr-quota-note cxr-quota-note-compact">{note}</p> : null}
    </div>
  )
}

function SubscriptionQuotaPopover({
  anchor,
  compact,
  surface,
  navPosition,
  zh,
  snapshot,
  loading,
  error,
  onRefresh,
  onManage,
  onOpenEntry,
  onClose,
}: {
  readonly anchor: HTMLButtonElement
  readonly compact: boolean
  readonly surface: 'standalone' | 'pane' | 'modal'
  readonly navPosition: ManagerNavRailPosition
  readonly zh: boolean
  readonly snapshot: QuotaSnapshot | undefined
  readonly loading: boolean
  readonly error: string | undefined
  readonly onRefresh: () => void
  readonly onManage: () => void
  readonly onOpenEntry: (entry: QuotaEntry) => void
  readonly onClose: (restoreFocus: boolean) => void
}) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const opensUpward = surface !== 'pane' && (compact || navPosition === 'bottom')
  const placement = opensUpward
    ? 'top'
    : navPosition === 'top' && surface !== 'pane'
    ? 'bottom'
    : 'right'
  const [positionStyle, setPositionStyle] = useState<CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
  })

  useLayoutEffect(() => {
    const node = popoverRef.current
    if (!node) return
    const projection = new HostThemeProjection(node.ownerDocument)
    const detach = projection.attach(node)
    return () => {
      detach()
      projection.dispose()
    }
  }, [])

  useLayoutEffect(() => {
    const updatePosition = () => {
      const view = anchor.ownerDocument.defaultView
      if (!view) return
      const rect = anchor.getBoundingClientRect()
      const popover = popoverRef.current
      const popWidth = Math.max(popover?.offsetWidth || 336, 280)
      const popHeight = popover?.offsetHeight || 280
      const margin = 8
      const viewportW = view.innerWidth || 1024
      const viewportH = view.innerHeight || 768

      if (opensUpward) {
        const left = Math.max(margin, Math.min(rect.right - popWidth, viewportW - popWidth - margin))
        const bottom = Math.max(margin, Math.min(viewportH - rect.top + margin, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          bottom: `${Math.round(bottom)}px`,
          visibility: 'visible',
        })
      } else if (navPosition === 'top' && surface !== 'pane') {
        const left = Math.max(margin, Math.min(rect.right - popWidth, viewportW - popWidth - margin))
        const top = Math.max(margin, Math.min(rect.bottom + margin, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          top: `${Math.round(top)}px`,
          visibility: 'visible',
        })
      } else {
        const left = Math.min(rect.right + margin, viewportW - popWidth - margin)
        const bottom = Math.max(margin, Math.min(viewportH - rect.bottom, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(Math.max(margin, left))}px`,
          bottom: `${Math.round(bottom)}px`,
          visibility: 'visible',
        })
      }
    }
    updatePosition()
    const view = anchor.ownerDocument.defaultView
    view?.addEventListener('resize', updatePosition)
    return () => view?.removeEventListener('resize', updatePosition)
  }, [anchor, opensUpward, navPosition, surface, snapshot?.entries.length, loading])

  useEffect(() => {
    const doc = anchor.ownerDocument
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose(true)
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (target && !popoverRef.current?.contains(target) && !anchor.contains(target)) {
        onClose(false)
      }
    }
    doc.addEventListener('keydown', onKeyDown)
    doc.addEventListener('pointerdown', onPointerDown)
    return () => {
      doc.removeEventListener('keydown', onKeyDown)
      doc.removeEventListener('pointerdown', onPointerDown)
    }
  }, [anchor, onClose])

  const entries = snapshot?.entries ?? []
  const sortedEntries = [
    ...entries.filter(isLiveEntry),
    ...entries.filter(item => !isLiveEntry(item)),
  ]

  return createPortal(
    <div
      ref={popoverRef}
      className="cxr-quota-popover"
      role="dialog"
      aria-label={zh ? '订阅额度' : 'Subscription quotas'}
      data-quota-popover="true"
      data-popover-placement={placement}
      style={positionStyle}
    >
      <div className="cxr-quota-popover-body">
        {error ? <p className="cxr-quota-note">{error}</p> : null}
        {!snapshot && loading
          ? <p className="cxr-quota-empty">{zh ? '正在加载额度...' : 'Loading quotas...'}</p>
          : null}
        {snapshot && sortedEntries.length === 0
          ? <p className="cxr-quota-empty">{zh ? '暂无可显示的订阅或余额数据' : 'No quota data available'}</p>
          : null}
        {sortedEntries.map(entry => <QuotaEntryCard key={entry.id} entry={entry} zh={zh} onSelect={onOpenEntry} />)}
      </div>
      <div className="cxr-quota-popover-footer">
        <button
          type="button"
          className="cxr-quota-manage-btn"
          data-quota-manage-link="true"
          onClick={onManage}
        >
          <span className="cxr-quota-manage-btn-left">
            <HostIcon token="models-read" size={14} />
            <span>{zh ? '管理订阅与多账号' : 'Manage subscriptions & accounts'}</span>
          </span>
          <HostIcon token="external-link" size={12} />
        </button>
        <IconButton
          tag="button"
          icon="reload-plugin"
          className="cxr-quota-footer-refresh"
          data-quota-refresh="true"
          label={zh ? '刷新额度' : 'Refresh quotas'}
          disabled={loading}
          loading={loading}
          onClick={onRefresh}
        />
      </div>
    </div>,
    anchor.ownerDocument.body,
  )
}

/** Default navigation fallback when `SubscriptionQuotaAction` is rendered without `onOpenEntry`. */
export function navigateToQuotaEntry(
  entry: QuotaEntry,
  view: Window | null | undefined,
  onNavigateManage: () => void,
): void {
  const targetPath = quotaEntryTargetPath(entry)
  if (targetPath && view?.location?.assign) {
    view.location.assign(targetPath)
    return
  }
  onNavigateManage()
}

/** App-rail icon button + portal popover showing live runtime subscription quotas and model-service balances. */
export function SubscriptionQuotaAction({
  compact,
  surface,
  navPosition = 'left',
  zh,
  railExpanded,
  onNavigateManage,
  onOpenEntry,
}: {
  readonly compact: boolean
  readonly surface: 'standalone' | 'pane' | 'modal'
  readonly navPosition?: ManagerNavRailPosition
  readonly zh: boolean
  readonly railExpanded: boolean
  readonly onNavigateManage: () => void
  readonly onOpenEntry?: (entry: QuotaEntry) => void
}) {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [snapshot, setSnapshot] = useState<QuotaSnapshot | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const win = (triggerRef.current?.ownerDocument.defaultView
    ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
  const isGuestReadOnly = win?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly'

  const loadQuotas = useCallback(async (forceRefresh = false) => {
    const view = (triggerRef.current?.ownerDocument.defaultView
      ?? (typeof window !== 'undefined' ? window : null)) as PrincipalWindow | null
    if (view?.__cordisxSessionPrincipalV1?.mode === 'guest-readonly') return
    const fetchFn = view?.fetch ?? (typeof fetch === 'function' ? fetch : undefined)
    if (!fetchFn) return
    setLoading(true)
    setError(undefined)
    try {
      const url = forceRefresh ? '/api/quotas?refresh=1' : '/api/quotas'
      const res = await fetchFn(url, { credentials: 'same-origin' })
      if (!res.ok) {
        setError(zh ? `额度加载失败 (HTTP ${res.status})` : `Failed to load quotas (HTTP ${res.status})`)
        return
      }
      const data = await res.json() as QuotaSnapshot
      if (data && Array.isArray(data.entries)) {
        setSnapshot(data)
      }
    } catch {
      setError(zh ? '额度接口暂不可用' : 'Quota endpoint unavailable')
    } finally {
      setLoading(false)
    }
  }, [zh])

  useEffect(() => {
    if (isGuestReadOnly || !open) return
    void loadQuotas(false)
  }, [isGuestReadOnly, open, loadQuotas])

  if (isGuestReadOnly) return null

  const alertLevel = worstQuotaAlertLevel(snapshot?.entries ?? [])
  const label = zh ? '订阅额度' : 'Subscription quotas'

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="cxr-application-action cxr-quota-trigger"
        data-standalone-quota-trigger="true"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <HostIcon token="overview" surfaceToken="host:analytics" state={open ? 'active' : 'default'} />
        {alertLevel !== 'none'
          ? <span className="cxr-quota-dot" data-level={alertLevel} aria-hidden="true" />
          : null}
        {railExpanded ? <span className="cxr-application-label">{label}</span> : null}
      </button>
      {open && triggerRef.current
        ? (
          <SubscriptionQuotaPopover
            anchor={triggerRef.current}
            compact={compact}
            surface={surface}
            navPosition={navPosition}
            zh={zh}
            snapshot={snapshot}
            loading={loading}
            error={error}
            onRefresh={() => void loadQuotas(true)}
            onManage={() => {
              setOpen(false)
              onNavigateManage()
            }}
            onOpenEntry={entry => {
              setOpen(false)
              if (onOpenEntry) {
                onOpenEntry(entry)
                return
              }
              const view = triggerRef.current?.ownerDocument.defaultView
                ?? (typeof window !== 'undefined' ? window : null)
              navigateToQuotaEntry(entry, view, onNavigateManage)
            }}
            onClose={restoreFocus => {
              setOpen(false)
              if (restoreFocus) triggerRef.current?.focus()
            }}
          />
        )
        : null}
    </>
  )
}
