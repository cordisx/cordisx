import { resolveNativeViewportTitlebarOwner } from './adapter/native-viewport-titlebar.js'
import {
  isManager1117UnderHeaderThread,
  isManager1117WorkspaceHeader,
  resolveManager1117WorkspaceFrame,
} from './adapter/manager-1117-workspace.js'
import { managerTitlebarPresentationRight } from './adapter/manager-titlebar-presentation.js'
import {
  type ManagerCollapsedSidebarSeat,
  resolveManagerCollapsedSidebarSeat,
} from './adapter/manager-collapsed-sidebar.js'

function visible(element: Element): element is HTMLElement {
  const ElementClass = element.ownerDocument.defaultView?.HTMLElement
  if (ElementClass === undefined || !(element instanceof ElementClass)) return false
  return element.getClientRects().length > 0
}

/** Native 26.928 retains inactive pages; only its explicit, non-rendered pages may be ignored. */
export function isRetainedInactiveNativePage(element: Element): boolean {
  return element.closest('[data-app-shell-active-page]')?.getAttribute('data-app-shell-active-page') === 'false'
    && !visible(element)
}

/** Private fallback probe for the current manager trigger. Structured adapters use semantic probes. */
export function resolveManagerTriggerTarget(document: Document): HTMLElement | undefined {
  const candidates = document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')
  const visibleCandidates = [...candidates].filter(candidate =>
    visible(candidate)
    && (candidate.textContent?.trim() === 'Codex'
      || candidate.getAttribute('aria-label')?.trim().endsWith('Codex') === true)
  )
  return visibleCandidates.length === 1 ? visibleCandidates[0] : undefined
}

/** Legacy modal compatibility is unavailable once either 26.924 shell marker is present. */
export function resolveLegacyManagerModalTarget(document: Document): HTMLElement | undefined {
  if (
    document.querySelector(
      'nav[data-app-navigation-rail="true"], header[data-app-shell-titlebar="true"]',
    ) !== null
  ) return undefined
  return resolveManagerTriggerTarget(document)
}

const USAGE_QUOTA_LABEL_PATTERN = /\b(?:usage|quota|credits?|reserve)\b|额度|用量|使用量|剩余|积分/iu
const AVATAR_FOOTER_LABEL_PATTERN = /\b(?:profile|account|settings|workspace)\b|个人资料|账户|账号|设置|工作空间/iu

function isVerticalFooterStack(element: HTMLElement, boundary: HTMLElement): boolean {
  if (element === boundary || element.classList.contains('flex-col')) return true
  const style = element.ownerDocument.defaultView?.getComputedStyle(element)
  return (style?.display === 'flex' || style?.display === 'inline-flex' || style?.display === 'grid')
    && style.flexDirection === 'column'
}

function isUsageQuotaPlaceholder(button: HTMLButtonElement, footerScope: boolean): boolean {
  return footerScope
    && button.getAttribute('aria-hidden') === 'true'
    && button.disabled
    && button.tabIndex === -1
    && button.children.length === 0
}

function isUsageQuotaControl(button: HTMLButtonElement, footerScope: boolean): boolean {
  if (isUsageQuotaPlaceholder(button, footerScope)) return true
  if (!visible(button)) return false
  if (button.querySelector('svg[viewBox="0 0 28 28"]') !== null) return true
  if (
    button.hasAttribute('data-ambient-usage-label')
    || button.hasAttribute('data-sidebar-usage')
    || /\b(?:usage|quota)\b/iu.test(button.getAttribute('data-testid') ?? '')
  ) {
    return true
  }
  const text = [
    button.getAttribute('aria-label') ?? '',
    button.getAttribute('aria-description') ?? '',
    button.getAttribute('title') ?? '',
    button.querySelector('.sr-only')?.textContent ?? '',
  ].join(' ')
  return USAGE_QUOTA_LABEL_PATTERN.test(text)
}

