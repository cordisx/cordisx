import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { ConfigProvider } from 'tdesign-react/es/config-provider/index.js'
import type { DesktopWebManagerBinding } from '../desktop-web-manager-binding.js'
import { LoadingState } from '../host-ui/BrandLoader.js'
import { BrandMark } from '../host-ui/BrandMark.js'
import type { ManagerModel } from '../manager.js'
import { notificationCenterForDocument } from '../notifications/host.js'
import { managerCopy, productLocale } from '../ui-copy.js'
import { SessionReviewSurfaces } from './components/SessionReviewSurfaces.js'
import { managerAddress } from './model/browser-route.js'
import { type ManagerRoute, normalizeManagerRoute } from './model/routes.js'
import { useManagerSnapshot } from './model/store.js'
import type { HostManagerNavigationController, HostManagerNavigationRequest } from './navigation-controller.js'

const DEFAULT_ROUTE: ManagerRoute = { kind: 'primary', page: 'plugins' }
const DEFAULT_MANAGER_PATH = '/manager/plugins'

export interface DesktopWebManagerModalProps {
  readonly model: ManagerModel
  readonly triggerSeat: HTMLElement
  readonly webManager: DesktopWebManagerBinding
  readonly navigationController?: HostManagerNavigationController
}

function stackForNavigationRequest(request: HostManagerNavigationRequest): readonly ManagerRoute[] {
  if ('contributionId' in request) {
    const rootRoute: ManagerRoute = {
      kind: 'manager-content',
      id: request.contributionId,
      reference: request.root,
    }
    const targetRoute: ManagerRoute = {
      kind: 'manager-content',
      id: request.contributionId,
      reference: request.target,
    }
    return JSON.stringify(request.root) === JSON.stringify(request.target)
      ? [rootRoute]
      : [rootRoute, targetRoute]
  }
  return [normalizeManagerRoute(request)]
}

