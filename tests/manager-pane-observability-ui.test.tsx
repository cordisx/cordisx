import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PANE_OBSERVABILITY_CONFIG } from '../packages/cli/src/config/layered-config-pane-observability.js'
import { evaluateEffectivePermissions } from '../packages/cli/src/rbac-policy.js'
import { resetPaneObservabilityClientCache } from '../packages/cli/src/renderer/manager/model/pane-observability-client.js'

function installDom(url: string) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url })
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'Element',
    'Node',
    'Event',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'fetch',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const pendingRafs = new Set<ReturnType<typeof setTimeout>>()
  const raf = (cb: FrameRequestCallback) => {
    const id = dom.window.setTimeout(() => {
      pendingRafs.delete(id)
      cb(Date.now())
    }, 0)
    pendingRafs.add(id)
    return id
  }
  const caf = (id: number) => {
    pendingRafs.delete(id as unknown as ReturnType<typeof setTimeout>)
    dom.window.clearTimeout(id)
  }

  return {
    dom,
    apply(fetchImpl: typeof fetch) {
      Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        HTMLElement: dom.window.HTMLElement,
        HTMLInputElement: dom.window.HTMLInputElement,
        HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
        Event: dom.window.Event,
        MutationObserver: dom.window.MutationObserver,
        getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
        requestAnimationFrame: raf,
        cancelAnimationFrame: caf,
        fetch: fetchImpl,
        IS_REACT_ACT_ENVIRONMENT: true,
      })
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userAgent: dom.window.navigator.userAgent },
      })
      Object.defineProperty(dom.window, 'fetch', {
        configurable: true,
        value: fetchImpl,
      })
    },
    restore() {
      for (const id of pendingRafs) dom.window.clearTimeout(id)
      pendingRafs.clear()
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
        else Object.defineProperty(globalThis, key, descriptor)
      }
      dom.window.close()
    },
  }
}

function makeConfigResponse(overrides: {
  readonly canManagePlatform?: boolean
  readonly recordingEnabled?: boolean
  readonly lockedKeys?: readonly string[]
} = {}) {
  const recordingEnabled = overrides.recordingEnabled ?? false
  const lockedKeys = overrides.lockedKeys ?? []
  const locked: Record<string, boolean> = {}
  for (const k of lockedKeys) locked[k] = true
  return {
    namespace: 'host.pane-observability',
    canManagePlatform: overrides.canManagePlatform ?? true,
    config: {
      ...DEFAULT_PANE_OBSERVABILITY_CONFIG,
      recording: { ...DEFAULT_PANE_OBSERVABILITY_CONFIG.recording, enabled: recordingEnabled },
    },
    resolvedStorage: {
      baseDir: '/tmp/cordisx/pane-artifacts',
      logsDir: '/tmp/cordisx/pane-artifacts/logs',
      recordingsDir: '/tmp/cordisx/pane-artifacts/recordings',
    },
    storageStats: {
      baseDir: '/tmp/cordisx/pane-artifacts',
      logsDir: '/tmp/cordisx/pane-artifacts/logs',
      recordingsDir: '/tmp/cordisx/pane-artifacts/recordings',
      logFileCount: 2,
      logBytes: 4096,
      recordingCount: 1,
      recordingBytes: 65536,
      totalBytes: 69632,
    },
    layers: {
      default: DEFAULT_PANE_OBSERVABILITY_CONFIG,
      platform: {},
      team: {},
      user: {},
    },
    provenance: {},
    locked,
    lockedKeys,
  }
}

