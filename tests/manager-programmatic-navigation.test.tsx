import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  AnimatedBrandMark: () => <span />,
  BrandMark: () => <span data-brand-mark="true" />,
  createBrandMarkElement: (document: Document, className?: string) => {
    const node = document.createElement('span')
    node.className = className ?? ''
    node.dataset.brandMark = 'true'
    return node
  },
}))
vi.mock('../packages/cli/src/renderer/host-ui/HostForm.js', () => ({
  HOST_FORM_REACT_STYLES: '',
  HostForm: ({ plugin }: { readonly plugin: { readonly id: string } }) => <div data-plugin-config-form={plugin.id} />,
}))
import type { ManagerModel, ManagerSnapshot } from '../packages/cli/src/renderer/manager.js'
import type { ManagedManagerPageMount, ManagerContentPresentation } from '../packages/cli/src/renderer/navigation.js'
import { installReactCordisXManager } from '../packages/cli/src/renderer/manager/install.js'
import { HostManagerNavigationController } from '../packages/cli/src/renderer/manager/navigation-controller.js'
import { bindNativeRailSelection, createNativeRouteSource } from './helpers/native-rail-navigation.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='

const previous = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  getComputedStyle: globalThis.getComputedStyle,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => Object.assign(globalThis, previous))

function snapshot(): ManagerSnapshot {
  return {
    version: '0.1.0',
    plugins: [{
      id: 'gateway',
      source: 'file:///gateway',
      name: 'Gateway',
      inject: [],
      config: { endpoint: 'http://localhost' },
      status: 'active',
      configuration: {
        namespace: 'gateway',
        schemaKind: 'schemastery',
        applies: 'live',
        writable: true,
        revision: 1,
        lastGoodRevision: 1,
        value: { endpoint: 'http://localhost' },
        fields: [{
          namespace: 'gateway',
          path: ['endpoint'],
          type: 'string',
          value: 'http://localhost',
          disabled: false,
          required: true,
        }],
        secrets: [],
      },
    }],
    registrations: [],
    commands: [],
    navigation: { routes: [], pages: [], outlets: [] },
    localization: { locale: 'en', direction: 'ltr', version: 1 },
    localeCatalogs: [],
    localizationDiagnostics: [],
    permissions: [],
    settingsTabs: [],
    settingsNavigationItems: [{
      id: 'chatroom:team',
      owner: 'chatroom',
      group: 'before-settings',
      order: 10,
      disabled: false,
      title: 'Team Architecture',
      description: 'Entities',
      pageTitle: 'Team Architecture',
      pageDescription: 'Entities',
      icon: {
        kind: 'raster-image',
        image: {
          $schema:
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/raster-image-snapshot.v1.schema.json',
          contract: 'cordisx.raster-image-snapshot/v1',
          schemaVersion: 1,
          mediaType: 'image/png',
          encoding: 'base64',
          data: PNG,
          width: 1,
          height: 1,
        },
      },
      route: { id: 'team' },
    }],
    platform: {
      hostId: 'test',
      hostName: 'test',
      mode: 'unavailable',
      supportedCapabilities: [],
      diagnostics: [],
      secondConnectionCreated: false,
      rawBridgeExposed: false,
    },
  }
}

