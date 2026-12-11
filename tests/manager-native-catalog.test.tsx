import React, { act } from 'react'
import { describe, expect, it } from 'vitest'
import {
  type ModelProviderSnapshot,
  nativeModelProviderRegistry,
} from '../packages/cli/src/renderer/model-providers.js'
import { catalogFixture, catalogView } from './helpers/catalog-management-fixture.js'
import { reactManagerFixture } from './helpers/react-manager.js'

const providers = [{
  providerId: 'deepseek',
  pluginId: 'native',
  title: 'DeepSeek',
  selectorBrand: { brand: 'deepseek' as const, source: 'inferred' as const },
  models: [{ id: 'model-one', label: 'Model one' }, { id: 'model-two', label: 'Model two' }],
}]

describe('Manager native catalog coverage', () => {
  it('keeps an empty legacy provider visible and restores its disclosure when models arrive', async () => {
    const fixture = reactManagerFixture()
    const { ModelServicesPage } = await import('../packages/cli/src/renderer/manager/pages/ModelServicesPage.js')
    let snapshot: ModelProviderSnapshot = {
      loading: false,
      entries: [],
      providers: [{ ...providers[0]!, models: [] }],
    }
    const listeners = new Set<() => void>()
    const registry = {
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      refresh: async () => {},
      snapshot: () => snapshot,
      hasLiveSource: () => false,
    }
    try {
      await fixture.render(<ModelServicesPage registry={registry} locale="en" />)
      const toggle = fixture.element('.cxms-provider-toggle') as HTMLButtonElement
      expect(toggle.disabled).toBe(true)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(fixture.element('.cxms-provider-identity').textContent).toContain('DeepSeek')
      expect(fixture.element('.cxms-model-count').textContent?.trim()).toBe('No models available')

      await act(async () => {
        snapshot = { ...snapshot, providers: providers.map(provider => ({ ...provider, readOnly: true })) }
        listeners.forEach(listener => listener())
      })
      expect(toggle.disabled).toBe(false)
      await fixture.click('.cxms-provider-toggle')
      expect(fixture.document.querySelector('[aria-label="DeepSeek · Models"]')).not.toBeNull()
      expect(fixture.document.querySelector('.cxmc-muted')).toBeNull()
      expect(fixture.document.querySelector('#cxms-provider-deepseek > p')).toBeNull()
    } finally {
      await fixture.dispose()
    }
  })

  it('shows a healthy standalone catalog without an unavailable warning and reports read failures', async () => {
    const fixture = reactManagerFixture()
    const { ModelServicesPage } = await import('../packages/cli/src/renderer/manager/pages/ModelServicesPage.js')
    let source: 'ready' | 'empty' | 'failed' = 'ready'
    const registry = nativeModelProviderRegistry(undefined, {
      nativeProviders: async () => {
        if (source === 'failed') throw new Error('source unavailable')
        return source === 'empty' ? [] : providers.map(provider => ({ ...provider, readOnly: true }))
      },
      dispose: () => {},
    })
    try {
      await fixture.render(<ModelServicesPage registry={registry} locale="en" />)
      await act(async () => await registry.refresh())
      expect(fixture.document.querySelector('.cxms-provider')).not.toBeNull()
      expect(fixture.document.querySelector('[data-empty-state="unavailable"]')).toBeNull()
      expect(fixture.document.querySelector('[data-empty-state="error"]')).toBeNull()

      source = 'failed'
      await act(async () => await registry.refresh())
      expect(fixture.document.querySelector('[data-empty-state="error"]')).not.toBeNull()

      source = 'empty'
      await act(async () => await registry.refresh())
      expect(fixture.document.querySelector('[data-empty-state="empty"]')).not.toBeNull()
      expect(fixture.document.querySelector('[data-empty-state="unavailable"]')).toBeNull()
    } finally {
      registry.dispose()
      await fixture.dispose()
    }
  })

  it('keeps native branding, search and disabled filter when management is absent', async () => {
    const fixture = reactManagerFixture()
    const { ModelServicesPage } = await import('../packages/cli/src/renderer/manager/pages/ModelServicesPage.js')
    const registry = nativeModelProviderRegistry({ nativeProviders: async () => providers })
    try {
      await fixture.render(<ModelServicesPage registry={registry} locale="en" />)
      expect(fixture.element('.cxmp-management').dataset.catalogManagement).toBe('no-channel')
      expect(fixture.element('[aria-label="Model visibility"]').hasAttribute('disabled')).toBe(true)
      const unavailable = fixture.element('[data-empty-state="unavailable"][role="status"]')
      expect(unavailable.getAttribute('aria-busy')).toBe('false')
      expect(unavailable.querySelector('p')?.textContent).toBe('Model connections are currently unavailable')
      expect(unavailable.querySelectorAll('p')[1]?.textContent).toBe('Try refreshing in a moment.')
      expect(unavailable.querySelector('button')?.textContent).toBe('Refresh')
      expect(unavailable.querySelector('button')?.disabled).toBe(false)
      expect(fixture.element('[data-selector-brand="deepseek"]')).toBeDefined()
      await fixture.type('[aria-label="Search services or models"]', 'ＭＯＤＥＬ－ＯＮＥ')
      expect(fixture.document.querySelectorAll('.cxms-model-identity')).toHaveLength(1)
      expect(fixture.element('.cxms-model-identity').textContent?.trim()).toBe('Model one')
      expect(fixture.document.querySelector('[aria-label="Pin model: model-one"]')).toBeNull()
      await fixture.render(<ModelServicesPage registry={registry} locale="zh-CN" />)
      expect(fixture.element('[data-empty-state="unavailable"][role="status"] p').textContent).toBe(
        '模型连接当前不可用',
      )
    } finally {
      registry.dispose()
      await fixture.dispose()
    }
  })

  it('distinguishes unbound and disconnected catalogs and consumes native-id bindings without duplicate rows', async () => {
    const fixture = reactManagerFixture()
    const { ModelServicesPage } = await import('../packages/cli/src/renderer/manager/pages/ModelServicesPage.js')
    const host = catalogFixture([])
    const previous = Reflect.get(globalThis, '__cordisxNativeProviderCommandChannel')
    let fail = false
    Reflect.set(globalThis, '__cordisxNativeProviderCommandChannel', {
      catalogRead: async () => providers,
      ...host.channel,
      catalogManagementRead: async () => {
        if (fail) throw new Error('fixture unavailable')
        return host.snapshot()
      },
    })
    const registry = nativeModelProviderRegistry()
    try {
      await registry.management!.refresh()
      await fixture.render(<ModelServicesPage registry={registry} locale="en" />)
      expect(fixture.element('.cxmp-management').dataset.catalogManagement).toBe('ready')
      expect(fixture.element('.cxms-provider').dataset.catalogBinding).toBe('unbound')
      expect(fixture.document.querySelector('.cxmc-muted')).toBeNull()
      await fixture.click('[aria-label="Model visibility"]')
      await act(async () => {
        ;[...fixture.document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')]
          .find(item => item.textContent?.includes('All models'))!.click()
        ;[...fixture.document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')]
          .find(item => item.textContent?.includes('Blocked'))!.click()
      })
      expect((fixture.element('.cxms-provider-toggle') as HTMLButtonElement).disabled).toBe(true)
      expect(fixture.element('.cxms-model-count').textContent?.trim()).toBe('No models available')
      await act(async () => {
        ;[...fixture.document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')]
          .find(item => item.textContent?.includes('All models'))!.click()
      })
      await act(async () => {
        host.publish({
          epoch: 'epoch-a',
          sequence: 2,
          views: [catalogView({
            providerId: 'deepseek',
            bindingRef: 'native-deepseek',
            title: 'DeepSeek',
            sourceKind: 'native',
            capabilities: ['refresh', 'setOverlay', 'resetOrder', 'restoreBlocked'],
            rows: providers[0]!.models.map(model => ({
              ...model,
              provenance: ['native'],
              notListed: false,
              present: true,
              compatibility: 'supported',
              selectable: true,
              blocked: false,
              pinned: false,
            })),
          })],
        })
        await registry.management!.refresh()
      })
      expect(fixture.document.querySelector('.cxms-provider')).toBeNull()
      expect(fixture.document.querySelectorAll('[data-binding-ref]')).toHaveLength(1)
      await fixture.click('[aria-label="Refresh models: DeepSeek"]')
      expect(host.commands[0]).toMatchObject({ operation: 'refresh', bindingRef: 'native-deepseek' })
      await fixture.click('[aria-label="Pin model: model-one"]')
      expect(host.commands[1]).toMatchObject({ operation: 'setOverlay', modelId: 'model-one', pinned: true })
      await act(async () => {
        fail = true
        await registry.management!.refresh()
      })
      expect(fixture.element('.cxmp-management').dataset.catalogManagement).toBe('disconnected')
      expect((fixture.element('[aria-label="Unpin model: model-one"]') as HTMLButtonElement).disabled).toBe(true)
    } finally {
      registry.dispose()
      host.client.dispose()
      if (previous === undefined) Reflect.deleteProperty(globalThis, '__cordisxNativeProviderCommandChannel')
      else Reflect.set(globalThis, '__cordisxNativeProviderCommandChannel', previous)
      await fixture.dispose()
    }
  })
})