function resolveFooterStackEntry(
  button: HTMLButtonElement,
  boundary: HTMLElement,
): { readonly container: HTMLElement; readonly before: HTMLElement } | undefined {
  let entry: HTMLElement = button
  while (entry.parentElement !== null && entry !== boundary) {
    const parent = entry.parentElement
    const nativeChildren = [...parent.children].filter(
      child => !child.hasAttribute('data-cordisx-manager-rail-item'),
    )
    if (isVerticalFooterStack(parent, boundary) || nativeChildren.length > 1 || parent === boundary) {
      return { container: parent, before: entry }
    }
    entry = parent
  }
  return undefined
}

export type ManagerRailSeatAnchorKind = 'quota' | 'footer' | 'rail-tail'

export interface ManagerRailSeat {
  readonly container: HTMLElement
  readonly before: HTMLElement | null
  readonly homeButton: HTMLButtonElement
  readonly anchorKind: ManagerRailSeatAnchorKind
  readonly quotaButton?: HTMLButtonElement
  readonly footerButton?: HTMLButtonElement
}

/**
 * Host-private bottom-left rail footer seat. Anchors immediately above the
 * native usage quota ring (`额度`), falling back above the footer avatar/profile
 * control (or rail tail) until the async quota ring mounts.
 */
export function resolveManagerRailSeat(document: Document): ManagerRailSeat | undefined {
  const rails = document.querySelectorAll<HTMLElement>('nav[data-app-navigation-rail="true"]')
  const rail = rails[0]
  if (rails.length !== 1 || rail === undefined || !visible(rail)) return undefined

  const homes = rail.querySelectorAll<HTMLButtonElement>('button[data-sidebar-destination="builtin:home"]')
  if (homes.length !== 1) return undefined

  const homeButton = homes[0]
  if (homeButton === undefined || !visible(homeButton)) {
    return undefined
  }

  const managerItems = rail.querySelectorAll<HTMLElement>('[data-cordisx-manager-rail-item]')
  if (managerItems.length > 1) return undefined
  const managerItem = managerItems[0]
  if (
    managerItem !== undefined
    && (managerItem.tagName !== 'DIV' || managerItem.getAttribute('data-cordisx-manager-rail-item') !== 'true')
  ) {
    return undefined
  }

  let destinationsRoot: HTMLElement | null = homeButton
  while (destinationsRoot !== null && destinationsRoot.parentElement !== rail) {
    destinationsRoot = destinationsRoot.parentElement
  }
  if (destinationsRoot === null || destinationsRoot.tagName !== 'DIV') return undefined

  const railChildren = [...rail.children].filter((child): child is HTMLElement =>
    child instanceof (document.defaultView?.HTMLElement ?? HTMLElement)
    && !child.hasAttribute('data-cordisx-manager-rail-item')
  )
  const destinationsIndex = railChildren.indexOf(destinationsRoot)
  if (destinationsIndex < 0) return undefined

  const footerRoots = railChildren.slice(destinationsIndex + 1).filter(
    child => !(child.getAttribute('aria-hidden') === 'true' && child.querySelector('button') === null),
  )

  const footerCandidates: Array<
    { readonly button: HTMLButtonElement; readonly boundary: HTMLElement; readonly dedicatedFooter: boolean }
  > = []
  for (const footerRoot of footerRoots) {
    for (const button of footerRoot.querySelectorAll<HTMLButtonElement>('button')) {
      if (
        button.closest('[data-cordisx-manager-rail-item]') !== null
        || button.hasAttribute('data-cordisx-manager-trigger')
        || button.hasAttribute('data-sidebar-destination')
      ) {
        continue
      }
      footerCandidates.push({ button, boundary: footerRoot, dedicatedFooter: true })
    }
  }

  if (footerCandidates.length === 0) {
    const allDestButtons = [...destinationsRoot.querySelectorAll<HTMLButtonElement>('button')]
      .filter(button =>
        button.closest('[data-cordisx-manager-rail-item]') === null
        && !button.hasAttribute('data-cordisx-manager-trigger')
      )
    let lastDestinationIndex = -1
    for (let index = 0; index < allDestButtons.length; index++) {
      if (allDestButtons[index]!.hasAttribute('data-sidebar-destination')) lastDestinationIndex = index
    }
    for (const button of allDestButtons.slice(lastDestinationIndex + 1)) {
      footerCandidates.push({ button, boundary: destinationsRoot, dedicatedFooter: false })
    }
  }

  const quotaMatches = footerCandidates.filter(({ button, dedicatedFooter }) =>
    isUsageQuotaControl(button, dedicatedFooter)
  )
  if (quotaMatches.length > 1) return undefined
  if (quotaMatches.length === 1) {
    const quotaMatch = quotaMatches[0]!
    const resolved = resolveFooterStackEntry(quotaMatch.button, quotaMatch.boundary)
    if (resolved === undefined) return undefined
    return {
      container: resolved.container,
      before: resolved.before,
      homeButton,
      anchorKind: 'quota',
      quotaButton: quotaMatch.button,
    }
  }

  const visibleFooterButtons = footerCandidates.filter(({ button }) => visible(button))
  if (visibleFooterButtons.length > 0) {
    const avatarFooter = visibleFooterButtons.find(({ button }) =>
      button.querySelector('img, [class*="rounded-full"]') !== null
      || AVATAR_FOOTER_LABEL_PATTERN.test(
        `${button.getAttribute('aria-label') ?? ''} ${button.getAttribute('title') ?? ''} ${button.textContent ?? ''}`,
      )
    ) ?? visibleFooterButtons[0]!
    const resolved = resolveFooterStackEntry(avatarFooter.button, avatarFooter.boundary)
    if (resolved === undefined) {
      return undefined
    }
    return {
      container: resolved.container,
      before: resolved.before,
      homeButton,
      anchorKind: 'footer',
      footerButton: avatarFooter.button,
    }
  }

  return {
    container: rail,
    before: null,
    homeButton,
    anchorKind: 'rail-tail',
  }
}

