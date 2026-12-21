import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { HostThemeProjection } from '../../host-theme.js'
import { HostIcon } from '../../host-ui/HostIcon.js'
import { type AppWindowHostLike, useAppWindowShellMode } from './AppWindowTitlebar.js'
import type { ManagerNavRailPosition } from '../model/ui-preferences.js'

export type PwaUpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'update-available' | 'error'

export type PwaUpdateReason = 'version-changed' | 'service-worker' | 'manifest-changed' | 'shell-changed'

export interface PwaUpdateCheckResult {
  readonly status: 'up-to-date' | 'update-available' | 'error'
  readonly reason?: PwaUpdateReason
  readonly checkedAt: number
}

export interface PwaUpdateBaseline {
  readonly initialVersion: string
  manifestFingerprint?: string
  shellFingerprint?: string
}

interface ServiceWorkerRegistrationLike {
  readonly waiting?: unknown
  readonly installing?: unknown
  readonly active?: unknown
  update?(): Promise<unknown>
  addEventListener?(type: 'updatefound', listener: () => void): void
  removeEventListener?(type: 'updatefound', listener: () => void): void
}

interface FetchResponseLike {
  readonly ok: boolean
  readonly headers?: {
    get?(name: string): string | null
  }
  text?(): Promise<string>
}

export interface PwaUpdateHostLike extends AppWindowHostLike {
  readonly navigator?: AppWindowHostLike['navigator'] & {
    readonly serviceWorker?: {
      getRegistrations?(): Promise<readonly ServiceWorkerRegistrationLike[]>
    }
  }
  readonly location?: {
    reload?(): void
  }
  fetch?(input: string, init?: { readonly method?: string; readonly cache?: RequestCache }): Promise<FetchResponseLike>
}

function readHeader(response: FetchResponseLike, name: string): string | undefined {
  const value = response.headers?.get?.(name)?.trim()
  return value ? value : undefined
}

