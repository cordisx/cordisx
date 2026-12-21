import * as React from 'react'
import { createPortal } from 'react-dom'
import type { WorkspaceColumnsPane, WorkspaceColumnsProps } from '../../ui.js'
import { ControlledHorizontalSplitPane } from './HorizontalSplitPane.js'
import { HostIcon } from './HostIcon.js'

const WORKSPACE_LAYOUT_CONTRACT = 'workspace-columns/v1'
const DEFAULT_INITIAL_MIDDLE_SIZE = 280
const DEFAULT_MIN_MIDDLE_SIZE = 220
const DEFAULT_MAX_MIDDLE_SIZE = 440
const DEFAULT_NARROW_BREAKPOINT = 696
const DEFAULT_SEPARATOR_LABEL = 'Resize workspace columns'
const DEFAULT_COLLAPSE_MIDDLE_LABEL = 'Collapse list'
const DEFAULT_EXPAND_MIDDLE_LABEL = 'Expand list'
const STANDALONE_BLOCKING_CHROME_SELECTOR = '.cxr-tabs, .cxr-manager-record-summary'
const FORBIDDEN_HEADER_PROPS = [
  'middleHeaderTitle',
  'middleHeaderActions',
  'middleHeader',
  'headerTitle',
  'headerActions',
  'renderMiddleHeader',
  'onMiddleHeaderAction',
] as const

function joinClassName(...values: readonly (string | undefined)[]): string {
  return values.filter((value): value is string => value !== undefined && value !== '').join(' ')
}

function hasRenderableNode(node: React.ReactNode): boolean {
  return node !== undefined && node !== null && node !== false && node !== ''
}