/**
 * 26.930 page-placed destination titles render in the fixed header at y=44 and
 * may push the main frame below them. Accept only that exact title band.
 */
function pageTitleInset(document: Document, anchorRect: DOMRect, frameRect: DOMRect): number | undefined {
  const inset = frameRect.top - anchorRect.top
  if (inset < 30 || inset > 64) return undefined
  const headers = [...document.querySelectorAll<HTMLElement>('header[data-app-shell-titlebar="true"]')]
    .filter(element => !isRetainedInactiveNativePage(element))
  const header = headers[0]
  if (
    headers.length !== 1 || header === undefined
    || header.parentElement?.getAttribute('data-app-shell-header-placement') !== 'page'
  ) return undefined
  const titles = header.querySelectorAll<HTMLElement>(':scope > [data-app-shell-main-titlebar="true"]')
  const title = titles[0]
  if (titles.length !== 1 || title === undefined || !visible(title)) return undefined
  const titleRect = title.getBoundingClientRect()
  return Math.abs(titleRect.left - anchorRect.left) <= 2 && Math.abs(titleRect.top - anchorRect.top) <= 2
      && Math.abs(titleRect.width - anchorRect.width) <= 2 && Math.abs(titleRect.height - inset) <= 2
    ? inset
    : undefined
}

