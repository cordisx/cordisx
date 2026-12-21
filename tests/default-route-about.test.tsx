import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useManagerRouter } from '../packages/cli/src/renderer/manager/hooks/useManagerRouter.js'
import { installStandaloneManager } from '../packages/cli/src/renderer/manager/install-standalone.js'
import { normalizeManagerHistory } from '../packages/cli/src/renderer/manager/model/routes.js'
import { HostManagerNavigationController } from '../packages/cli/src/renderer/manager/navigation-controller.js'
import { managerModel, managerSnapshot } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  AnimatedBrandMark: () => <span />,
  BrandMark: () => <span />,
  createBrandMarkElement: (document: Document) => document.createElement('span'),
}))

const previousGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  MessageEvent: globalThis.MessageEvent,
  PopStateEvent: globalThis.PopStateEvent,
  getComputedStyle: globalThis.getComputedStyle,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => {
  Object.assign(globalThis, previousGlobals)
})

function installDom(url: string) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url,
    pretendToBeVisual: true,
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: query === '(display-mode: window-controls-overlay)',
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  })
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    attachEvent: { configurable: true, value() {} },
    detachEvent: { configurable: true, value() {} },
    scrollIntoView: { configurable: true, value() {} },
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    MessageEvent: dom.window.MessageEvent,
    PopStateEvent: dom.window.PopStateEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

describe('default Manager landing route and Home navigation', () => {
  it('defaults empty router history and root / browser path (including popstate) to about (/manager/about)', async () => {
    expect(normalizeManagerHistory([])).toEqual([{ kind: 'primary', page: 'about' }])

    const dom = installDom('http://127.0.0.1:43123/')
    const snapshot = managerSnapshot()
    let router: ReturnType<typeof useManagerRouter> | undefined
    function Harness() {
      router = useManagerRouter(undefined, dom.window.sessionStorage, dom.window, snapshot)
      return null
    }
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => root.render(<Harness />))
      expect(router?.route).toEqual({ kind: 'primary', page: 'about' })
      expect(dom.window.location.pathname).toBe('/manager/about')

      await act(async () => router?.navigate({ kind: 'primary', page: 'plugins' }))
      expect(router?.route).toEqual({ kind: 'primary', page: 'plugins' })
      expect(dom.window.location.pathname).toBe('/manager/plugins')

      dom.window.history.replaceState(null, '', '/')
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'))
      })
      expect(router?.route).toEqual({ kind: 'primary', page: 'about' })
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('defaults useManagerRouter with no storage or invalid playground storage to about', async () => {
    const dom = installDom('http://127.0.0.1:43123/')
    dom.window.sessionStorage.setItem('cordisx.playground.manager.history.v1', '{invalid-json')
    let noStorageRoute: ReturnType<typeof useManagerRouter>['route'] | undefined
    let invalidStorageRoute: ReturnType<typeof useManagerRouter>['route'] | undefined
    function Harness() {
      noStorageRoute = useManagerRouter().route
      invalidStorageRoute = useManagerRouter(dom.window.sessionStorage).route
      return null
    }
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => root.render(<Harness />))
      expect(noStorageRoute).toEqual({ kind: 'primary', page: 'about' })
      expect(invalidStorageRoute).toEqual({ kind: 'primary', page: 'about' })
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('navigates Home button in standalone app window titlebar to about (/manager/about)', async () => {
    const dom = installDom('http://127.0.0.1:43123/manager/plugins')
    const controller = new HostManagerNavigationController()
    const model = managerModel(managerSnapshot({ localization: { locale: 'en', direction: 'ltr', version: 1 } }))
    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installStandaloneManager(dom.window.document, model, {
          navigationController: controller,
        })
      })
      expect(dom.window.location.pathname).toBe('/manager/plugins')
      const homeBtn = dom.window.document.querySelector<HTMLButtonElement>(
        '.cxr-app-window-titlebar button[aria-label="Home"]',
      )
      expect(homeBtn).not.toBeNull()
      await act(async () => {
        homeBtn!.click()
      })
      expect(dom.window.location.pathname).toBe('/manager/about')
    } finally {
      await act(async () => dispose?.())
      dom.window.close()
    }
  })

  it('routes embedded cordisx:manager-navigate root / fallback to about', async () => {
    const dom = installDom('http://127.0.0.1:43123/manager/plugins')
    const fakeParent = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(dom.window, 'parent', {
      configurable: true,
      value: fakeParent,
    })
    const controller = new HostManagerNavigationController()
    const openRouteSpy = vi.spyOn(controller, 'openRoute')
    const model = managerModel()
    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installStandaloneManager(dom.window.document, model, {
          navigationController: controller,
        })
      })
      await act(async () => {
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', {
            data: { type: 'cordisx:manager-navigate', address: '/' },
            source: fakeParent,
          }),
        )
      })
      expect(openRouteSpy).toHaveBeenCalledWith({ kind: 'primary', page: 'about' })
    } finally {
      await act(async () => dispose?.())
      dom.window.close()
    }
  })
})