describe('programmatic Manager identity detail navigation', () => {
  it('opens Manager in a fixed modal across 26.924 two-pane layouts without mutating native nodes or failing on missing pane seats', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><head></head><body>
      <aside data-app-shell-left-panel-appearance="default"><nav data-app-navigation-rail="true"><div>
        <div><button data-sidebar-destination="builtin:home" aria-current="page" data-selected="">Home</button></div>
        <div class="contents"><button data-sidebar-destination="builtin:automations">Automations</button></div>
      </div></nav>
      <nav role="navigation" aria-label="Home">
        <div id="native-sidebar-header"><button id="native-sidebar-action">New conversation</button></div>
        <div data-app-action-sidebar-scroll><button id="native-conversation">Conversation</button></div>
      </nav>
      <div id="native-sidebar-resizer"><div role="separator" aria-orientation="vertical"></div></div></aside>
      <header data-app-shell-titlebar="true" style="position:fixed;pointer-events:none">
        <div data-app-shell-header-slot="start"><button id="native-back" style="pointer-events:auto">Back</button><button id="native-forward" style="pointer-events:auto">Forward</button></div>
        <div data-app-shell-main-titlebar="true" data-testid="app-shell-header-context-menu-surface" style="pointer-events:none">
          <div data-app-shell-titlebar-slot="main" data-app-shell-focus-area="main">
            <span id="native-title">Native title</span>
          </div>
        </div>
        <div data-app-shell-header-slot="end"><button id="native-window-action" style="pointer-events:auto">Window</button></div>
      </header>
      <div data-app-shell-main-content-layout="default"><div data-app-shell-thread-edge-divider="false">
        <div data-app-shell-main-content-top-fade="visible"></div>
        <div data-app-shell-focus-area="main"><button id="native-action">Native</button></div>
      </div></div>
    </body></html>`,
      { url: 'app://-/index.html' },
    )
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      MutationObserver: dom.window.MutationObserver,
      getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
      requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
      cancelAnimationFrame: (handle: number) => clearTimeout(handle),
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    const document = dom.window.document
    Object.defineProperty(dom.window.Node.prototype, 'attachEvent', { value: () => {} })
    Object.defineProperty(dom.window.Node.prototype, 'detachEvent', { value: () => {} })
    const rail = document.querySelector<HTMLElement>('nav')!
    bindNativeRailSelection(rail)
    const sidebarNavigation = document.querySelector<HTMLElement>('nav[role="navigation"]')!
    const sidebar = sidebarNavigation
    const sidebarHeader = document.getElementById('native-sidebar-header')!
    const sidebarScroll = document.querySelector<HTMLElement>('[data-app-action-sidebar-scroll]')!
    const nativeResizer = document.getElementById('native-sidebar-resizer')!
    const anchor = document.querySelector<HTMLElement>('[data-app-shell-main-content-layout]')!
    const frame = anchor.firstElementChild as HTMLElement
    const titlebar = document.querySelector<HTMLElement>('[data-app-shell-titlebar]')!
    const titlebarMain = document.querySelector<HTMLElement>('[data-app-shell-titlebar-slot="main"]')!
    const nativeTitle = document.getElementById('native-title')!
    for (
      const element of document.querySelectorAll(
        'nav,aside,button,header,[data-app-shell-main-titlebar],[data-app-shell-titlebar-slot],'
          + '[data-app-shell-header-slot],[data-app-action-sidebar-scroll],'
          + '[data-app-shell-main-content-layout],[data-app-shell-thread-edge-divider]',
      )
    ) {
      element.getClientRects = () => ({ length: 1 }) as DOMRectList
    }
    sidebarHeader.getClientRects = () => ({ length: 1 }) as DOMRectList
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, right: left + width, bottom: top + height, width, height }) as DOMRect
    const sidebarWidth = () => Number.parseFloat(sidebar.style.width) || 238
    const contentRect = () => rect(52 + sidebarWidth(), 44, 1238 - sidebarWidth(), 800)
    rail.getBoundingClientRect = () => rect(0, 0, 52, 844)
    sidebar.getBoundingClientRect = () => rect(52, 44, sidebarWidth(), 800)
    sidebarHeader.getBoundingClientRect = () => rect(52, 44, 238, 90)
    sidebarScroll.getBoundingClientRect = () => rect(52, 134, 238, 710)
    nativeResizer.getBoundingClientRect = () => rect(44 + sidebarWidth(), 44, 16, 800)
    anchor.getBoundingClientRect = contentRect
    frame.getBoundingClientRect = contentRect
    titlebar.getBoundingClientRect = () => rect(0, 0, 1290, 44)
    titlebarMain.getBoundingClientRect = () => rect(290, 0, 1000, 44)
    const nativeHeaderTitle = document.querySelector<HTMLElement>('[data-app-shell-main-titlebar]')!
    nativeHeaderTitle.getBoundingClientRect = () => rect(290, 0, 1000, 44)
    document.querySelector<HTMLElement>('[data-app-shell-header-slot="start"]')!.getBoundingClientRect = () =>
      rect(0, 0, 290, 44)
    document.querySelector<HTMLElement>('[data-app-shell-header-slot="end"]')!.getBoundingClientRect = () =>
      rect(1254, 0, 36, 44)
    const nativeBack = document.getElementById('native-back')!
    const nativeForward = document.getElementById('native-forward')!
    const nativeWindowAction = document.getElementById('native-window-action')!
    nativeBack.getBoundingClientRect = () => rect(88, 8, 28, 28)
    nativeForward.getBoundingClientRect = () => rect(122, 8, 28, 28)
    nativeWindowAction.getBoundingClientRect = () => rect(1260, 8, 28, 28)
    const nativeGetComputedStyle = dom.window.getComputedStyle.bind(dom.window)
    const regions = new Map<Element, string>([
      [titlebar, 'drag'],
      [nativeHeaderTitle, 'none'],
      [nativeBack, 'no-drag'],
      [nativeForward, 'no-drag'],
      [nativeWindowAction, 'no-drag'],
    ])
    Object.defineProperty(dom.window, 'getComputedStyle', {
      value: (element: Element) => {
        const style = nativeGetComputedStyle(element)
        Object.defineProperty(style, 'webkitAppRegion', { value: regions.get(element) ?? '' })
        return style
      },
    })
    Object.defineProperty(document, 'elementFromPoint', { value: () => document.body })
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', {
      value: () => ({ length: 1 }) as DOMRectList,
    })
    const nativeGetBoundingClientRect = dom.window.HTMLElement.prototype.getBoundingClientRect
    dom.window.HTMLElement.prototype.getBoundingClientRect = function() {
      if (this.hasAttribute('data-cordisx-manager-titlebar-seat')) {
        const parentLeft = this.parentElement?.getBoundingClientRect().left ?? 0
        return rect(
          parentLeft + (Number.parseFloat(this.style.left) || 0),
          0,
          Number.parseFloat(this.style.width) || 0,
          44,
        )
      }
      if (this.hasAttribute('data-cordisx-manager-sidebar-resizer')) {
        return rect(52 + sidebarWidth() - 5, 44, 10, 800)
      }
      return nativeGetBoundingClientRect.call(this)
    }
    globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window)
    const originalInert = frame.inert
    const sidebarHeaderInert = sidebarHeader.inert
    const sidebarScrollInert = sidebarScroll.inert
    const nativeResizerInert = nativeResizer.inert
    const model = {
      snapshot,
      subscribe: () => () => {},
      setPluginBlocked: async () => {},
      setPermissionPolicy: async () => {},
    } as unknown as ManagerModel
    let dispose: (() => void) | undefined
    const settleManager = async () => {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0))
      })
    }
    const trigger = () => document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!
    const nativeRouteHistory = createNativeRouteSource(rail)
    try {
      await act(async () => {
        dispose = installReactCordisXManager(document, model, { nativeRouteHistory })
      })
      expect(trigger()).not.toBeNull()

      frame.removeAttribute('data-app-shell-thread-edge-divider')
      await act(async () => {
        trigger().click()
      })
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).not.toBeNull()
      expect(document.querySelector('[data-cordisx-manager-pane]')).toBeNull()
      expect(trigger().getAttribute('aria-description')).toBeNull()
      await act(async () => {
        trigger().click()
      })
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()

      titlebarMain.removeAttribute('data-app-shell-titlebar-slot')
      await act(async () => {
        trigger().click()
      })
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).not.toBeNull()
      expect(frame.getAttribute('aria-hidden')).toBeNull()
      expect(frame.inert).toBe(originalInert)
      expect(sidebarHeader.inert).toBe(sidebarHeaderInert)
      expect(sidebarScroll.inert).toBe(sidebarScrollInert)
      expect(nativeResizer.inert).toBe(nativeResizerInert)
      expect(nativeTitle.style.visibility).toBe('')
      titlebarMain.setAttribute('data-app-shell-titlebar-slot', 'main')

      const modal = document.querySelector<HTMLElement>('[data-cordisx-manager-modal="true"]')!
      expect(document.querySelector('[data-cordisx-react-manager]')?.parentElement).toBe(document.body)
      await act(async () => {
        modal.querySelector<HTMLButtonElement>('[data-standalone-settings-trigger="true"]')?.click()
      })
      await act(async () => {
        modal.querySelector<HTMLButtonElement>('[data-tab="plugins"]')?.click()
      })
      expect(modal.querySelector('.cxr-sidebar .cxr-nav')).not.toBeNull()
      expect(modal.querySelector('.cxr-header .cxr-heading')?.textContent).toContain('Plugins')
      expect(document.querySelector('[data-cordisx-manager-sidebar-resizer]')).toBeNull()
      expect(titlebarMain.querySelector('[data-cordisx-manager-titlebar-seat]')).toBeNull()

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-plugin-id="gateway"]')?.click()
      })
      expect(modal.querySelector('.cxr-header-seat [aria-label="Back"]')).not.toBeNull()
      await act(async () => {
        modal.querySelector<HTMLButtonElement>('.cxr-header-seat [aria-label="Back"]')?.click()
      })
      expect(modal.querySelector('.cxr-header-seat [aria-label="Back"]')).toBeNull()

      await act(async () => {
        modal.querySelector<HTMLButtonElement>('[data-tab="model-services"]')?.click()
      })
      expect(modal.querySelector('[data-tab="model-services"]')?.getAttribute('aria-current')).toBe('page')
      expect(modal.querySelector('.cxr-heading')?.textContent).toContain('Model')

      await act(async () => {
        trigger().click()
      })
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()
      expect(document.querySelector('[data-cordisx-manager-pane]')).toBeNull()
      expect(frame.getAttribute('aria-hidden')).toBeNull()
      expect(frame.inert).toBe(originalInert)
      expect(sidebarHeader.getAttribute('aria-hidden')).toBeNull()
      expect(sidebarScroll.getAttribute('aria-hidden')).toBeNull()
      expect(sidebar.style.width).toBe('')
    } finally {
      await act(async () => dispose?.())
      dom.window.close()
    }
  })

  it.each(['custom-titlebar', 'default'] as const)(
    'projects a rail-only Manager on %s and restores the native page',
    async layout => {
      const dom = new JSDOM(
        `<!doctype html><html><head></head><body>
        <header data-app-shell-titlebar="true" data-app-shell-application-menu-bar="false"
          data-app-shell-header-layout="${layout}" style="position:fixed;pointer-events:none">
          <div data-app-shell-header-slot="start" data-app-shell-header-obstacle="true"></div>
          <div data-app-shell-main-titlebar="true" data-testid="app-shell-header-context-menu-surface"
            style="pointer-events:none"><span>Native page title</span></div>
          <div style="pointer-events:none"><button id="native-back" style="pointer-events:auto">Back</button>
            <button id="native-forward" style="pointer-events:auto">Forward</button></div>
          <div data-app-shell-header-slot="end" data-app-shell-header-obstacle="true"></div>
          <div></div>
        </header>
        <aside data-app-shell-left-panel-appearance="default"><div>
          <nav data-app-navigation-rail="true" aria-label="应用导航"><div>
            <div><button data-sidebar-destination="builtin:home" aria-current="page" data-selected="">Home</button></div>
            <div><button data-sidebar-destination="builtin:automations">Automations</button></div>
            <div><button data-sidebar-destination="builtin:library">Library</button></div>
          </div></nav>
        </div><div id="native-resizer"></div></aside>
        <div data-app-shell-main-content-layout="${layout}"><div data-app-shell-thread-edge-divider="false">
          <div data-app-shell-main-content-top-fade="hidden"></div>
          <div data-app-shell-focus-area="main"><button id="native-action">Native action</button></div>
        </div></div>
      </body></html>`,
        { url: 'app://-/index.html' },
      )
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        HTMLElement: dom.window.HTMLElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
        MutationObserver: dom.window.MutationObserver,
        requestAnimationFrame: (callback: FrameRequestCallback) => {
          callback(0)
          return 0
        },
        cancelAnimationFrame: () => {},
        IS_REACT_ACT_ENVIRONMENT: true,
      })
      Object.defineProperty(dom.window.Node.prototype, 'attachEvent', { value: () => {} })
      Object.defineProperty(dom.window.Node.prototype, 'detachEvent', { value: () => {} })
      const document = dom.window.document
      const rail = document.querySelector<HTMLElement>('nav')!
      bindNativeRailSelection(rail)
      const aside = document.querySelector<HTMLElement>('aside')!
      const header = document.querySelector<HTMLElement>('header')!
      const headerStart = header.querySelector<HTMLElement>('[data-app-shell-header-slot="start"]')!
      const headerEnd = header.querySelector<HTMLElement>('[data-app-shell-header-slot="end"]')!
      const nativeTitle = header.querySelector<HTMLElement>('[data-app-shell-main-titlebar]')!
      const nativeBack = document.getElementById('native-back')!
      const nativeForward = document.getElementById('native-forward')!
      const anchor = document.querySelector<HTMLElement>('[data-app-shell-main-content-layout]')!
      const frame = anchor.firstElementChild as HTMLElement
      const resizer = document.getElementById('native-resizer')!
      const originalFrameInert = frame.inert
      const originalResizerInert = resizer.inert
      const rect = (left: number, top: number, width: number, height: number) =>
        ({ left, top, right: left + width, bottom: top + height, width, height }) as DOMRect
      for (const element of [header, headerStart, headerEnd, nativeTitle, nativeBack, nativeForward]) {
        element.getClientRects = () => ({ length: 1 }) as DOMRectList
      }
      header.getBoundingClientRect = () => rect(0, 0, 1056, 44)
      headerStart.getBoundingClientRect = () => rect(0, 0, 52, 44)
      headerEnd.getBoundingClientRect = () => rect(1052, 44, 0, 46)
      nativeTitle.getBoundingClientRect = () => rect(52, 44, 1000, 46)
      nativeBack.getBoundingClientRect = () => rect(88, 8, 28, 28)
      nativeForward.getBoundingClientRect = () => rect(122, 8, 28, 28)
      const nativeGetComputedStyle = dom.window.getComputedStyle.bind(dom.window)
      const regions = new Map<Element, string>([
        [header, 'drag'],
        [nativeTitle, layout === 'custom-titlebar' ? 'no-drag' : 'none'],
        [nativeBack, 'no-drag'],
        [nativeForward, 'no-drag'],
      ])
      Object.defineProperty(dom.window, 'getComputedStyle', {
        value: (element: Element) => {
          const style = nativeGetComputedStyle(element)
          Object.defineProperty(style, 'webkitAppRegion', { value: regions.get(element) ?? '' })
          return style
        },
      })
      Object.defineProperty(document, 'elementFromPoint', { value: () => document.body })
      const nativeGetClientRects = dom.window.HTMLElement.prototype.getClientRects
      const nativeGetBoundingClientRect = dom.window.HTMLElement.prototype.getBoundingClientRect
      dom.window.HTMLElement.prototype.getClientRects = function() {
        return this.hasAttribute('data-cordisx-manager-titlebar-seat')
          ? ({ length: 1 } as DOMRectList)
          : nativeGetClientRects.call(this)
      }
      dom.window.HTMLElement.prototype.getBoundingClientRect = function() {
        return this.hasAttribute('data-cordisx-manager-titlebar-seat')
          ? rect(166, 0, 854, 44)
          : nativeGetBoundingClientRect.call(this)
      }
      for (
        const element of document.querySelectorAll(
          'nav,aside,button,[data-app-shell-main-content-layout],[data-app-shell-thread-edge-divider]',
        )
      ) {
        element.getClientRects = () => ({ length: 1 }) as DOMRectList
      }
      rail.getBoundingClientRect = () => rect(0, 44, 52, 800)
      aside.getBoundingClientRect = () => rect(0, 44, 52, 800)
      anchor.getBoundingClientRect = () => rect(52, 44, 1000, 800)
      frame.getBoundingClientRect = () => rect(52, 44, 1000, 800)
      const model = {
        snapshot,
        subscribe: () => () => {},
        setPluginBlocked: async () => {},
        setPermissionPolicy: async () => {},
      } as unknown as ManagerModel
      const nativeRouteHistory = createNativeRouteSource(rail)
      let dispose: (() => void) | undefined
      try {
        await act(async () => {
          dispose = installReactCordisXManager(document, model, { nativeRouteHistory })
        })
        const trigger = document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!
        await act(async () => trigger.click())
        expect(document.querySelector('[data-cordisx-manager-modal="true"]')).not.toBeNull()
        expect(document.querySelector('[data-cordisx-manager-pane]')).toBeNull()
        expect(document.querySelector('[data-cordisx-manager-sidebar-resizer]')).toBeNull()
        expect(frame.inert).toBe(originalFrameInert)
        expect(frame.getAttribute('aria-hidden')).toBeNull()
        expect(resizer.inert).toBe(originalResizerInert)
        await act(async () => trigger.click())
        expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()
        expect(frame.inert).toBe(originalFrameInert)
        expect(anchor.querySelector('[data-cordisx-manager-sidebar-root]')).toBeNull()
      } finally {
        await act(async () => dispose?.())
        dom.window.close()
      }
    },
  )

  it('keeps a verified Settings titlebar when Host resize moves main but native header start stays fixed', async () => {
    const dom = new JSDOM(
      `<!doctype html><body>
      <aside data-app-shell-left-panel-appearance="default">
        <nav data-app-navigation-rail="true" aria-label="应用导航"><div>
          <div><button data-sidebar-destination="builtin:home" aria-current="page" data-selected="">Home</button></div>
          <div><button data-sidebar-destination="builtin:automations">Automations</button></div>
        </div></nav>
        <nav aria-label="设置"><div>Native Settings</div></nav>
        <div id="native-resizer"><div role="separator" aria-orientation="vertical"></div></div>
      </aside>
      <header data-app-shell-titlebar="true" data-app-shell-application-menu-bar="false"
        data-app-shell-header-layout="full-bleed" style="position:fixed;pointer-events:none">
        <div data-app-shell-header-slot="start" data-app-shell-header-obstacle="true"></div>
        <div data-app-shell-main-titlebar="true" data-testid="app-shell-header-context-menu-surface"
          style="pointer-events:none">Native Settings title</div>
        <div style="pointer-events:none"><button id="native-back" style="pointer-events:auto">Back</button>
          <button id="native-forward" style="pointer-events:auto">Forward</button></div>
        <div data-app-shell-header-slot="end" data-app-shell-header-obstacle="true"></div>
        <div></div>
      </header>
      <div data-app-shell-main-content-layout="full-bleed"><div data-app-shell-thread-edge-divider="false">
        <div data-app-shell-main-content-top-fade="true"></div>
        <div data-app-shell-focus-area="main">Native content</div>
      </div></div>
    </body>`,
      { url: 'app://-/index.html' },
    )
    const document = dom.window.document
    const aside = document.querySelector<HTMLElement>('aside')!
    const rail = document.querySelector<HTMLElement>('nav[data-app-navigation-rail]')!
    bindNativeRailSelection(rail)
    const navigation = document.querySelector<HTMLElement>('nav[aria-label="设置"]')!
    const nativeResizer = document.getElementById('native-resizer')!
    const main = document.querySelector<HTMLElement>('[data-app-shell-main-content-layout]')!
    const frame = main.firstElementChild as HTMLElement
    const header = document.querySelector<HTMLElement>('header')!
    const start = document.querySelector<HTMLElement>('[data-app-shell-header-slot="start"]')!
    const nativeTitle = document.querySelector<HTMLElement>('[data-app-shell-main-titlebar]')!
    const end = document.querySelector<HTMLElement>('[data-app-shell-header-slot="end"]')!
    const back = document.getElementById('native-back')!
    const forward = document.getElementById('native-forward')!
    const rect = (left: number, top: number, width: number, height: number): DOMRect =>
      ({ left, top, right: left + width, bottom: top + height, width, height }) as DOMRect
    const navWidth = () => Number.parseFloat(navigation.style.width) || 238
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', {
      value: () => ({ length: 1 }) as DOMRectList,
    })
    rail.getBoundingClientRect = () => rect(0, 44, 52, 937)
    navigation.getBoundingClientRect = () => rect(52, 44, navWidth(), 937)
    aside.getBoundingClientRect = () => rect(0, 44, 52 + navWidth(), 937)
    nativeResizer.getBoundingClientRect = () => rect(44 + navWidth(), 44, 16, 937)
    main.getBoundingClientRect = () => rect(52 + navWidth() + 0.5, 44, 1715 - 52 - navWidth() - 0.5, 937)
    frame.getBoundingClientRect = main.getBoundingClientRect
    header.getBoundingClientRect = () => rect(0, 0, 1719, 44)
    start.getBoundingClientRect = () => rect(0, 0, 290, 44)
    nativeTitle.getBoundingClientRect = () => rect(290, 44, 1425, 46)
    end.getBoundingClientRect = () => rect(1715, 44, 0, 46)
    back.getBoundingClientRect = () => rect(88, 8, 28, 28)
    forward.getBoundingClientRect = () => rect(122, 8, 28, 28)
    const nativeGetComputedStyle = dom.window.getComputedStyle.bind(dom.window)
    const regions = new Map<Element, string>([
      [header, 'drag'],
      [nativeTitle, 'none'],
      [back, 'no-drag'],
      [forward, 'no-drag'],
    ])
    Object.defineProperty(dom.window, 'getComputedStyle', {
      value: (element: Element) => {
        const style = nativeGetComputedStyle(element)
        Object.defineProperty(style, 'webkitAppRegion', { value: regions.get(element) ?? '' })
        return style
      },
    })
    Object.defineProperty(document, 'elementFromPoint', { value: () => document.body })
    const nativeGetBoundingClientRect = dom.window.HTMLElement.prototype.getBoundingClientRect
    dom.window.HTMLElement.prototype.getBoundingClientRect = function() {
      if (this.hasAttribute('data-cordisx-manager-titlebar-seat')) {
        return rect(Number.parseFloat(this.style.left) || 0, 0, Number.parseFloat(this.style.width) || 0, 44)
      }
      if (this.hasAttribute('data-cordisx-manager-sidebar-resizer')) {
        return rect(52 + navWidth() - 5, 44, 10, 937)
      }
      return nativeGetBoundingClientRect.call(this)
    }
    Object.assign(globalThis, {
      window: dom.window,
      document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      MutationObserver: dom.window.MutationObserver,
      getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
      IS_REACT_ACT_ENVIRONMENT: true,
      requestAnimationFrame: (callback: FrameRequestCallback) => dom.window.setTimeout(() => callback(0), 0),
      cancelAnimationFrame: (handle: number) => dom.window.clearTimeout(handle),
    })
    Object.defineProperty(dom.window.Node.prototype, 'attachEvent', { value: () => {} })
    Object.defineProperty(dom.window.Node.prototype, 'detachEvent', { value: () => {} })
    const model = {
      snapshot,
      subscribe: () => () => {},
      setPluginBlocked: async () => {},
      setPermissionPolicy: async () => {},
    } as unknown as ManagerModel
    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installReactCordisXManager(document, model)
      })
      await act(async () => document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!.click())
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).not.toBeNull()
      expect(document.querySelector('[data-cordisx-manager-pane]')).toBeNull()
      expect(document.querySelector('[data-cordisx-manager-sidebar-resizer]')).toBeNull()
      expect(document.querySelector('[data-cordisx-manager-titlebar-seat]')).toBeNull()
      expect(navWidth()).toBe(238)
      expect(main.getBoundingClientRect().left).toBe(290.5)
      await act(async () => document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!.click())
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()
    } finally {
      await act(async () => dispose?.())
      dom.window.close()
    }
  })

  it.each(['team', 'shop'])(
    'opens exact detail and returns to declared parent %s rather than seeded root history',
    async parentId => {
      const dom = new JSDOM(
        '<!doctype html><html><head></head><body><button id="native-trigger">CordisX</button></body></html>',
        { url: 'app://-/index.html' },
      )
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        HTMLElement: dom.window.HTMLElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
        MutationObserver: dom.window.MutationObserver,
        IS_REACT_ACT_ENVIRONMENT: true,
      })
      const controller = new HostManagerNavigationController()
      const closeManagerContent = vi.fn(async () => {})
      const presentation = (reference: { readonly id: string }): ManagerContentPresentation =>
        reference.id === 'team'
          ? { title: 'Team Architecture', description: 'Entities', tabs: [] }
          : {
            title: 'Lead',
            description: 'Lead detail',
            parent: { id: parentId === reference.id ? 'team' : parentId },
            tabs: [],
          }
      const model = {
        snapshot,
        subscribe: () => () => {},
        managerContentPresentation: (_id: string, reference: { readonly id: string }) => presentation(reference),
        mountManagerContent: async (
          _id: string,
          reference: { readonly id: string },
          container: HTMLElement,
        ): Promise<ManagedManagerPageMount> => {
          const body = container.ownerDocument.createElement('div')
          body.dataset.managerRoute = reference.id
          container.append(body)
          const abort = new AbortController()
          return {
            owner: 'chatroom',
            contributionId: 'chatroom:team',
            routeId: `chatroom:${reference.id}`,
            pageId: `chatroom:${reference.id}`,
            signal: abort.signal,
            abort: () => abort.abort(),
            dispose: async () => body.remove(),
          }
        },
        closeManagerContent,
        setPluginBlocked: async () => {},
        setPermissionPolicy: async () => {},
      } as unknown as ManagerModel
      let dispose: (() => void) | undefined
      try {
        await act(async () => {
          dispose = installReactCordisXManager(dom.window.document, model, {
            triggerTarget: () => dom.window.document.getElementById('native-trigger') ?? undefined,
            navigationController: controller,
            legacyModal: true,
          })
          await Promise.resolve()
        })
        await act(async () => {
          controller.openManagerContent({
            contributionId: 'chatroom:team',
            root: { id: 'team' },
            target: { id: 'team' },
          })
          await Promise.resolve()
        })
        expect(dom.window.document.querySelector('[data-settings-navigation-item="chatroom:team"] img')).not.toBeNull()
        expect(dom.window.document.querySelector('.cxr-header-seat [data-brand-icon-kind="raster-image"] img'))
          .not.toBeNull()
        await act(async () => {
          controller.openManagerContent({
            contributionId: 'chatroom:team',
            root: { id: 'team' },
            target: { id: 'entity-overview', params: { entityId: 'lead' } },
          })
          await Promise.resolve()
        })
        expect(dom.window.document.querySelectorAll('[data-cordisx-manager-modal="true"]')).toHaveLength(1)
        expect(dom.window.document.querySelector('[data-manager-route="entity-overview"]')).not.toBeNull()

        const restoreDetail = controller.captureReturn()
        expect(restoreDetail).toBeTypeOf('function')

        await act(async () => {
          dom.window.document.querySelector<HTMLButtonElement>('.cxr-header [aria-label="Back"]')!.click()
          await Promise.resolve()
        })
        expect(dom.window.document.querySelector(`[data-manager-route="${parentId}"]`)).not.toBeNull()

        await act(async () => {
          restoreDetail?.()
          await Promise.resolve()
        })
        expect(dom.window.document.querySelector('[data-manager-route="entity-overview"]')).not.toBeNull()
        await act(async () => {
          controller.openRoute({ kind: 'plugin', pluginId: 'gateway', page: 'config' })
          await Promise.resolve()
        })
        expect(dom.window.document.querySelector('[data-plugin-config-form="gateway"]')).not.toBeNull()
        await act(async () =>
          dom.window.document.querySelector<HTMLButtonElement>('.cxr-header [aria-label="Close CordisX Manager"]')!
            .click()
        )
        expect(dom.window.document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()
        expect(closeManagerContent).toHaveBeenCalled()
        // Opening a Session from a plugin page must not resurrect this hidden Manager on Back.
        expect(controller.captureReturn()).toBeUndefined()
      } finally {
        await act(async () => dispose?.())
        dom.window.close()
      }
    },
  )
})