/** Host-private 26.924 main card. Reject changed or ambiguous native structure. */
export function resolveManagerCardSeat(document: Document): {
  anchor: HTMLElement
  frame: HTMLElement
} | undefined {
  const anchors = [...document.querySelectorAll<HTMLElement>(
    '[data-app-shell-main-content-layout="thread-edge-scroll"], [data-app-shell-main-content-layout="default"], [data-app-shell-main-content-layout="full-bleed"], [data-app-shell-main-content-layout="custom-titlebar"]',
  )].filter(element => !isRetainedInactiveNativePage(element))
  const anchor = anchors[0]
  if (anchors.length !== 1 || anchor === undefined || !visible(anchor)) return undefined
  const ElementClass = document.defaultView?.HTMLElement
  if (ElementClass === undefined) return undefined
  const frames = [...anchor.children].filter((child): child is HTMLElement =>
    child instanceof ElementClass
    && child.hasAttribute('data-app-shell-thread-edge-divider')
  )
  const frame = frames.length === 1
    ? frames[0]
    : frames.length === 0
    ? resolveManager1117WorkspaceFrame(anchor)
    : undefined
  if (frame === undefined || !visible(frame)) return undefined
  if (
    (frame.hasAttribute('data-app-shell-thread-edge-divider')
      && frame.querySelectorAll('[data-app-shell-main-content-top-fade]').length !== 1)
    || frame.querySelectorAll('[data-app-shell-focus-area="main"]').length !== 1
  ) return undefined
  const anchorRect = anchor.getBoundingClientRect()
  const frameRect = frame.getBoundingClientRect()
  const rail = document.querySelector<HTMLElement>('nav[data-app-navigation-rail="true"]')
  const railRect = rail?.getBoundingClientRect()
  const inset = Math.abs(anchorRect.top - frameRect.top) <= 2 ? 0 : pageTitleInset(document, anchorRect, frameRect)
  if (
    anchorRect.width < 320 || anchorRect.height < 240
    || (anchorRect.top < 36 && !isManager1117UnderHeaderThread(anchor))
    || railRect === undefined || anchorRect.left < railRect.right
    || inset === undefined
    || Math.abs(anchorRect.left - frameRect.left) > 2
    || Math.abs(anchorRect.width - frameRect.width) > 2
    || Math.abs(anchorRect.height - inset - frameRect.height) > 2
  ) return undefined
  return { anchor, frame }
}

export interface ManagerTwoPaneSeat {
  readonly rail: HTMLElement
  readonly sidebar: {
    readonly navigation: HTMLElement
    readonly container: HTMLElement
    /** Exact direct native children to preserve while the Host projection is open. */
    readonly native: readonly HTMLElement[]
    /** The separate 26.924 aside resize strip overlaps the Host pane boundary. */
    readonly resizer: HTMLElement
  }
  readonly main: {
    readonly anchor: HTMLElement
    readonly frame: HTMLElement
  }
  /** Snapshot only. Consumers must re-resolve before applying a projection. */
  readonly geometry: {
    readonly railRight: number
    readonly sidebarLeft: number
    readonly sidebarRight: number
    readonly mainLeft: number
    readonly top: number
    readonly bottom: number
  }
  readonly provenance: 'codex-26.924-native-two-pane'
}