async function fetchManifestFingerprint(win: PwaUpdateHostLike): Promise<{ ok: true; value: string } | { ok: false }> {
  if (!win.fetch) return { ok: false }
  try {
    const response = await win.fetch('/manifest.webmanifest', { method: 'GET', cache: 'no-store' })
    if (!response.ok) return { ok: false }
    const etag = readHeader(response, 'etag')
    if (etag) return { ok: true, value: `etag:${etag}` }
    const lastModified = readHeader(response, 'last-modified')
    if (lastModified) return { ok: true, value: `lm:${lastModified}` }
    if (response.text) {
      const body = await response.text()
      if (body) return { ok: true, value: `body:${body}` }
    }
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

async function fetchShellFingerprint(win: PwaUpdateHostLike): Promise<{ ok: true; value: string } | { ok: false }> {
  if (!win.fetch) return { ok: false }
  try {
    const response = await win.fetch('/', { method: 'HEAD', cache: 'no-store' })
    if (!response.ok) return { ok: false }
    const etag = readHeader(response, 'etag')
    if (etag) return { ok: true, value: `etag:${etag}` }
    const lastModified = readHeader(response, 'last-modified')
    if (lastModified) return { ok: true, value: `lm:${lastModified}` }
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

/** Capture initial manifest and shell document fingerprints once when the PWA starts. */
export async function capturePwaUpdateBaseline(
  win: PwaUpdateHostLike,
  initialVersion: string,
): Promise<PwaUpdateBaseline> {
  const [manifest, shell] = await Promise.all([
    fetchManifestFingerprint(win),
    fetchShellFingerprint(win),
  ])
  return {
    initialVersion,
    ...(manifest.ok ? { manifestFingerprint: manifest.value } : {}),
    ...(shell.ok ? { shellFingerprint: shell.value } : {}),
  }
}

/**
 * Pure-frontend PWA freshness check:
 * 1) runtime version drift vs mounted version,
 * 2) Service Worker registration update / staged waiting or installing worker,
 * 3) `/manifest.webmanifest` and shell document (`HEAD /`) fingerprint changes.
 */
export async function checkForPwaUpdate(
  win: PwaUpdateHostLike,
  baseline: PwaUpdateBaseline,
  currentVersion: string,
): Promise<PwaUpdateCheckResult> {
  const checkedAt = Date.now()
  if (currentVersion !== baseline.initialVersion) {
    return { status: 'update-available', reason: 'version-changed', checkedAt }
  }

  let anySignalSucceeded = false

  const getRegistrations = win.navigator?.serviceWorker?.getRegistrations
  if (getRegistrations) {
    try {
      const registrations = await getRegistrations.call(win.navigator!.serviceWorker)
      anySignalSucceeded = true
      await Promise.all(
        registrations.map(async (reg) => {
          try {
            await reg.update?.()
          } catch {
            /* Individual worker update errors must not abort the overall check. */
          }
        }),
      )
      if (registrations.some(reg => reg.waiting != null || reg.installing != null)) {
        return { status: 'update-available', reason: 'service-worker', checkedAt }
      }
    } catch {
      /* Fall through to manifest/shell fingerprint probes. */
    }
  }

  const [manifest, shell] = await Promise.all([
    fetchManifestFingerprint(win),
    fetchShellFingerprint(win),
  ])

  if (manifest.ok) {
    anySignalSucceeded = true
    if (baseline.manifestFingerprint !== undefined && manifest.value !== baseline.manifestFingerprint) {
      return { status: 'update-available', reason: 'manifest-changed', checkedAt }
    }
    if (baseline.manifestFingerprint === undefined) {
      baseline.manifestFingerprint = manifest.value
    }
  }

  if (shell.ok) {
    anySignalSucceeded = true
    if (baseline.shellFingerprint !== undefined && shell.value !== baseline.shellFingerprint) {
      return { status: 'update-available', reason: 'shell-changed', checkedAt }
    }
    if (baseline.shellFingerprint === undefined) {
      baseline.shellFingerprint = shell.value
    }
  }

  if (!anySignalSucceeded) {
    return { status: 'error', checkedAt }
  }
  return { status: 'up-to-date', checkedAt }
}

/** Refresh Service Worker registrations cleanly and reload the PWA window without clearing auth state. */
export async function applyPwaUpdate(win: PwaUpdateHostLike): Promise<void> {
  const getRegistrations = win.navigator?.serviceWorker?.getRegistrations
  if (getRegistrations) {
    try {
      const registrations = await getRegistrations.call(win.navigator!.serviceWorker)
      await Promise.all(
        registrations.map(async (reg) => {
          try {
            await reg.update?.()
          } catch {
            /* Ignore update failures before reloading. */
          }
        }),
      )
    } catch {
      /* Ignore registration query failures before reloading. */
    }
  }
  win.location?.reload?.()
}

function statusDescription({
  status,
  reason,
  initialVersion,
  currentVersion,
  zh,
}: {
  readonly status: PwaUpdateStatus
  readonly reason: PwaUpdateReason | undefined
  readonly initialVersion: string
  readonly currentVersion: string
  readonly zh: boolean
}): string {
  if (status === 'checking') return zh ? '正在检查 PWA 更新…' : 'Checking for PWA updates…'
  if (status === 'update-available') {
    if (reason === 'version-changed') {
      return zh
        ? `检测到新版本：v${initialVersion} → v${currentVersion}`
        : `New version detected: v${initialVersion} → v${currentVersion}`
    }
    if (reason === 'service-worker') {
      return zh ? '检测到新的后台资源，刷新窗口即可生效。' : 'A newer worker is ready. Reload to update.'
    }
    if (reason === 'manifest-changed') {
      return zh ? '检测到应用清单已变更，刷新窗口即可应用。' : 'App manifest changed. Reload to apply.'
    }
    return zh ? '检测到新版界面资源，刷新窗口即可更新。' : 'Updated shell assets detected. Reload to update.'
  }
  if (status === 'error') {
    return zh ? '检查失败，请稍后重试或直接刷新窗口。' : 'Check failed. Try again or reload the window.'
  }
  if (status === 'up-to-date') {
    return zh ? `当前 PWA 已是最新（v${currentVersion}）` : `PWA is up to date (v${currentVersion})`
  }
  return zh ? '点击检查当前 PWA 是否有可用更新。' : 'Check whether a newer PWA version is available.'
}

function PwaUpdatePopover({
  anchor,
  compact,
  navPosition,
  zh,
  status,
  reason,
  initialVersion,
  currentVersion,
  checkedAt,
  onCheck,
  onReload,
  onClose,
}: {
  readonly anchor: HTMLButtonElement
  readonly compact: boolean
  readonly navPosition: ManagerNavRailPosition
  readonly zh: boolean
  readonly status: PwaUpdateStatus
  readonly reason: PwaUpdateReason | undefined
  readonly initialVersion: string
  readonly currentVersion: string
  readonly checkedAt: number | undefined
  readonly onCheck: () => void
  readonly onReload: () => void
  readonly onClose: (restoreFocus: boolean) => void
}) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const opensUpward = compact || navPosition === 'bottom'
  const placement = opensUpward
    ? 'top'
    : navPosition === 'top'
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
      const popWidth = Math.max(popover?.offsetWidth || 248, 224)
      const popHeight = popover?.offsetHeight || 160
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
      } else if (navPosition === 'top') {
        const left = Math.max(margin, Math.min(rect.right - popWidth, viewportW - popWidth - margin))
        const top = Math.max(margin, Math.min(rect.bottom + margin, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          top: `${Math.round(top)}px`,
          visibility: 'visible',
        })
      } else {
        const left = Math.max(margin, Math.min(rect.right + margin, viewportW - popWidth - margin))
        const bottom = Math.max(margin, Math.min(viewportH - rect.bottom, viewportH - popHeight - margin))
        setPositionStyle({
          position: 'fixed',
          left: `${Math.round(left)}px`,
          bottom: `${Math.round(bottom)}px`,
          visibility: 'visible',
        })
      }
    }
    updatePosition()
    const view = anchor.ownerDocument.defaultView
    view?.addEventListener('resize', updatePosition)
    return () => view?.removeEventListener('resize', updatePosition)
  }, [anchor, opensUpward, navPosition, status])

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

  const formattedTime = checkedAt !== undefined
    ? new Date(checkedAt).toLocaleTimeString(zh ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit' })
    : undefined

  return createPortal(
    <div
      ref={popoverRef}
      className="cxr-pwa-update-popover"
      role="dialog"
      aria-label={zh ? 'PWA 更新' : 'PWA Updates'}
      data-pwa-update-popover="true"
      data-popover-placement={placement}
      style={positionStyle}
    >
      <div className="cxr-pwa-update-popover-header">
        <strong className="cxr-pwa-update-popover-title">{zh ? 'PWA 更新' : 'PWA Updates'}</strong>
        <span className="cxr-pwa-update-version">v{currentVersion}</span>
      </div>
      <p className="cxr-pwa-update-status-text" data-status={status}>
        {statusDescription({ status, reason, initialVersion, currentVersion, zh })}
      </p>
      {formattedTime
        ? (
          <p className="cxr-pwa-update-meta">
            {zh ? `上次检查：${formattedTime}` : `Last checked: ${formattedTime}`}
          </p>
        )
        : null}
      <div className="cxr-pwa-update-actions">
        {status === 'update-available'
          ? (
            <>
              <button
                type="button"
                className="cxr-pwa-update-btn cxr-pwa-update-btn--primary"
                data-pwa-update-reload="true"
                onClick={onReload}
              >
                {zh ? '立即刷新更新' : 'Reload to update'}
              </button>
              <button
                type="button"
                className="cxr-pwa-update-btn"
                data-pwa-update-check="true"
                onClick={onCheck}
              >
                {zh ? '重新检查' : 'Check again'}
              </button>
            </>
          )
          : (
            <>
              <button
                type="button"
                className="cxr-pwa-update-btn cxr-pwa-update-btn--primary"
                data-pwa-update-check="true"
                disabled={status === 'checking'}
                onClick={onCheck}
              >
                {status === 'checking'
                  ? (zh ? '检查中…' : 'Checking…')
                  : (zh ? '检查更新' : 'Check now')}
              </button>
              <button
                type="button"
                className="cxr-pwa-update-btn"
                data-pwa-update-reload="true"
                onClick={onReload}
              >
                {zh ? '刷新窗口' : 'Reload window'}
              </button>
            </>
          )}
      </div>
    </div>,
    anchor.ownerDocument.body,
  )
}

