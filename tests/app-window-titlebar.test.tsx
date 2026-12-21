import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AppWindowHostLike,
  AppWindowTitlebar,
  detectAppWindowShellMode,
  useAppWindowShellMode,
} from '../packages/cli/src/renderer/manager/components/AppWindowTitlebar.js'

const previous = {
  window: globalThis.window,
  document: globalThis.document,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => Object.assign(globalThis, previous))

function setup() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:57870/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

function createFakeMediaHost(options: {
  wcoVisible?: boolean
  wcoMedia?: boolean
  standaloneMedia?: boolean
}) {
  const geometryListeners = new Set<() => void>()
  const wco = {
    visible: options.wcoVisible ?? false,
    addEventListener(type: 'geometrychange', listener: () => void) {
      if (type === 'geometrychange') geometryListeners.add(listener)
    },
    removeEventListener(type: 'geometrychange', listener: () => void) {
      if (type === 'geometrychange') geometryListeners.delete(listener)
    },
    emitGeometryChange(nextVisible: boolean) {
      wco.visible = nextVisible
      for (const listener of geometryListeners) listener()
    },
  }
  const host: AppWindowHostLike = {
    navigator: { windowControlsOverlay: wco },
    matchMedia(query: string) {
      const matches = query === '(display-mode: window-controls-overlay)'
        ? options.wcoMedia === true
        : query === '(display-mode: standalone)'
        ? options.standaloneMedia === true
        : false
      return {
        matches,
        addEventListener() {},
        removeEventListener() {},
      }
    },
  }
  return { host, wco }
}

describe('detectAppWindowShellMode', () => {
  it('returns browser when window is absent or no standalone/WCO signal matches', () => {
    expect(detectAppWindowShellMode(undefined)).toBe('browser')
    expect(detectAppWindowShellMode(createFakeMediaHost({}).host)).toBe('browser')
  })

  it('detects pwa-standalone via display-mode media query', () => {
    expect(detectAppWindowShellMode(createFakeMediaHost({ standaloneMedia: true }).host)).toBe('pwa-standalone')
  })

  it('detects pwa-wco via windowControlsOverlay.visible or media query', () => {
    expect(detectAppWindowShellMode(createFakeMediaHost({ wcoVisible: true }).host)).toBe('pwa-wco')
    expect(detectAppWindowShellMode(createFakeMediaHost({ wcoMedia: true }).host)).toBe('pwa-wco')
  })

  it('ignores non-discriminating matchMedia stubs that match every display-mode', () => {
    const blanketMatchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
    expect(detectAppWindowShellMode({ matchMedia: blanketMatchMedia })).toBe('browser')
    expect(detectAppWindowShellMode({
      navigator: { windowControlsOverlay: { visible: true } },
      matchMedia: blanketMatchMedia,
    })).toBe('pwa-wco')
  })
})

describe('useAppWindowShellMode', () => {
  it('updates shell mode when windowControlsOverlay emits geometrychange', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const { host, wco } = createFakeMediaHost({ standaloneMedia: true, wcoVisible: false })

    function Probe() {
      const mode = useAppWindowShellMode(host)
      return <span data-mode={mode}>{mode}</span>
    }

    try {
      await act(async () => root.render(<Probe />))
      expect(dom.window.document.querySelector('[data-mode]')?.textContent).toBe('pwa-standalone')

      await act(async () => {
        wco.emitGeometryChange(true)
      })
      expect(dom.window.document.querySelector('[data-mode]')?.textContent).toBe('pwa-wco')
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })
})

describe('AppWindowTitlebar', () => {
  it('renders WCO mode chrome with localized labels, host:home icon, and Navigation API actions', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const listeners = new Set<() => void>()
    const back = vi.fn()
    const forward = vi.fn()
    const onNavigateHome = vi.fn()
    const navApi = {
      canGoBack: true,
      canGoForward: false,
      back,
      forward,
      addEventListener(type: 'currententrychange', listener: () => void) {
        if (type === 'currententrychange') listeners.add(listener)
      },
      removeEventListener(type: 'currententrychange', listener: () => void) {
        if (type === 'currententrychange') listeners.delete(listener)
      },
    }
    const windowTarget: AppWindowHostLike = { navigation: navApi }

    try {
      await act(async () =>
        root.render(
          <AppWindowTitlebar
            shellMode="pwa-wco"
            locale="zh-CN"
            routeKey="plugins"
            onNavigateHome={onNavigateHome}
            windowTarget={windowTarget}
          />,
        )
      )

      const header = dom.window.document.querySelector('.cxr-app-window-titlebar')
      expect(header?.getAttribute('data-shell-mode')).toBe('pwa-wco')
      expect(header?.getAttribute('aria-label')).toBe('应用窗口导航')

      const backBtn = dom.window.document.querySelector('button[aria-label="后退"]') as HTMLButtonElement
      const fwdBtn = dom.window.document.querySelector('button[aria-label="前进"]') as HTMLButtonElement
      const homeBtn = dom.window.document.querySelector('button[aria-label="主页"]') as HTMLButtonElement

      expect(backBtn.disabled).toBe(false)
      expect(fwdBtn.disabled).toBe(true)
      expect(homeBtn.querySelector('[data-host-icon-key="host:home"]')).not.toBeNull()

      await act(async () => {
        backBtn.click()
        fwdBtn.click()
        homeBtn.click()
      })

      expect(back).toHaveBeenCalledTimes(1)
      expect(forward).toHaveBeenCalledTimes(0)
      expect(onNavigateHome).toHaveBeenCalledTimes(1)

      await act(async () => {
        navApi.canGoForward = true
        for (const listener of listeners) listener()
      })
      expect(fwdBtn.disabled).toBe(false)

      await act(async () => {
        fwdBtn.click()
      })
      expect(forward).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('falls back to cordisxManager history depth and popstate when Navigation API is absent', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const popListeners = new Set<() => void>()
    const back = vi.fn()
    const forward = vi.fn()
    const historyState = {
      length: 3,
      state: { cordisxManager: { depth: 2 } },
      back,
      forward,
    }
    const windowTarget: AppWindowHostLike = {
      history: historyState,
      addEventListener(type: 'popstate', listener: () => void) {
        if (type === 'popstate') popListeners.add(listener)
      },
      removeEventListener(type: 'popstate', listener: () => void) {
        if (type === 'popstate') popListeners.delete(listener)
      },
    }

    try {
      await act(async () =>
        root.render(
          <AppWindowTitlebar
            shellMode="pwa-standalone"
            locale="en"
            routeKey="depth-2"
            onNavigateHome={() => {}}
            windowTarget={windowTarget}
          />,
        )
      )

      const backBtn = dom.window.document.querySelector('button[aria-label="Back"]') as HTMLButtonElement
      const fwdBtn = dom.window.document.querySelector('button[aria-label="Forward"]') as HTMLButtonElement
      expect(backBtn.disabled).toBe(false)
      expect(fwdBtn.disabled).toBe(true)

      await act(async () => {
        historyState.state = { cordisxManager: { depth: 1 } }
        for (const listener of popListeners) listener()
      })

      expect(backBtn.disabled).toBe(false)
      expect(fwdBtn.disabled).toBe(false)

      await act(async () => {
        backBtn.click()
        fwdBtn.click()
      })
      expect(back).toHaveBeenCalledTimes(1)
      expect(forward).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })
})