/** Host-private paired seat for the 26.924 rail + current native sidebar + main card layout. */
export function resolveManagerTwoPaneSeat(document: Document): ManagerTwoPaneSeat | undefined {
  const card = resolveManagerCardSeat(document)
  const rails = document.querySelectorAll<HTMLElement>('nav[data-app-navigation-rail="true"]')
  const rail = rails[0]
  if (
    card === undefined || rails.length !== 1 || rail === undefined || !visible(rail)
  ) return undefined

  const railRect = rail.getBoundingClientRect()
  const mainRect = card.anchor.getBoundingClientRect()
  const near = (left: number, right: number) =>
    Number.isFinite(left) && Number.isFinite(right)
    && Math.abs(left - right) <= 2
  if (!near(railRect.left, 0) || railRect.width < 40 || railRect.width > 80) return undefined

  const ElementClass = document.defaultView?.HTMLElement
  if (ElementClass === undefined) return undefined
  const navigations = [...document.querySelectorAll<HTMLElement>('nav[role="navigation"], nav:not([role])[aria-label]')]
  // 26.930 Spaces nests its labelled list navigation inside the sidebar navigation.
  const candidates = navigations
    .filter(navigation => !navigations.some(outer => outer !== navigation && outer.contains(navigation)))
    .flatMap(navigation => {
      if (
        !visible(navigation) || rail.contains(navigation)
        || card.anchor.contains(navigation) || navigation.contains(card.anchor)
      ) return []
      const navRect = navigation.getBoundingClientRect()
      if (
        navRect.width < 180 || navRect.width > 420 || navRect.height < 240
        || !near(railRect.right, navRect.left) || !near(navRect.right, mainRect.left)
        || (!near(navRect.top, mainRect.top) && !isManager1117UnderHeaderThread(card.anchor, navRect.top))
        || !near(navRect.bottom, mainRect.bottom)
      ) return []
      const children = [...navigation.children]
      const hostRoots = children.filter(child => child.hasAttribute('data-cordisx-manager-sidebar-root'))
      if (
        hostRoots.length > 1
        || (hostRoots.length === 1 && (
          hostRoots[0] !== children.at(-1)
          || hostRoots[0]?.tagName !== 'DIV'
          || hostRoots[0]?.getAttribute('data-cordisx-manager-sidebar-root') !== 'true'
        ))
      ) return []
      const native = children.filter((child): child is HTMLElement =>
        child instanceof ElementClass && !child.hasAttribute('data-cordisx-manager-sidebar-root')
      )
      if (native.length === 0 || native.length + hostRoots.length !== children.length) return []
      const aside = navigation.closest<HTMLElement>('aside[data-app-shell-left-panel-appearance]')
      if (aside === null || !aside.contains(rail)) return []
      const resizers = [...aside.children]
        .filter((child): child is HTMLElement => child instanceof ElementClass)
        .flatMap(wrapper => {
          if (navigation.contains(wrapper) || rail.contains(wrapper)) return []
          const separators = wrapper.querySelectorAll<HTMLElement>(
            ':scope > [role="separator"][aria-orientation="vertical"]',
          )
          // 26.1111 puts the separator semantics on the aside's direct resize strip.
          const direct = wrapper.matches('[role="separator"][aria-orientation="vertical"]')
            && wrapper.children.length === 1 && wrapper.firstElementChild?.getAttribute('aria-hidden') === 'true'
          if (separators.length !== 1 && !direct) return []
          const matchesResizeStrip = (node: HTMLElement) => {
            const rect = node.getBoundingClientRect()
            return rect.width >= 6 && rect.width <= 24 && rect.height >= navRect.height * 0.8
              && Math.abs((rect.left + rect.right) / 2 - navRect.right) <= 8
          }
          if (matchesResizeStrip(wrapper)) return [wrapper]
          // 26.1120 wraps the actual strip in a full-width pointer-transparent layer.
          const separator = separators[0]
          const wrapperRect = wrapper.getBoundingClientRect()
          const asideRect = aside.getBoundingClientRect()
          return separator !== undefined && wrapper.children.length === 1
              && document.defaultView?.getComputedStyle(wrapper).pointerEvents === 'none'
              && near(wrapperRect.left, asideRect.left) && near(wrapperRect.right, asideRect.right)
              && separator.children.length === 1 && separator.firstElementChild?.getAttribute('aria-hidden') === 'true'
              && matchesResizeStrip(separator)
            ? [separator]
            : []
        })
      if (resizers.length !== 1) return []
      return [{ navigation, native, navRect, resizer: resizers[0]! }]
    })
  if (candidates.length !== 1) return undefined
  const { navigation, native, navRect, resizer } = candidates[0]!

  return {
    rail,
    sidebar: { navigation, container: navigation, native, resizer },
    main: card,
    geometry: {
      railRight: railRect.right,
      sidebarLeft: navRect.left,
      sidebarRight: navRect.right,
      mainLeft: mainRect.left,
      top: navRect.top,
      bottom: navRect.bottom,
    },
    provenance: 'codex-26.924-native-two-pane',
  }
}

/**
 * 26.930 full-view threads hide the main slot and render one native tab row in
 * its titlebar content. The Host then seats on the pointer-transparent title.
 */
function isTabRowTitle(bar: HTMLElement, title: HTMLElement | undefined, slot: HTMLElement | undefined): boolean {
  if (
    bar.getAttribute('data-app-shell-tab-row') !== 'true' || title === undefined
    || slot === undefined || visible(slot)
  ) return false
  const contents = title.querySelectorAll<HTMLElement>(':scope > [data-app-shell-titlebar-content="true"]')
  const rows = contents[0]?.querySelectorAll<HTMLElement>('[data-app-shell-tab-row="true"]')
  return contents.length === 1 && contents[0]!.contains(slot) && rows?.length === 1 && visible(rows[0]!)
}