describe('PaneObservabilityPage & Settings Navigation UI', () => {
  beforeEach(() => {
    resetPaneObservabilityClientCache()
  })

  it('renders 100% via SchemaForm + admin LayeredScopeSwitch, zero <h3>, zero manual refresh, and auto-saves', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/pane-observability')
    const puts: Record<string, unknown>[] = []
    let currentResponse = makeConfigResponse({ canManagePlatform: true, recordingEnabled: false })

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/pane-observability/config') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        puts.push(body)
        if (body.scope === 'platform' && Array.isArray(body.lockedKeys)) {
          currentResponse = makeConfigResponse({
            canManagePlatform: true,
            recordingEnabled: currentResponse.config.recording.enabled,
            lockedKeys: body.lockedKeys as string[],
          })
        } else if (body.values && typeof body.values === 'object') {
          const vals = body.values as Record<string, unknown>
          if (typeof vals['recording.enabled'] === 'boolean') {
            currentResponse = makeConfigResponse({
              canManagePlatform: true,
              recordingEnabled: vals['recording.enabled'],
            })
          }
        }
        return new Response(JSON.stringify(currentResponse), { status: 200 })
      }
      if (url.includes('/api/pane-observability/config')) {
        return new Response(JSON.stringify(currentResponse), { status: 200 })
      }
      if (url.includes('/api/pane-observability/events')) {
        return new Response(
          JSON.stringify({
            events: [
              {
                id: 'pae_1',
                ts: '2026-12-16T05:30:00.000Z',
                paneId: 'browser-1',
                paneType: 'browser-cdp',
                action: 'navigate',
                summary: 'Navigated to https://example.com',
              },
            ],
            total: 1,
          }),
          { status: 200 },
        )
      }
      if (url.includes('/api/pane-observability/recordings')) {
        return new Response(
          JSON.stringify({
            recordings: [
              {
                id: 'rec_20261216_abc12345',
                paneId: 'browser-1',
                paneType: 'browser-cdp',
                status: 'stopped',
                mode: 'manual',
                fps: 2,
                quality: 'medium',
                maxSegmentMinutes: 15,
                startedAt: '2026-12-16T05:20:00.000Z',
                frameCount: 12,
                totalBytes: 65536,
                format: 'frames',
                framesDir: '/tmp/cordisx/pane-artifacts/recordings/rec_20261216_abc12345/frames',
              },
            ],
          }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })

    env.apply(fetchMock as unknown as typeof fetch)
    const { createRoot } = await import('react-dom/client')
    const { PaneObservabilityPage } = await import(
      '../packages/cli/src/renderer/manager/pages/PaneObservabilityPage.js'
    )
    const rootEl = env.dom.window.document.getElementById('root')!
    const root = createRoot(rootEl)
    try {
      await act(async () => {
        root.render(<PaneObservabilityPage locale="zh-CN" />)
      })
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 20))
      })

      // Zero redundant single-form <h3> elements!
      expect(rootEl.querySelectorAll('h3').length).toBe(0)
      // Unified 1000px form column
      expect(rootEl.querySelector('[data-pane-observability-page="true"]')?.getAttribute('data-settings-layout')).toBe(
        'form',
      )
      // Rendered via SchemaForm
      expect(rootEl.querySelector('.cxf-form-grid')).not.toBeNull()
      // Admin sees LayeredScopeSwitch
      const platformTab = rootEl.querySelector<HTMLElement>('[data-pane-observability-scope="platform"]')
      expect(platformTab).not.toBeNull()
      // Storage summary + recent activity + recent recordings rendered
      expect(rootEl.textContent).toContain('/tmp/cordisx/pane-artifacts/logs')
      expect(rootEl.textContent).toContain('Navigated to https://example.com')
      expect(rootEl.textContent).toContain('browser-cdp / browser-1')
      // Zero manual refresh buttons
      const buttonsText = [...rootEl.querySelectorAll('button')].map(b => b.textContent ?? '').join(' ')
      expect(buttonsText).not.toContain('刷新')

      // Switch to platform scope and toggle lock on storage.baseDir
      await act(async () => {
        platformTab!.click()
      })
      expect(rootEl.querySelector('[data-pane-observability-page="true"]')?.getAttribute('data-layered-scope')).toBe(
        'platform',
      )
      const lockSwitch = rootEl.querySelector<HTMLElement>('[data-layered-lock-toggle="storage.baseDir"] .t-switch')
      expect(lockSwitch).not.toBeNull()
      await act(async () => {
        lockSwitch!.click()
      })
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(
        puts.some(p =>
          p.scope === 'platform' && Array.isArray(p.lockedKeys) && p.lockedKeys.includes('storage.baseDir')
        ),
      ).toBe(true)
    } finally {
      await act(async () => {
        root.unmount()
      })
      env.restore()
    }
  })

  it('hides LayeredScopeSwitch completely for non-admin users', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/pane-observability')
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/pane-observability/config')) {
        return new Response(JSON.stringify(makeConfigResponse({ canManagePlatform: false })), { status: 200 })
      }
      return new Response(JSON.stringify({ events: [], recordings: [] }), { status: 200 })
    })
    env.apply(fetchMock as unknown as typeof fetch)
    const { createRoot } = await import('react-dom/client')
    const { PaneObservabilityPage } = await import(
      '../packages/cli/src/renderer/manager/pages/PaneObservabilityPage.js'
    )
    const rootEl = env.dom.window.document.getElementById('root')!
    const root = createRoot(rootEl)
    try {
      await act(async () => {
        root.render(<PaneObservabilityPage locale="en-US" />)
      })
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(rootEl.querySelector('[data-pane-observability-scope="platform"]')).toBeNull()
      expect(rootEl.querySelectorAll('h3').length).toBe(0)
    } finally {
      await act(async () => {
        root.unmount()
      })
      env.restore()
    }
  })

  it('exposes 记录与录屏 under 会话 group with bilingual search keywords', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/pane-observability')
    env.apply((async () => new Response('{}', { status: 200 })) as unknown as typeof fetch)
    const { createRoot } = await import('react-dom/client')
    const { StandaloneSettingsNavigation } = await import(
      '../packages/cli/src/renderer/manager/components/StandaloneSettingsNavigation.js'
    )
    const rootEl = env.dom.window.document.getElementById('root')!
    const root = createRoot(rootEl)
    const onSelect = vi.fn()
    try {
      await act(async () => {
        root.render(
          <StandaloneSettingsNavigation
            locale="zh-CN"
            route={{ kind: 'pane-observability' }}
            policy={evaluateEffectivePermissions({ isAdmin: true, roleId: 'admin' })}
            onSelect={onSelect}
          />,
        )
      })
      const sessionsGroup = rootEl.querySelector('[data-settings-group="sessions"]')
      expect(sessionsGroup).not.toBeNull()
      const navItem = sessionsGroup!.querySelector('[data-tab="pane-observability"]')
      expect(navItem).not.toBeNull()
      expect(navItem!.textContent).toContain('记录与录屏')
      expect(navItem!.getAttribute('aria-current')).toBe('page')

      // Bilingual search matches `录屏` and `storage`
      const searchInput = rootEl.querySelector<HTMLInputElement>('.cxr-standalone-settings-search input')!
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLInputElement.prototype, 'value')!.set!
      for (const term of ['录屏', 'storage', '操作记录', 'recording']) {
        await act(async () => {
          setter.call(searchInput, term)
          searchInput.dispatchEvent(new env.dom.window.Event('input', { bubbles: true }))
        })
        expect(rootEl.querySelector('[data-tab="pane-observability"]')).not.toBeNull()
      }
    } finally {
      await act(async () => {
        root.unmount()
      })
      env.restore()
    }
  })
})