function initialNarrowState(breakpoint: number): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(max-width: ${breakpoint}px)`).matches
  }
  return window.innerWidth > 0 && window.innerWidth <= breakpoint
}

function canShareStandaloneHeader(mainElement: HTMLElement | null): mainElement is HTMLElement {
  if (
    mainElement === null
    || mainElement.closest('.cxr-standalone-layer') === null
    || mainElement.getAttribute('data-cordisx-standalone-has-header') !== 'true'
  ) {
    return false
  }
  for (const node of mainElement.querySelectorAll<HTMLElement>(STANDALONE_BLOCKING_CHROME_SELECTOR)) {
    if (!isInsideHiddenKeepAlive(node)) return false
  }
  return true
}

function isInsideHiddenKeepAlive(element: HTMLElement | null): boolean {
  return element !== null && element.closest('[data-manager-content-keepalive="hidden"]') !== null
}

function assertNoForbiddenHeaderProps(props: Readonly<Record<string, unknown>>): void {
  for (const key of FORBIDDEN_HEADER_PROPS) {
    if (Reflect.get(props, key) !== undefined) {
      throw new TypeError(
        `WorkspaceColumns does not accept arbitrary header prop "${key}". Declare serializable page.headerActions with registered commands instead.`,
      )
    }
  }
}

export function WorkspaceColumns({
  middle,
  main,
  middleLabel,
  mainLabel,
  separatorLabel = DEFAULT_SEPARATOR_LABEL,
  initialMiddleSize = DEFAULT_INITIAL_MIDDLE_SIZE,
  minMiddleSize = DEFAULT_MIN_MIDDLE_SIZE,
  maxMiddleSize = DEFAULT_MAX_MIDDLE_SIZE,
  narrowBreakpoint = DEFAULT_NARROW_BREAKPOINT,
  narrowView,
  defaultNarrowView,
  onNarrowViewChange,
  onNarrowModeChange,
  narrowBackLabel,
  middleCollapsible = false,
  middleCollapsed,
  defaultMiddleCollapsed = false,
  onMiddleCollapsedChange,
  collapseMiddleLabel = DEFAULT_COLLAPSE_MIDDLE_LABEL,
  expandMiddleLabel = DEFAULT_EXPAND_MIDDLE_LABEL,
  className,
  ...props
}: WorkspaceColumnsProps): React.ReactElement {
  assertNoForbiddenHeaderProps(props as Readonly<Record<string, unknown>>)

  const hasMiddle = hasRenderableNode(middle)
  const rootRef = React.useRef<HTMLDivElement>(null)
  const middleRef = React.useRef<HTMLDivElement>(null)
  const mainRef = React.useRef<HTMLDivElement>(null)
  const persistedMiddleSizeRef = React.useRef(initialMiddleSize)
  const onNarrowModeChangeRef = React.useRef(onNarrowModeChange)
  onNarrowModeChangeRef.current = onNarrowModeChange

  const [narrow, setNarrow] = React.useState<boolean>(() => initialNarrowState(760))
  const [keepAliveHidden, setKeepAliveHidden] = React.useState(false)
  const [headerOverlayActive, setHeaderOverlayActive] = React.useState(false)
  const [headerOffset, setHeaderOffset] = React.useState(0)
  const [headerCollapseSeat, setHeaderCollapseSeat] = React.useState<HTMLElement | null>(null)
  const [uncontrolledView, setUncontrolledView] = React.useState<WorkspaceColumnsPane>(() =>
    defaultNarrowView ?? (hasMiddle ? 'middle' : 'main')
  )
  const [uncontrolledCollapsed, setUncontrolledCollapsed] = React.useState<boolean>(defaultMiddleCollapsed)

  React.useLayoutEffect(() => {
    onNarrowModeChangeRef.current?.(narrow)
  }, [narrow])

  React.useLayoutEffect(() => {
    const element = rootRef.current
    if (element === null) return
    const view = element.ownerDocument.defaultView
    const media = view?.matchMedia?.('(max-width: 760px)')
    const measureNarrow = () => {
      const rect = element.getBoundingClientRect()
      const hasLayoutBox = element.getClientRects().length > 0 && rect.width > 0
      const nextNarrow = hasLayoutBox
        ? rect.width <= narrowBreakpoint
        : media?.matches ?? (view !== null && view !== undefined && view.innerWidth > 0 && view.innerWidth <= 760)
      setNarrow(current => (current === nextNarrow ? current : nextNarrow))
    }
    measureNarrow()
    const ResizeObserverConstructor = view?.ResizeObserver
    const observer = ResizeObserverConstructor === undefined ? undefined : new ResizeObserverConstructor(measureNarrow)
    observer?.observe(element)
    view?.addEventListener('resize', measureNarrow)
    media?.addEventListener?.('change', measureNarrow)
    return () => {
      observer?.disconnect()
      view?.removeEventListener('resize', measureNarrow)
      media?.removeEventListener?.('change', measureNarrow)
    }
  }, [narrowBreakpoint])

  React.useLayoutEffect(() => {
    const element = rootRef.current
    if (element === null) return
    const keepAliveContainer = element.closest<HTMLElement>('[data-manager-content-keepalive]')
    const syncHidden = () => {
      const next = keepAliveContainer?.getAttribute('data-manager-content-keepalive') === 'hidden'
        || isInsideHiddenKeepAlive(element)
      setKeepAliveHidden(current => (current === next ? current : next))
    }
    syncHidden()
    if (keepAliveContainer === null) return
    const Observer = element.ownerDocument.defaultView?.MutationObserver
    if (Observer === undefined) return
    const observer = new Observer(syncHidden)
    observer.observe(keepAliveContainer, {
      attributes: true,
      attributeFilter: ['data-manager-content-keepalive', 'hidden'],
    })
    return () => observer.disconnect()
  }, [])

  const activePane: WorkspaceColumnsPane = !hasMiddle ? 'main' : narrowView ?? uncontrolledView
  const isMiddleCollapsed = hasMiddle && middleCollapsible && !narrow && (middleCollapsed ?? uncontrolledCollapsed)
  const wideMiddleVisible = hasMiddle && !narrow && !isMiddleCollapsed
  const narrowDrawerOpen = hasMiddle && narrow && activePane === 'middle'
  const narrowDrawerClosed = hasMiddle && narrow && activePane === 'main'
  const middleHeaderVisible = wideMiddleVisible || narrowDrawerOpen

  const setMiddleCollapsed = React.useCallback((next: boolean) => {
    if (middleCollapsed === undefined) setUncontrolledCollapsed(next)
    onMiddleCollapsedChange?.(next)
  }, [middleCollapsed, onMiddleCollapsedChange])

  const syncMiddleSize = React.useCallback((size: number) => {
    persistedMiddleSizeRef.current = size
    const element = rootRef.current
    if (element === null || keepAliveHidden || isInsideHiddenKeepAlive(element)) return
    const mainElement = element.closest('.cxr-main') as HTMLElement | null
    if (!canShareStandaloneHeader(mainElement)) return
    if (wideMiddleVisible) {
      mainElement.style.setProperty('--cxr-workspace-middle-size', `${size}px`)
    }
  }, [keepAliveHidden, wideMiddleVisible])

  React.useLayoutEffect(() => {
    const element = rootRef.current
    if (element === null) return
    const mainElement = element.closest('.cxr-main') as HTMLElement | null
    if (
      keepAliveHidden || isInsideHiddenKeepAlive(element) || !canShareStandaloneHeader(mainElement)
      || !hasMiddle || (!wideMiddleVisible && !narrow)
    ) {
      setHeaderOverlayActive(false)
      setHeaderOffset(0)
      setHeaderCollapseSeat(null)
      mainElement?.style.removeProperty('--cxr-workspace-middle-size')
      return
    }
    const firstChild = mainElement.firstElementChild as HTMLElement | null
    const headerElement = firstChild === null || firstChild.classList.contains('cxr-content')
      ? null
      : firstChild
    if (headerElement === null) {
      setHeaderOverlayActive(false)
      setHeaderOffset(0)
      setHeaderCollapseSeat(null)
      mainElement.style.removeProperty('--cxr-workspace-middle-size')
      return
    }
    const collapseSeat = middleHeaderVisible
      ? headerElement.querySelector<HTMLElement>('[data-manager-workspace-collapse="true"]')
        ?? headerElement.querySelector<HTMLElement>('[data-manager-page-header-actions="true"]')
      : null
    setHeaderCollapseSeat(collapseSeat)
    if (wideMiddleVisible) {
      mainElement.style.setProperty('--cxr-workspace-middle-size', `${persistedMiddleSizeRef.current}px`)
    } else {
      mainElement.style.removeProperty('--cxr-workspace-middle-size')
    }
    setHeaderOverlayActive(true)
    const measureHeader = () => {
      const height = Math.round(headerElement.getBoundingClientRect().height)
      setHeaderOffset(current => (current === height ? current : height))
    }
    measureHeader()
    const view = element.ownerDocument.defaultView
    const ResizeObserverConstructor = view?.ResizeObserver
    const observer = ResizeObserverConstructor === undefined ? undefined : new ResizeObserverConstructor(measureHeader)
    observer?.observe(headerElement)
    view?.addEventListener('resize', measureHeader)
    return () => {
      observer?.disconnect()
      view?.removeEventListener('resize', measureHeader)
      setHeaderOverlayActive(false)
      setHeaderCollapseSeat(null)
      mainElement.style.removeProperty('--cxr-workspace-middle-size')
    }
  }, [hasMiddle, keepAliveHidden, middleHeaderVisible, narrow, wideMiddleVisible])

  const handleCollapseMiddle = (): void => {
    setMiddleCollapsed(true)
    queueMicrotask(() => {
      const mainElement = mainRef.current
      if (mainElement === null) return
      const expandControl = mainElement.querySelector<HTMLElement>(
        '.cxr-ui-workspace-columns__expand, button[aria-expanded="false"]',
      )
      ;(expandControl ?? mainElement).focus({ preventScroll: true })
    })
  }

  const handleExpandMiddle = (): void => {
    setMiddleCollapsed(false)
    queueMicrotask(() => {
      const hostCollapse = rootRef.current?.closest('.cxr-main')?.querySelector<HTMLElement>(
        '.cxr-ui-workspace-columns__collapse',
      )
      const localCollapse = middleRef.current?.querySelector<HTMLElement>('.cxr-ui-workspace-columns__collapse')
      ;(hostCollapse ?? localCollapse ?? middleRef.current)?.focus({ preventScroll: true })
    })
  }

  const closeNarrowDrawer = React.useCallback((): void => {
    if (narrowView === undefined) setUncontrolledView('main')
    onNarrowViewChange?.('main')
    queueMicrotask(() => {
      const expandControl = mainRef.current?.querySelector<HTMLElement>(
        '.cxr-ui-workspace-columns__expand, button[aria-expanded="false"]',
      )
      expandControl?.focus({ preventScroll: true })
    })
  }, [narrowView, onNarrowViewChange])

  React.useEffect(() => {
    const middleElement = middleRef.current as (HTMLDivElement & { inert: boolean }) | null
    if (middleElement !== null) middleElement.inert = narrowDrawerClosed || isMiddleCollapsed
  }, [isMiddleCollapsed, narrowDrawerClosed])

  React.useEffect(() => {
    if (!narrowDrawerOpen) return
    const doc = rootRef.current?.ownerDocument
    if (doc === undefined) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      closeNarrowDrawer()
    }
    doc.addEventListener('keydown', onKeyDown)
    return () => doc.removeEventListener('keydown', onKeyDown)
  }, [closeNarrowDrawer, narrowDrawerOpen])

  const handleNarrowBack = (): void => {
    if (narrowView === undefined) setUncontrolledView('middle')
    onNarrowViewChange?.('middle')
    queueMicrotask(() => middleRef.current?.focus({ preventScroll: true }))
  }

  const layoutMode = hasMiddle && narrow ? 'narrow' : 'wide'
  const showCollapseButton = ((middleCollapsible && wideMiddleVisible) || narrowDrawerOpen) && !keepAliveHidden
  const portalCollapseActive = showCollapseButton && headerCollapseSeat !== null
  const renderLocalCollapseBar = showCollapseButton && !headerOverlayActive && headerCollapseSeat === null

  const collapseButtonElement = showCollapseButton
    ? (
      <button
        type="button"
        className="cxr-ui-icon-action cxr-ui-workspace-columns__collapse"
        aria-label={collapseMiddleLabel}
        title={collapseMiddleLabel}
        aria-expanded="true"
        onClick={narrowDrawerOpen ? closeNarrowDrawer : handleCollapseMiddle}
      >
        <HostIcon token="host:sidebar-collapse" surfaceToken="host:sidebar-collapse" size={16} />
      </button>
    )
    : null

  const lastHeaderPaddingRef = React.useRef<string | undefined>(undefined)
  const middleTopPadding = headerOverlayActive
    ? (headerOffset > 0 ? `${headerOffset}px` : 'var(--cx-header-height, 53px)')
    : undefined
  if (middleTopPadding !== undefined) lastHeaderPaddingRef.current = middleTopPadding
  else if (!isMiddleCollapsed) lastHeaderPaddingRef.current = undefined

  const effectiveMiddleTopPadding = middleTopPadding ?? (isMiddleCollapsed ? lastHeaderPaddingRef.current : undefined)

  const renderMiddlePane = (ariaHidden: boolean, collapsed: boolean): React.ReactElement => (
    <div
      ref={middleRef}
      className="cxr-ui-workspace-columns__middle"
      role={middleLabel ? 'region' : undefined}
      aria-label={middleLabel}
      data-collapsed={collapsed ? 'true' : undefined}
      aria-hidden={ariaHidden || collapsed ? true : undefined}
      tabIndex={ariaHidden || collapsed ? undefined : -1}
      style={!ariaHidden && effectiveMiddleTopPadding !== undefined
        ? { paddingTop: effectiveMiddleTopPadding }
        : undefined}
    >
      {renderLocalCollapseBar
        ? (
          <div className="cxr-ui-workspace-columns__middle-bar" data-workspace-local-collapse="true">
            {collapseButtonElement}
          </div>
        )
        : null}
      {middle}
    </div>
  )

  const renderMainPane = (): React.ReactElement => (
    <div
      ref={mainRef}
      className="cxr-ui-workspace-columns__main"
      role={mainLabel ? 'region' : undefined}
      aria-label={mainLabel}
      tabIndex={-1}
    >
      {isMiddleCollapsed && middleCollapsed === undefined
        ? (
          <div className="cxr-ui-workspace-columns__collapsed-header">
            <button
              type="button"
              className="cxr-ui-icon-action cxr-ui-workspace-columns__expand"
              aria-label={expandMiddleLabel}
              title={expandMiddleLabel}
              aria-expanded="false"
              onClick={handleExpandMiddle}
            >
              <HostIcon token="host:sidebar-expand" surfaceToken="host:sidebar-expand" size={16} />
            </button>
          </div>
        )
        : null}
      {narrowBackLabel !== undefined && hasMiddle && narrow && activePane === 'main'
        ? (
          <div className="cxr-ui-workspace-columns__narrow-bar">
            <button
              type="button"
              className="cxr-ui-button cxr-ui-workspace-columns__back"
              data-variant="ghost"
              onClick={handleNarrowBack}
            >
              <HostIcon token="host:sidebar-expand" surfaceToken="host:sidebar-expand" size={16} />
              <span>{narrowBackLabel}</span>
            </button>
          </div>
        )
        : null}
      {main}
      {narrowDrawerOpen
        ? (
          <div
            className="cxr-ui-workspace-columns__scrim"
            aria-hidden="true"
            onClick={closeNarrowDrawer}
          />
        )
        : null}
    </div>
  )

  const overlayLeft = hasMiddle && narrow
  const singlePane = !hasMiddle ? 'right' : undefined

  const portaledCollapse = portalCollapseActive
    ? createPortal(collapseButtonElement, headerCollapseSeat)
    : null

  return (
    <div
      {...props}
      ref={rootRef}
      className={joinClassName('cxr-ui-workspace-columns', className)}
      data-cordisx-layout={WORKSPACE_LAYOUT_CONTRACT}
      data-workspace-middle={hasMiddle ? 'true' : 'false'}
      data-workspace-middle-collapsed={isMiddleCollapsed ? 'true' : undefined}
      data-workspace-keepalive-hidden={keepAliveHidden ? 'true' : undefined}
      data-workspace-mode={layoutMode}
      data-workspace-pane={hasMiddle ? (isMiddleCollapsed ? 'main' : activePane) : 'main'}
    >
      {portaledCollapse}
      <ControlledHorizontalSplitPane
        className="cxr-ui-workspace-columns__split"
        left={hasMiddle ? renderMiddlePane(narrowDrawerClosed, isMiddleCollapsed) : null}
        right={renderMainPane()}
        initialLeftSize={persistedMiddleSizeRef.current}
        minLeftSize={minMiddleSize}
        maxLeftSize={maxMiddleSize}
        separatorLabel={separatorLabel}
        separatorSize={1}
        onLeftSizeChange={syncMiddleSize}
        mountLeft={hasMiddle}
        overlayLeft={overlayLeft}
        leftCollapsed={overlayLeft ? narrowDrawerClosed : isMiddleCollapsed}
        {...(singlePane !== undefined ? { singlePane } : {})}
      />
    </div>
  )
}