/** 26.1103 insets the main title 6px beneath its single native layout action. */
function isInsetWorkspaceTitle(bar: HTMLElement, title: HTMLElement, slot: HTMLElement, end: HTMLElement): boolean {
  const view = bar.ownerDocument.defaultView
  const owner = resolveNativeViewportTitlebarOwner(bar)
  const wrapper = slot.parentElement
  const buttons = end.querySelectorAll('button')
  if (
    view === null || owner?.workspace === undefined
    || !['default', 'thread-edge-scroll'].includes(bar.getAttribute('data-app-shell-header-layout') ?? '')
    || owner.surface?.getAttribute('data-app-shell-unified-tab-strip') !== 'false'
    || wrapper?.getAttribute('data-app-shell-header-obstacle') !== 'true' || wrapper.parentElement !== title
    || !visible(wrapper) || buttons.length !== 1
    || buttons[0]?.getAttribute('data-app-shell-workspace-layout-toggle') !== 'main'
    || view.getComputedStyle(title).position !== 'absolute'
    || [...title.querySelectorAll('button,a[href],input,select,textarea,[role="button"]')].some(element =>
      !slot.contains(element) && visible(element) && view.getComputedStyle(element).visibility === 'visible'
    )
  ) return false
  const barRect = bar.getBoundingClientRect()
  const titleRect = title.getBoundingClientRect()
  const slotRect = slot.getBoundingClientRect()
  const wrapperRect = wrapper.getBoundingClientRect()
  const endRect = end.getBoundingClientRect()
  const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 2
  return near(titleRect.left, slotRect.left) && near(titleRect.top, barRect.top)
    && near(titleRect.right, barRect.right) && near(titleRect.bottom, barRect.bottom)
    && near(titleRect.right - slotRect.right, 6)
    && near(endRect.width, bar.getAttribute('data-app-shell-header-layout') === 'thread-edge-scroll' ? 43 : 36)
    && near(wrapperRect.left, slotRect.left) && near(wrapperRect.top, slotRect.top)
    && near(wrapperRect.right, slotRect.right) && near(wrapperRect.bottom, slotRect.bottom)
}

