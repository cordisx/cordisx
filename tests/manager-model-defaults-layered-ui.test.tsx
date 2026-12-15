import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetManagerModelDefaultLayeredSyncCache,
} from '../packages/cli/src/renderer/manager/model/model-default-preferences.js'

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

describe('Layered Default Model Preferences UI', () => {
  beforeEach(() => {
    resetManagerModelDefaultLayeredSyncCache()
  })

  it('keeps ModelServicesPage a pure browse list and renders ModelDefaultsPage 100% via SchemaForm & LayeredScopeSwitch', async () => {
    const env = installDom('http://127.0.0.1:19646/manager/model-services/defaults')
    const deletedKeys: string[] = []
    const platformPuts: unknown[] = []
    let platformLockedKeys = ['defaultEffort']
    let userLayer: Record<string, unknown> = { defaultModel: 'o3', fastMode: true }

    const buildLayeredPayload = () => {
      const platformValues = {
        defaultProvider: 'openai',
        defaultModel: 'gpt-5.4',
        defaultEffort: 'medium',
        fastMode: false,
      }
      const effective: Record<string, unknown> = { ...platformValues }
      const provenance: Record<string, 'default' | 'platform' | 'user'> = {
        defaultProvider: 'platform',
        defaultModel: 'platform',
        defaultEffort: 'platform',
        fastMode: 'platform',
      }
      for (const [key, value] of Object.entries(userLayer)) {
        if (platformLockedKeys.includes(key)) continue
        effective[key] = value
        provenance[key] = 'user'
      }
      return {
        namespace: 'host.model-preferences',
        effective,
        provenance,
        locked: {
          defaultProvider: platformLockedKeys.includes('defaultProvider'),
          defaultModel: platformLockedKeys.includes('defaultModel'),
          defaultEffort: platformLockedKeys.includes('defaultEffort'),
          fastMode: platformLockedKeys.includes('fastMode'),
        },
        lockedKeys: [...platformLockedKeys],
        canManagePlatform: true,
        layers: {
          default: { defaultProvider: '', defaultModel: '', defaultEffort: '', fastMode: false },
          platform: platformValues,
          user: { ...userLayer },
        },
      }
    }

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/config/layers/host.model-preferences') && method === 'GET') {
        return new Response(JSON.stringify(buildLayeredPayload()), { status: 200 })
      }
      if (url.includes('/api/config/user/host.model-preferences/') && method === 'DELETE') {
        const key = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1))
        deletedKeys.push(key)
        delete userLayer[key]
        return new Response(JSON.stringify(buildLayeredPayload()), { status: 200 })
      }
      if (url.endsWith('/api/config/user/host.model-preferences') && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { values?: Record<string, unknown> }
        userLayer = { ...userLayer, ...(body.values ?? {}) }
        return new Response(JSON.stringify(buildLayeredPayload()), { status: 200 })
      }
      if (url.endsWith('/api/config/platform/host.model-preferences') && method === 'PUT') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { lockedKeys?: string[] }
        platformPuts.push(body)
        if (Array.isArray(body.lockedKeys)) platformLockedKeys = body.lockedKeys
        return new Response(JSON.stringify(buildLayeredPayload()), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })
    env.apply(fetchMock as unknown as typeof fetch)

    try {
      const { createRoot } = await import('react-dom/client')
      const { ModelServicesPage } = await import('../packages/cli/src/renderer/manager/pages/ModelServicesPage.js')
      const { ModelDefaultsPage } = await import('../packages/cli/src/renderer/manager/pages/ModelDefaultsPage.js')
      const registrySnapshot = {
        loading: false,
        entries: [],
        providers: [
          {
            providerId: 'openai',
            title: 'OpenAI',
            icon: 'host:settings',
            models: [
              { id: 'gpt-5.4', label: 'GPT-5.4' },
              { id: 'o3', label: 'o3' },
            ],
          },
        ],
      }
      const registry = {
        snapshot: () => registrySnapshot,
        subscribe: () => () => {},
        refresh: async () => {},
        hasLiveSource: () => true,
      } as unknown as import('../packages/cli/src/renderer/model-providers.js').ModelProviderRegistry

      const container = env.dom.window.document.getElementById('root')!
      const root = createRoot(container)
      const onOpenModelDefaults = vi.fn()

      // 1. ModelServicesPage must stay a 100% pure browse list (no inline layered form) with toolbar button
      await act(async () => {
        root.render(
          <ModelServicesPage registry={registry} locale="zh-CN" onOpenModelDefaults={onOpenModelDefaults} />,
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      })
      expect(container.querySelector('[data-layered-config-panel="host.model-preferences"]')).toBeNull()
      const defaultsBtn = container.querySelector<HTMLButtonElement>('[data-open-model-defaults="true"]')
      expect(defaultsBtn).not.toBeNull()
      await act(async () => {
        defaultsBtn!.click()
      })
      expect(onOpenModelDefaults).toHaveBeenCalledTimes(1)

      // 2. Dedicated ModelDefaultsPage renders 100% through SchemaForm (zero hand-rolled form rows, zero Save footer, zero redundant h3)
      await act(async () => {
        root.render(<ModelDefaultsPage registry={registry} locale="zh-CN" />)
        await new Promise(resolve => setTimeout(resolve, 25))
      })

      const page = container.querySelector('[data-model-defaults-page="true"]')!
      expect(page).not.toBeNull()
      expect(page.querySelector('.cxf-form-actions')).toBeNull()
      const defaultsGroup = page.querySelector('[data-schema-form-group="model-defaults"]')!
      expect(defaultsGroup).not.toBeNull()
      expect(defaultsGroup.querySelector('h3')).toBeNull()
      expect(defaultsGroup.querySelectorAll('.cxf-item')).toHaveLength(4)

      // Every SchemaForm row renders a semantic left-side icon with zero neutral fallback and zero redundant `*`
      for (const key of ['defaultProvider', 'defaultModel', 'defaultEffort', 'fastMode']) {
        const item = defaultsGroup.querySelector(`[data-config-path="${key}"]`)!
        expect(item).not.toBeNull()
        expect(item.querySelector('.cxf-field-icon svg')?.getAttribute('data-host-icon-fallback')).toBe('none')
        expect(item.querySelector('.cxf-required')).toBeNull()
      }

      // Unlocked platform-default field (`defaultProvider`) shows ZERO badge spam
      const providerItem = defaultsGroup.querySelector('[data-config-path="defaultProvider"]')!
      expect(providerItem.querySelector('.cxf-field-badge')).toBeNull()
      expect(providerItem.querySelector('[data-layered-reset-key]')).toBeNull()

      // Locked field (`defaultEffort`) shows SchemaForm warning badge
      const effortItem = defaultsGroup.querySelector('[data-config-path="defaultEffort"]')!
      expect(effortItem.querySelector('.cxf-field-badge[data-tone="warning"]')?.textContent).toContain('平台已锁定')

      // Overridden field (`defaultModel`) shows SchemaForm accent badge + compact `↺` fieldLabelAction reset
      const modelItem = defaultsGroup.querySelector('[data-config-path="defaultModel"]')!
      expect(modelItem.querySelector('.cxf-field-badge[data-tone="accent"]')?.textContent).toContain('个人覆盖')
      const resetBtn = modelItem.querySelector<HTMLButtonElement>('[data-layered-reset-key="defaultModel"]')
      expect(resetBtn).not.toBeNull()

      await act(async () => {
        resetBtn!.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(deletedKeys).toEqual(['defaultModel'])
      expect(modelItem.querySelector('[data-layered-reset-key="defaultModel"]')).toBeNull()

      // Shared LayeredScopeSwitch renders leading icons (host:user & host:globe, zero fallback) and toggles platform lock trailers
      expect(defaultsGroup.querySelector('[data-layered-lock-toggle="defaultEffort"]')).toBeNull()
      const userTab = defaultsGroup.querySelector<HTMLElement>(
        '[data-model-defaults-scope-switch="true"] [data-model-defaults-scope="user"]',
      )
      const platformTab = defaultsGroup.querySelector<HTMLElement>(
        '[data-model-defaults-scope-switch="true"] [data-model-defaults-scope="platform"]',
      )
      expect(userTab?.querySelector('.cxf-segmented-option-label svg')?.getAttribute('data-host-icon-fallback')).toBe(
        'none',
      )
      expect(platformTab?.querySelector('.cxf-segmented-option-label svg')?.getAttribute('data-host-icon-fallback'))
        .toBe('none')
      expect(platformTab).not.toBeNull()

      await act(async () => {
        platformTab!.click()
      })
      expect(page.getAttribute('data-layered-scope')).toBe('platform')
      const lockWrap = defaultsGroup.querySelector<HTMLElement>('[data-layered-lock-toggle="defaultProvider"]')
      expect(lockWrap?.getAttribute('data-locked')).toBe('false')
      const lockSwitch = lockWrap?.querySelector<HTMLElement>('.t-switch')
      expect(lockSwitch).not.toBeNull()
      await act(async () => {
        lockSwitch!.click()
        await new Promise(resolve => setTimeout(resolve, 20))
      })
      expect(platformPuts.length).toBeGreaterThan(0)
      expect(
        defaultsGroup.querySelector('[data-layered-lock-toggle="defaultProvider"]')?.getAttribute('data-locked'),
      ).toBe('true')

      await act(async () => {
        root.unmount()
      })
    } finally {
      env.restore()
    }
  })
})
