import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PwaUpdateAction,
  type PwaUpdateHostLike,
} from '../packages/cli/src/renderer/manager/components/PwaUpdateAction.js'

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

function createFakePwaHost(options?: {
  mode?: 'browser' | 'pwa-standalone' | 'pwa-wco'
  manifestEtag?: string
  shellEtag?: string
  waitingWorker?: boolean
}) {
  const mode = options?.mode ?? 'pwa-wco'
  let manifestEtag = options?.manifestEtag ?? '"m1"'
  let shellEtag = options?.shellEtag ?? '"s1"'
  const updateFn = vi.fn(async () => {})
  const reloadFn = vi.fn()
  const reg: {
    waiting: object | null
    installing: object | null
    update: typeof updateFn
    addEventListener: ReturnType<typeof vi.fn>
    removeEventListener: ReturnType<typeof vi.fn>
  } = {
    waiting: options?.waitingWorker ? {} : null,
    installing: null,
    update: updateFn,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }
  const host: PwaUpdateHostLike = {
    navigator: {
      windowControlsOverlay: {
        visible: mode === 'pwa-wco',
        addEventListener() {},
        removeEventListener() {},
      },
      serviceWorker: {
        getRegistrations: async () => [reg],
      },
    },
    location: { reload: reloadFn },
    matchMedia(query: string) {
      const matches = (mode === 'pwa-wco' && query === '(display-mode: window-controls-overlay)')
        || (mode === 'pwa-standalone' && query === '(display-mode: standalone)')
      return { matches, addEventListener() {}, removeEventListener() {} }
    },
    fetch: async (input: string) => {
      if (input === '/manifest.webmanifest') {
        return {
          ok: true,
          headers: { get: (name: string) => name.toLowerCase() === 'etag' ? manifestEtag : null },
          text: async () => '{"name":"CordisX"}',
        }
      }
      return {
        ok: true,
        headers: { get: (name: string) => name.toLowerCase() === 'etag' ? shellEtag : null },
      }
    },
  }
  return {
    host,
    reg,
    updateFn,
    reloadFn,
    setManifestEtag(next: string) {
      manifestEtag = next
    },
    setShellEtag(next: string) {
      shellEtag = next
    },
  }
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

describe('PwaUpdateAction', () => {
  it('renders nothing in browser mode and non-standalone surfaces', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const browserHost = createFakePwaHost({ mode: 'browser' }).host
    const wcoHost = createFakePwaHost({ mode: 'pwa-wco' }).host
    try {
      await act(async () =>
        root.render(
          <PwaUpdateAction
            surface="standalone"
            compact={false}
            zh={true}
            railExpanded={false}
            currentVersion="1.3.3"
            windowTarget={browserHost}
          />,
        )
      )
      expect(dom.window.document.querySelector('[data-standalone-pwa-update-trigger]')).toBeNull()

      await act(async () =>
        root.render(
          <PwaUpdateAction
            surface="modal"
            compact={false}
            zh={true}
            railExpanded={false}
            currentVersion="1.3.3"
            windowTarget={wcoHost}
          />,
        )
      )
      expect(dom.window.document.querySelector('[data-standalone-pwa-update-trigger]')).toBeNull()

      await act(async () =>
        root.render(
          <PwaUpdateAction
            surface="pane"
            compact={false}
            zh={true}
            railExpanded={false}
            currentVersion="1.3.3"
            windowTarget={wcoHost}
          />,
        )
      )
      expect(dom.window.document.querySelector('[data-standalone-pwa-update-trigger]')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('renders in pwa-standalone and pwa-wco modes and reports up-to-date after checking', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const fake = createFakePwaHost({ mode: 'pwa-standalone' })
    try {
      await act(async () =>
        root.render(
          <div className="cxr-application-utilities">
            <PwaUpdateAction
              surface="standalone"
              compact={false}
              zh={true}
              railExpanded={false}
              currentVersion="1.3.3"
              windowTarget={fake.host}
            />
            <button type="button" data-standalone-settings-trigger="true">Settings</button>
          </div>,
        )
      )
      await flush()

      const utilities = dom.window.document.querySelector('.cxr-application-utilities')!
      expect(utilities.children[0]?.getAttribute('data-standalone-pwa-update-trigger')).toBe('true')

      const trigger = dom.window.document.querySelector('[data-standalone-pwa-update-trigger]') as HTMLButtonElement
      expect(trigger.getAttribute('aria-label')).toBe('检查更新')

      await act(async () => trigger.click())
      await flush()

      expect(fake.updateFn).toHaveBeenCalledTimes(1)
      const popover = dom.window.document.querySelector('[data-pwa-update-popover]')!
      expect(popover.textContent).toContain('当前 PWA 已是最新（v1.3.3）')
      expect(trigger.querySelector('.cxr-application-review')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('detects waiting service worker update, shows badge, and reloads on confirmation', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const fake = createFakePwaHost({ mode: 'pwa-wco', waitingWorker: true })
    try {
      await act(async () =>
        root.render(
          <PwaUpdateAction
            surface="standalone"
            compact={false}
            zh={true}
            railExpanded={false}
            currentVersion="1.3.3"
            windowTarget={fake.host}
          />,
        )
      )
      await flush()

      const trigger = dom.window.document.querySelector('[data-standalone-pwa-update-trigger]') as HTMLButtonElement
      expect(trigger.getAttribute('data-pwa-update-status')).toBe('update-available')
      expect(trigger.querySelector('.cxr-application-review')).not.toBeNull()

      await act(async () => trigger.click())
      await flush()

      const reloadBtn = dom.window.document.querySelector('[data-pwa-update-reload]') as HTMLButtonElement
      expect(reloadBtn.textContent).toBe('立即刷新更新')

      await act(async () => reloadBtn.click())
      await flush()
      expect(fake.reloadFn).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('detects manifest fingerprint drift and closes popover on Escape restoring focus', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const fake = createFakePwaHost({ mode: 'pwa-wco', manifestEtag: '"m1"' })
    try {
      await act(async () =>
        root.render(
          <PwaUpdateAction
            surface="standalone"
            compact={false}
            zh={false}
            railExpanded={false}
            currentVersion="1.3.3"
            windowTarget={fake.host}
          />,
        )
      )
      await flush()

      fake.setManifestEtag('"m2"')
      const trigger = dom.window.document.querySelector('[data-standalone-pwa-update-trigger]') as HTMLButtonElement
      await act(async () => trigger.click())
      await flush()

      expect(trigger.getAttribute('data-pwa-update-status')).toBe('update-available')
      expect(dom.window.document.querySelector('[data-pwa-update-popover]')?.textContent).toContain(
        'App manifest changed',
      )

      await act(async () => {
        dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }))
      })
      expect(dom.window.document.querySelector('[data-pwa-update-popover]')).toBeNull()
      expect(dom.window.document.activeElement).toBe(trigger)
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('detects runtime currentVersion prop changes automatically', async () => {
    const dom = setup()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const fake = createFakePwaHost({ mode: 'pwa-wco' })
    try {
      await act(async () =>
        root.render(
          <PwaUpdateAction
            surface="standalone"
            compact={false}
            zh={true}
            railExpanded={false}
            currentVersion="1.3.3"
            windowTarget={fake.host}
          />,
        )
      )
      await flush()

      const trigger = dom.window.document.querySelector('[data-standalone-pwa-update-trigger]') as HTMLButtonElement
      expect(trigger.getAttribute('data-pwa-update-status')).toBe('idle')

      await act(async () =>
        root.render(
          <PwaUpdateAction
            surface="standalone"
            compact={false}
            zh={true}
            railExpanded={false}
            currentVersion="1.3.4"
            windowTarget={fake.host}
          />,
        )
      )
      await flush()

      expect(trigger.getAttribute('data-pwa-update-status')).toBe('update-available')
      await act(async () => trigger.click())
      expect(dom.window.document.querySelector('[data-pwa-update-popover]')?.textContent).toContain(
        'v1.3.3 → v1.3.4',
      )
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })
})