/** 26.924 exposes one title surface between its native start and end controls. */
export function resolveManagerTitlebarSeat(document: Document): {
  readonly slot: HTMLElement
  readonly native: readonly HTMLElement[]
  /** Viewport bounds for Host chrome, excluding an end control overlaid on the native main slot. */
  readonly bounds: Readonly<{ left: number; top: number; width: number; height: number }>
} | undefined {
  const bars = [...document.querySelectorAll<HTMLElement>('header[data-app-shell-titlebar="true"]')]
    .filter(element => !isRetainedInactiveNativePage(element))
  const bar = bars[0]
  if (bars.length !== 1 || bar === undefined || !visible(bar)) return undefined
  const titles = bar.querySelectorAll<HTMLElement>(
    ':scope > [data-app-shell-main-titlebar="true"][data-testid="app-shell-header-context-menu-surface"]',
  )
  const markerLight = isManager1117WorkspaceHeader(bar)
    && bar.parentElement?.getAttribute('data-app-shell-unified-tab-strip') === 'false'
  const slots = titles[0]?.querySelectorAll<HTMLElement>(
    markerLight
      ? ':scope > div > [data-app-shell-focus-area="main"]'
      : '[data-app-shell-titlebar-slot="main"][data-app-shell-focus-area="main"]',
  )
  const starts = bar.querySelectorAll<HTMLElement>('[data-app-shell-header-slot="start"]')
  const ends = bar.querySelectorAll<HTMLElement>('[data-app-shell-header-slot="end"]')
  const slot = isTabRowTitle(bar, titles[0], slots?.[0]) ? titles[0] : slots?.[0]
  if (
    titles.length !== 1 || slots?.length !== 1 || starts.length !== 1 || ends.length !== 1
    || slot === undefined || !visible(slot)
  ) return undefined

  // 26.930 groups its workspace layout toggles (and a summary popover beside
  // a tab row) in the end slot. Earlier builds expose at most one 36px control.
  const endButtons = [...ends[0]!.querySelectorAll<HTMLElement>('button')]
  const layoutToggles = endButtons.filter(button => button.hasAttribute('data-app-shell-workspace-layout-toggle'))
  const endToolbar = layoutToggles.length > 0 && layoutToggles.length <= 2 && endButtons.length <= 3
    && ends[0]!.querySelector('[role="tab"]') === null
  const barRect = bar.getBoundingClientRect()
  const slotRect = slot.getBoundingClientRect()
  const startRect = starts[0]!.getBoundingClientRect()
  const endRect = ends[0]!.getBoundingClientRect()
  const safeRight = Math.min(slotRect.right, endRect.left)
  if (
    barRect.width <= 0 || barRect.height < 30 || barRect.height > 80
    || slotRect.width < 200 || slotRect.height < 30 || safeRight - slotRect.left < 200
    || Math.abs(slotRect.top - barRect.top) > 2
    || Math.abs(slotRect.left - startRect.right) > 2
    || Math.abs(endRect.top - barRect.top) > 2 || endRect.width <= 0 || endRect.width > (endToolbar ? 120 : 64)
    || Math.abs(endRect.right - barRect.right) > 2
    || slotRect.right > barRect.right + 2 || endRect.left < slotRect.left
    || (slotRect.right > endRect.left + 2 && endRect.right > slotRect.right + 2
      && !isInsetWorkspaceTitle(bar, titles[0]!, slot, ends[0]!))
  ) return undefined

  const ElementClass = document.defaultView?.HTMLElement
  if (ElementClass === undefined) return undefined
  const children = [...slot.children]
  const hostSeats = children.filter(child => child.hasAttribute('data-cordisx-manager-titlebar-seat'))
  if (
    hostSeats.length > 1
    || (hostSeats.length === 1 && (
      hostSeats[0] !== children.at(-1) || hostSeats[0]?.tagName !== 'DIV'
      || hostSeats[0]?.getAttribute('data-cordisx-manager-titlebar-seat') !== 'true'
    ))
  ) return undefined
  const nativeTitle = children.filter((child): child is HTMLElement =>
    child instanceof ElementClass && !child.hasAttribute('data-cordisx-manager-titlebar-seat')
  )
  if (nativeTitle.length + hostSeats.length !== children.length || ends[0]?.parentElement !== bar) return undefined
  const pageActions = [...titles[0]!.querySelectorAll<HTMLElement>('[data-app-shell-header-obstacle="true"]')]
    .filter(node => !slot.contains(node) && !node.contains(slot))
    .filter(node => {
      const rect = node.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.left >= safeRight - 2
        && rect.right <= endRect.left + 2 && node.querySelector('button') !== null
    })
  if (pageActions.length > 1 || (!endToolbar && endButtons.length > 1)) return undefined
  const native = [...nativeTitle, ...pageActions, ...(endButtons.length > 0 ? [ends[0]!] : [])]
  const right = managerTitlebarPresentationRight(bar, slot, pageActions, safeRight, endRect.left)
  return {
    slot,
    native,
    bounds: { left: slotRect.left, top: slotRect.top, width: right - slotRect.left, height: slotRect.height },
  }
}

export interface ManagerRailOnlySeat {
  readonly rail: HTMLElement
  readonly sidebar: {
    /** The Host projection is placed beside the rail, never over it. */
    readonly container: HTMLElement
    readonly native: readonly HTMLElement[]
    readonly left: number
    readonly width: number
    readonly inMain: boolean
  }
  readonly main: { readonly anchor: HTMLElement; readonly frame: HTMLElement }
  readonly provenance: 'codex-26.924-rail-only'
}

export type ManagerPaneSeat = ManagerTwoPaneSeat | ManagerRailOnlySeat | ManagerCollapsedSidebarSeat