export function DesktopWebManagerModal({
  model,
  triggerSeat,
  webManager,
  navigationController,
}: DesktopWebManagerModalProps) {
  const snapshot = useManagerSnapshot(model)
  const locale = snapshot.localization.locale
  const isZh = productLocale(locale) === 'zh-CN'
  const doc = triggerSeat.ownerDocument
  const view = doc.defaultView
  const notificationCenter = notificationCenterForDocument(doc)

  const [open, setOpen] = useState(false)
  const [hasOpened, setHasOpened] = useState(false)
  const [routeStack, setRouteStack] = useState<readonly ManagerRoute[]>([DEFAULT_ROUTE])
  const [connectionState, setConnectionState] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const [activeWebOrigin, setActiveWebOrigin] = useState<string | undefined>(undefined)
  const [fallbackWebOrigin, setFallbackWebOrigin] = useState<string | undefined>(undefined)
  const [unavailableReason, setUnavailableReason] = useState<string | undefined>(undefined)
  const [iframeSrc, setIframeSrc] = useState<string | undefined>(undefined)
  const [reloadNonce, setReloadNonce] = useState(0)

  const openRef = useRef(open)
  openRef.current = open
  const routeStackRef = useRef(routeStack)
  routeStackRef.current = routeStack
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const activeWebOriginRef = useRef(activeWebOrigin)
  activeWebOriginRef.current = activeWebOrigin
  const iframeSrcRef = useRef(iframeSrc)
  iframeSrcRef.current = iframeSrc
  const iframeLoadedRef = useRef(false)
  const pendingPostAddressRef = useRef<string | undefined>(undefined)
  const lastNavigatedPathRef = useRef<string>(DEFAULT_MANAGER_PATH)
  const resolveSeqRef = useRef(0)
  const restoreTriggerFocusRef = useRef(true)
  const previousOpenRef = useRef(false)
  const dialogRef = useRef<HTMLElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  const activeRoute = routeStack[routeStack.length - 1] ?? DEFAULT_ROUTE
  const activePath = managerAddress(activeRoute, snapshot) ?? DEFAULT_MANAGER_PATH

  const postIframeNavigation = useCallback((address: string, targetOrigin: string) => {
    const contentWindow = iframeRef.current?.contentWindow
    if (!contentWindow || !iframeLoadedRef.current) {
      pendingPostAddressRef.current = address
      return
    }
    pendingPostAddressRef.current = undefined
    contentWindow.postMessage({ type: 'cordisx:manager-navigate', address }, targetOrigin)
  }, [])

  const resolveAndSync = useCallback(async (
    requestedPath: string,
    options?: { readonly forceReload?: boolean; readonly navigateSameOrigin?: boolean },
  ) => {
    const seq = ++resolveSeqRef.current
    const forceReload = options?.forceReload === true
    const navigateSameOrigin = options?.navigateSameOrigin === true
    if (iframeSrcRef.current === undefined || forceReload) {
      setConnectionState('loading')
    }
    try {
      const resolution = await webManager.resolve(requestedPath)
      if (seq !== resolveSeqRef.current) return
      if (resolution.status === 'ready') {
        const previousOrigin = activeWebOriginRef.current
        const currentSrc = iframeSrcRef.current
        setActiveWebOrigin(resolution.webOrigin)
        setFallbackWebOrigin(resolution.webOrigin)
        setUnavailableReason(undefined)
        setConnectionState('ready')
        if (forceReload || currentSrc === undefined || previousOrigin !== resolution.webOrigin) {
          iframeLoadedRef.current = false
          pendingPostAddressRef.current = undefined
          lastNavigatedPathRef.current = resolution.path
          if (currentSrc === resolution.url && forceReload) {
            setReloadNonce(value => value + 1)
          } else {
            setIframeSrc(resolution.url)
          }
        } else if (navigateSameOrigin || lastNavigatedPathRef.current !== resolution.path) {
          lastNavigatedPathRef.current = resolution.path
          if (!iframeLoadedRef.current) {
            setIframeSrc(resolution.url)
          } else {
            postIframeNavigation(resolution.path, resolution.webOrigin)
          }
        }
        return
      }
      setConnectionState('unavailable')
      setUnavailableReason(resolution.reason)
      if (resolution.webOrigin !== undefined) setFallbackWebOrigin(resolution.webOrigin)
    } catch (error) {
      if (seq !== resolveSeqRef.current) return
      setConnectionState('unavailable')
      setUnavailableReason(error instanceof Error ? error.message : String(error))
    }
  }, [postIframeNavigation, webManager])

  useEffect(() => {
    let cancelled = false
    void webManager.resolve(DEFAULT_MANAGER_PATH).then(resolution => {
      if (cancelled || resolveSeqRef.current > 0) return
      if (resolution.status === 'ready') {
        setActiveWebOrigin(resolution.webOrigin)
        setFallbackWebOrigin(resolution.webOrigin)
      } else if (resolution.webOrigin !== undefined) {
        setFallbackWebOrigin(resolution.webOrigin)
      }
    }).catch(() => {
      // Initial pre-warm is best-effort; opening the modal performs authoritative verification.
    })
    return () => {
      cancelled = true
    }
  }, [webManager])

  const openModal = useCallback((nextStack?: readonly ManagerRoute[]) => {
    restoreTriggerFocusRef.current = true
    const stack = nextStack ?? routeStackRef.current
    if (nextStack !== undefined) {
      routeStackRef.current = stack
      setRouteStack(stack)
    }
    const targetRoute = stack[stack.length - 1] ?? DEFAULT_ROUTE
    const targetPath = managerAddress(targetRoute, snapshotRef.current) ?? DEFAULT_MANAGER_PATH
    setHasOpened(true)
    setOpen(true)
    void resolveAndSync(targetPath, { navigateSameOrigin: nextStack !== undefined })
  }, [resolveAndSync])

  const closeModal = useCallback((restoreFocus = true) => {
    restoreTriggerFocusRef.current = restoreFocus
    setOpen(false)
  }, [])

  const handleOpenExternal = useCallback(async () => {
    const pathToOpen = managerAddress(
      routeStackRef.current[routeStackRef.current.length - 1] ?? DEFAULT_ROUTE,
      snapshotRef.current,
    ) ?? DEFAULT_MANAGER_PATH
    const fallbackOrigin = activeWebOriginRef.current ?? fallbackWebOrigin
    try {
      if (webManager.openExternal !== undefined) {
        const result = await webManager.openExternal(pathToOpen)
        if (!result.opened && result.url) {
          view?.open(result.url, '_blank', 'noopener,noreferrer')
        }
        return
      }
    } catch {
      // Fall back to direct browser window.open below.
    }
    if (fallbackOrigin !== undefined) {
      view?.open(`${fallbackOrigin}${pathToOpen}`, '_blank', 'noopener,noreferrer')
    }
  }, [fallbackWebOrigin, view, webManager])

  useLayoutEffect(() =>
    navigationController?.bind(request => {
      openModal(stackForNavigationRequest(request))
    }), [navigationController, openModal])

  useLayoutEffect(() =>
    navigationController?.bindReturnPort({
      capture: () => (openRef.current ? routeStackRef.current : []),
      restore: captured => {
        const normalized = captured.length > 0 ? captured.map(normalizeManagerRoute) : [DEFAULT_ROUTE]
        openModal(normalized)
      },
    }), [navigationController, openModal])

  useLayoutEffect(() =>
    notificationCenter?.bindManager(() => {
      openModal([{ kind: 'notification-rules' }])
    }), [notificationCenter, openModal])

  useLayoutEffect(() => {
    if (!open || view === null) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        closeModal(true)
      }
    }
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { readonly type?: unknown } | null
      if (!data || typeof data !== 'object' || data.type !== 'cordisx:manager-escape') return
      const fromIframe = iframeRef.current?.contentWindow !== null
        && iframeRef.current?.contentWindow !== undefined
        && event.source === iframeRef.current.contentWindow
      const fromKnownOrigin = activeWebOriginRef.current !== undefined && event.origin === activeWebOriginRef.current
      if (fromIframe || fromKnownOrigin) {
        closeModal(true)
      }
    }
    view.addEventListener('keydown', onKeyDown)
    view.addEventListener('message', onMessage)
    queueMicrotask(() => dialogRef.current?.focus({ preventScroll: true }))
    return () => {
      view.removeEventListener('keydown', onKeyDown)
      view.removeEventListener('message', onMessage)
    }
  }, [closeModal, open, view])

  useEffect(() => {
    if (previousOpenRef.current && !open && restoreTriggerFocusRef.current) {
      triggerSeat.querySelector<HTMLElement>('[data-cordisx-manager-trigger]')?.focus({ preventScroll: true })
    }
    previousOpenRef.current = open
  }, [open, triggerSeat])

  const attach = useMemo(
    () => () => doc.querySelector<HTMLElement>('[data-cordisx-react-manager]') ?? doc.body,
    [doc],
  )

  const displayOrigin = activeWebOrigin ?? fallbackWebOrigin
  const displayUrl = `${displayOrigin ?? 'http://127.0.0.1:<port>'}${activePath}`
  const dialogLabel = managerCopy(locale, 'manager.dialog')

  return (
    <ConfigProvider globalConfig={{ attach }}>
      {createPortal(
        <button
          type="button"
          className="cxr-trigger"
          data-cordisx-manager-trigger="true"
          data-cordisx-rail-tooltip="CordisX"
          aria-label={managerCopy(locale, 'manager.trigger.manage')}
          aria-haspopup="dialog"
          aria-expanded={open}
          title="CordisX"
          onClick={() => flushSync(() => (open ? closeModal(true) : openModal()))}
        >
          <BrandMark className="cxr-trigger-mark" />
        </button>,
        triggerSeat,
      )}
      {hasOpened
        ? (
          <div
            className="cxr-web-modal-backdrop"
            data-cordisx-web-manager-shell="true"
            data-cordisx-manager-modal={open ? 'true' : undefined}
            data-cordisx-web-manager-modal={open ? 'true' : undefined}
            aria-hidden={open ? undefined : true}
            inert={!open}
            style={open ? undefined : { display: 'none' }}
            onMouseDown={event => {
              if (event.target === event.currentTarget) closeModal(true)
            }}
          >
            <section
              ref={dialogRef}
              className="cxr-web-modal-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={dialogLabel}
              tabIndex={-1}
            >
              <header className="cxr-web-modal-topbar">
                <div className="cxr-web-modal-brand">
                  <BrandMark className="cxr-web-modal-brand-mark" />
                  <span>CordisX</span>
                  {displayOrigin !== undefined
                    ? <span className="cxr-web-modal-origin-tag">{displayOrigin}</span>
                    : null}
                </div>
                <div className="cxr-web-modal-actions">
                  <button
                    type="button"
                    className="cxr-web-modal-action"
                    data-cordisx-web-modal-open-external="true"
                    onClick={() => {
                      void handleOpenExternal()
                    }}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M6.25 3.5H3.75C3.06 3.5 2.5 4.06 2.5 4.75V12.25C2.5 12.94 3.06 13.5 3.75 13.5H11.25C11.94 13.5 12.5 12.94 12.5 12.25V9.75M9.5 2.5H13.5M13.5 2.5V6.5M13.5 2.5L7.25 8.75"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span>{isZh ? '在浏览器中打开' : 'Open in browser'}</span>
                  </button>
                  <button
                    type="button"
                    className="cxr-web-modal-close"
                    data-cordisx-web-modal-close="true"
                    aria-label={isZh ? '关闭 CordisX' : 'Close CordisX'}
                    title={isZh ? '关闭 (Esc)' : 'Close (Esc)'}
                    onClick={() => closeModal(true)}
                  >
                    ×
                  </button>
                </div>
              </header>
              <div className="cxr-web-modal-viewport">
                {iframeSrc !== undefined
                  ? (
                    <iframe
                      key={reloadNonce}
                      ref={iframeRef}
                      className="cxr-web-modal-iframe"
                      data-cordisx-web-manager-iframe="true"
                      title={dialogLabel}
                      src={iframeSrc}
                      allow="clipboard-read; clipboard-write"
                      onLoad={() => {
                        iframeLoadedRef.current = true
                        const pendingAddress = pendingPostAddressRef.current
                        const origin = activeWebOriginRef.current
                        if (pendingAddress !== undefined && origin !== undefined) {
                          postIframeNavigation(pendingAddress, origin)
                        }
                      }}
                    />
                  )
                  : null}
                {connectionState === 'loading' && iframeSrc === undefined
                  ? (
                    <LoadingState
                      variant="page"
                      className="cxr-web-modal-loading"
                      data-cordisx-web-modal-loading="true"
                      label={isZh ? '正在连接 CordisX 网页管理端…' : 'Connecting to CordisX Web Manager…'}
                    />
                  )
                  : null}
                {connectionState === 'unavailable'
                  ? (
                    <div
                      className="cxr-web-modal-fallback"
                      role="alert"
                      data-cordisx-web-modal-fallback="true"
                    >
                      <div className="cxr-web-modal-fallback-card">
                        <h2 className="cxr-web-modal-fallback-title">
                          {isZh ? '暂时无法连接 CordisX 本地管理端' : 'CordisX Web Manager is temporarily unreachable'}
                        </h2>
                        <p className="cxr-web-modal-fallback-body">
                          {isZh
                            ? '你可以点击重试重新连接，或直接在浏览器中打开网页版管理端（可通过 cordisx status 查看实时 webOrigin 地址）。'
                            : 'Retry connecting below, or open the Web Manager directly in your browser (run cordisx status to inspect the live webOrigin URL).'}
                        </p>
                        <code className="cxr-web-modal-fallback-code">{displayUrl}</code>
                        {unavailableReason
                          ? <code className="cxr-web-modal-fallback-code">{unavailableReason}</code>
                          : null}
                        <div className="cxr-web-modal-fallback-buttons">
                          <button
                            type="button"
                            className="cxr-web-modal-btn-primary"
                            data-cordisx-web-modal-retry="true"
                            onClick={() => {
                              void resolveAndSync(activePath, { forceReload: true })
                            }}
                          >
                            {isZh ? '重试' : 'Retry'}
                          </button>
                          <button
                            type="button"
                            className="cxr-web-modal-btn-secondary"
                            data-cordisx-web-modal-fallback-open-external="true"
                            onClick={() => {
                              void handleOpenExternal()
                            }}
                          >
                            {isZh ? '在浏览器中打开' : 'Open in browser'}
                          </button>
                        </div>
                      </div>
                    </div>
                  )
                  : null}
              </div>
            </section>
          </div>
        )
        : null}
      <SessionReviewSurfaces model={model} locale={locale} document={doc} />
    </ConfigProvider>
  )
}