export interface PwaUpdateActionProps {
  readonly surface: 'standalone' | 'pane' | 'modal'
  readonly compact: boolean
  readonly navPosition?: ManagerNavRailPosition
  readonly zh: boolean
  readonly railExpanded: boolean
  readonly currentVersion: string
  readonly windowTarget?: PwaUpdateHostLike
}

/** Utility rail button shown only inside installed desktop PWA windows to check and apply updates. */
export function PwaUpdateAction({
  surface,
  compact,
  navPosition = 'left',
  zh,
  railExpanded,
  currentVersion,
  windowTarget = typeof window === 'undefined' ? undefined : (window as unknown as PwaUpdateHostLike),
}: PwaUpdateActionProps) {
  const shellMode = useAppWindowShellMode(surface === 'standalone' ? windowTarget : undefined)
  const active = surface === 'standalone' && shellMode !== 'browser'
  const triggerRef = useRef<HTMLButtonElement>(null)
  const initialVersionRef = useRef<string>(currentVersion)
  const baselineRef = useRef<PwaUpdateBaseline>({ initialVersion: currentVersion })
  const [menuOpen, setMenuOpen] = useState(false)
  const [status, setStatus] = useState<PwaUpdateStatus>('idle')
  const [reason, setReason] = useState<PwaUpdateReason | undefined>(undefined)
  const [checkedAt, setCheckedAt] = useState<number | undefined>(undefined)

  useEffect(() => {
    if (!active || !windowTarget) return
    let disposed = false
    const cleanups: Array<() => void> = []

    void capturePwaUpdateBaseline(windowTarget, initialVersionRef.current).then((captured) => {
      if (disposed) return
      baselineRef.current = {
        ...baselineRef.current,
        ...(captured.manifestFingerprint ? { manifestFingerprint: captured.manifestFingerprint } : {}),
        ...(captured.shellFingerprint ? { shellFingerprint: captured.shellFingerprint } : {}),
      }
    })

    const getRegistrations = windowTarget.navigator?.serviceWorker?.getRegistrations
    if (getRegistrations) {
      void getRegistrations.call(windowTarget.navigator!.serviceWorker).then((registrations) => {
        if (disposed) return
        for (const reg of registrations) {
          if (reg.waiting != null) {
            setStatus('update-available')
            setReason('service-worker')
          }
          const onUpdateFound = () => {
            if (disposed) return
            setStatus('update-available')
            setReason('service-worker')
          }
          reg.addEventListener?.('updatefound', onUpdateFound)
          cleanups.push(() => reg.removeEventListener?.('updatefound', onUpdateFound))
        }
      }).catch(() => undefined)
    }

    return () => {
      disposed = true
      for (const cleanup of cleanups) cleanup()
    }
  }, [active, windowTarget])

  useEffect(() => {
    if (!active) return
    if (currentVersion !== initialVersionRef.current) {
      setStatus('update-available')
      setReason('version-changed')
    }
  }, [active, currentVersion])

  const runCheck = useCallback(() => {
    if (!windowTarget) return
    setStatus('checking')
    void checkForPwaUpdate(windowTarget, baselineRef.current, currentVersion).then((result) => {
      setStatus(result.status)
      setReason(result.reason)
      setCheckedAt(result.checkedAt)
    })
  }, [currentVersion, windowTarget])

  const handleReload = useCallback(() => {
    if (!windowTarget) return
    void applyPwaUpdate(windowTarget)
  }, [windowTarget])

  if (!active) return null

  const label = status === 'update-available'
    ? (zh ? '有可用更新' : 'Update available')
    : (zh ? '检查更新' : 'Check for updates')

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="cxr-application-action cxr-pwa-update-trigger"
        data-standalone-pwa-update-trigger="true"
        data-pwa-update-status={status}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={menuOpen}
        onClick={() => {
          const nextOpen = !menuOpen
          setMenuOpen(nextOpen)
          if (nextOpen && status !== 'checking' && status !== 'update-available') {
            runCheck()
          }
        }}
      >
        <span className="cxr-pwa-update-icon" data-spinning={status === 'checking' ? 'true' : undefined}>
          <HostIcon token="action.refresh" state={menuOpen || status === 'update-available' ? 'active' : 'default'} />
        </span>
        {railExpanded ? <span className="cxr-application-label">{label}</span> : null}
        {status === 'update-available' ? <span className="cxr-application-review" aria-hidden="true" /> : null}
      </button>
      {menuOpen && triggerRef.current
        ? (
          <PwaUpdatePopover
            anchor={triggerRef.current}
            compact={compact}
            navPosition={navPosition}
            zh={zh}
            status={status}
            reason={reason}
            initialVersion={initialVersionRef.current}
            currentVersion={currentVersion}
            checkedAt={checkedAt}
            onCheck={runCheck}
            onReload={handleReload}
            onClose={restoreFocus => {
              setMenuOpen(false)
              if (restoreFocus) triggerRef.current?.focus()
            }}
          />
        )
        : null}
    </>
  )
}