/** 26.924 pages with a rail and main viewport but no native navigation pane. */
export function resolveManagerRailOnlySeat(document: Document): ManagerRailOnlySeat | undefined {
  const rails = document.querySelectorAll<HTMLElement>('nav[data-app-navigation-rail="true"]')
  const rail = rails[0]
  const asides = document.querySelectorAll<HTMLElement>('aside[data-app-shell-left-panel-appearance]')
  const aside = asides[0]
  const anchors = [...document.querySelectorAll<HTMLElement>(
    '[data-app-shell-main-content-layout="default"], [data-app-shell-main-content-layout="custom-titlebar"], [data-app-shell-main-content-layout="full-bleed"]',
  )].filter(element => !isRetainedInactiveNativePage(element))
  const anchor = anchors[0]
  if (
    rails.length !== 1 || rail === undefined || !visible(rail)
    || asides.length !== 1 || aside === undefined || !visible(aside) || !aside.contains(rail)
    || anchors.length !== 1 || anchor === undefined || !visible(anchor)
    // 26.930 keeps its collapsed zero-width sidebar navigation mounted in the aside.
    || [...aside.querySelectorAll('nav')].some(navigation =>
      navigation !== rail && visible(navigation) && navigation.getBoundingClientRect().width > 0
    )
  ) return undefined
  const ElementClass = document.defaultView?.HTMLElement
  if (ElementClass === undefined) return undefined
  const frames = [...anchor.children].filter((child): child is HTMLElement =>
    child instanceof ElementClass && child.hasAttribute('data-app-shell-thread-edge-divider')
  )
  const frame = frames[0]
  if (
    frames.length !== 1 || frame === undefined || !visible(frame)
    || frame.querySelectorAll('[data-app-shell-focus-area="main"]').length !== 1
    || frame.querySelectorAll('[data-app-shell-main-content-top-fade]').length > 1
  ) return undefined
  const railRect = rail.getBoundingClientRect()
  const asideRect = aside.getBoundingClientRect()
  const mainRect = anchor.getBoundingClientRect()
  const frameRect = frame.getBoundingClientRect()
  const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 2
  if (
    !near(railRect.left, 0) || railRect.width < 40 || railRect.width > 80
    || !near(railRect.top, asideRect.top) || !near(railRect.bottom, asideRect.bottom)
    || !near(asideRect.left, 0) || !near(asideRect.right, mainRect.left)
    || !near(mainRect.top, railRect.top) || !near(mainRect.bottom, railRect.bottom)
    || !near(mainRect.left, frameRect.left) || !near(mainRect.top, frameRect.top)
    || !near(mainRect.width, frameRect.width) || !near(mainRect.height, frameRect.height)
    || mainRect.top < 36 || mainRect.height < 240
  ) return undefined
  if (!near(asideRect.right, railRect.right) || mainRect.width < 558) return undefined
  const sidebarWidth = 238
  const container = anchor
  const native: HTMLElement[] = []
  let railBranch: Element = rail
  for (let depth = 0; railBranch.parentElement !== aside && depth < 8; depth++) {
    const parent = railBranch.parentElement
    if (parent === null || !aside.contains(parent)) return undefined
    native.push(
      ...[...parent.children].filter((child): child is HTMLElement =>
        child instanceof ElementClass && child !== railBranch
        && !child.hasAttribute('data-cordisx-manager-sidebar-root')
      ),
    )
    railBranch = parent
  }
  if (railBranch.parentElement !== aside) return undefined
  native.push(
    ...[...aside.children].filter((child): child is HTMLElement =>
      child instanceof ElementClass && child !== railBranch && !child.hasAttribute('data-cordisx-manager-sidebar-root')
    ),
  )
  const roots = document.querySelectorAll('[data-cordisx-manager-sidebar-root]')
  if (roots.length > 1 || (roots.length === 1 && roots[0]?.parentElement !== container)) return undefined
  return {
    rail,
    sidebar: { container, native, left: 0, width: sidebarWidth, inMain: true },
    main: { anchor, frame },
    provenance: 'codex-26.924-rail-only',
  }
}

export function resolveManagerPaneSeat(document: Document): ManagerPaneSeat | undefined {
  return resolveManagerTwoPaneSeat(document)
    ?? resolveManagerCollapsedSidebarSeat(
      document,
      resolveManagerRailSeat(document)?.homeButton.closest<HTMLElement>('nav[data-app-navigation-rail="true"]')
        ?? undefined,
      resolveManagerCardSeat(document),
    )
    ?? resolveManagerRailOnlySeat(document)
}
