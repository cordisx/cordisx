import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { ManagerSnapshot } from '../../manager.js'
import { type StandaloneNavigationSection, standaloneNavigationSection } from '../components/StandaloneNavigation.js'
import type { StandaloneMarketplaceFilters } from '../components/StandaloneUtilityNavigation.js'
import type { ManagerRoute } from '../model/routes.js'
import { readManagerUiPreferences } from '../model/ui-preferences.js'

export function useUnifiedNavigationState({
  triggerSeat,
  snapshot,
  route,
  surface,
  standaloneMode,
  managerMain,
  titlebarSeat,
  navigationSeat,
}: {
  readonly triggerSeat: HTMLElement
  readonly snapshot: ManagerSnapshot
  readonly route: ManagerRoute
  readonly surface: 'pane' | 'modal'
  readonly standaloneMode: boolean
  readonly managerMain: RefObject<HTMLElement | null>
  readonly titlebarSeat?: HTMLElement | undefined
  readonly navigationSeat?: HTMLElement | undefined
}) {
  const [filters, setFilters] = useState<StandaloneMarketplaceFilters>({
    officialOnly: false,
    certifiedOnly: false,
  })
  const [compact, setCompact] = useState(() => {
    const view = triggerSeat.ownerDocument.defaultView
    return view?.matchMedia?.('(max-width: 760px)').matches ?? false
  })
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const mobileNavTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [collapsedSections, setCollapsedSections] = useState<
    Readonly<Record<StandaloneNavigationSection, boolean>>
  >(() => {
    let compactDefault = false
    try {
      compactDefault = readManagerUiPreferences(triggerSeat.ownerDocument.defaultView?.localStorage)
        .compactSidebarDefault
    } catch { /* ignore unavailable localStorage */ }
    return { settings: compactDefault }
  })

  useEffect(() => {
    const media = triggerSeat.ownerDocument.defaultView?.matchMedia?.('(max-width: 760px)')
    if (media === undefined) return
    const update = () => setCompact(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [triggerSeat])

  const activeSection = standaloneNavigationSection(snapshot, route)
  const mobileNavAvailable = surface !== 'pane' && activeSection !== undefined && compact
  const effectiveMobileNavOpen = mobileNavAvailable && mobileNavOpen

  useEffect(() => {
    if (!mobileNavAvailable && mobileNavOpen) setMobileNavOpen(false)
  }, [mobileNavAvailable, mobileNavOpen])

  const toggleMobileNav = useCallback((trigger: HTMLButtonElement) => {
    mobileNavTriggerRef.current = trigger
    setMobileNavOpen(current => !current)
  }, [])
  const closeMobileNav = useCallback(() => {
    setMobileNavOpen(false)
  }, [])

  const navCollapsed = activeSection !== undefined && !compact && collapsedSections[activeSection]
  const collapseNav = activeSection === undefined
    ? undefined
    : () => {
      setCollapsedSections(current => ({ ...current, [activeSection]: true }))
      queueMicrotask(() => {
        const expandButton = (surface === 'pane' && !standaloneMode ? titlebarSeat : managerMain.current)
          ?.querySelector<HTMLElement>('.cxr-header .cxr-column-expand')
        expandButton?.focus({ preventScroll: true })
      })
    }
  const expandNav = activeSection === undefined
    ? undefined
    : () => {
      setCollapsedSections(current => ({ ...current, [activeSection]: false }))
      queueMicrotask(() => {
        const root = surface === 'pane' && !standaloneMode && navigationSeat !== undefined
          ? navigationSeat
          : triggerSeat.ownerDocument
        root.querySelector<HTMLElement>('.cxr-standalone-settings .cxr-header .cxr-column-collapse')?.focus({
          preventScroll: true,
        })
      })
    }

  return {
    filters,
    setFilters,
    navCollapsed,
    collapseNav,
    expandNav,
    mobileNavAvailable,
    mobileNavOpen: effectiveMobileNavOpen,
    setMobileNavOpen,
    toggleMobileNav,
    closeMobileNav,
    mobileNavTriggerRef,
  }
}
