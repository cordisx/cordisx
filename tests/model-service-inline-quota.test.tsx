import React, { act } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { CatalogManagementView } from '../packages/cli/src/model-catalog-management.js'
import type { QuotaSnapshot } from '../packages/cli/src/quota/types.js'
import type { ModelCatalogClient } from '../packages/cli/src/renderer/model-catalog-client.js'
import type { ModelProviderRegistry } from '../packages/cli/src/renderer/model-providers.js'
import { QuotaWindowChips } from '../packages/cli/src/renderer/manager/components/QuotaWindowChips.js'
import { CatalogBinding } from '../packages/cli/src/renderer/manager/pages/model-catalog/CatalogBinding.js'
import { ModelServicesPage } from '../packages/cli/src/renderer/manager/pages/ModelServicesPage.js'
import { reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/HostIcon.js', () => ({
  HostIcon: ({ token }: { readonly token: string }) => <span data-host-icon={token} />,
}))

describe('Model Service inline quota chips and plan pills', () => {
  it('hydrates inline QuotaWindowChips from localStorage cache and updates on stale SWR refresh', async () => {
    const fixture = reactManagerFixture()
    try {
      const cachedSnapshot: QuotaSnapshot = {
        fetchedAt: '2026-12-22T06:00:00Z',
        cached: true,
        stale: true,
        entries: [
          {
            id: 'provider:opencode-go',
            kind: 'model-service',
            providerId: 'opencode-go',
            displayName: 'OpenCode Go',
            planLabel: 'Go',
            status: 'ok',
            windows: [
              { id: 'rolling-5h', label: '5h', usedPercent: 18, remainingPercent: 82, windowSeconds: 18_000 },
              { id: 'weekly-7d', label: '7d', usedPercent: 40, remainingPercent: 60, windowSeconds: 604_800 },
            ],
            fetchedAt: '2026-12-22T06:00:00Z',
            source: 'live-api',
          },
          {
            id: 'provider:agent-plan',
            kind: 'model-service',
            providerId: 'agent-plan',
            displayName: 'Agent Plan',
            planLabel: 'Team',
            status: 'warning',
            windows: [
              { id: 'monthly-30d', label: '30d', usedPercent: 75, remainingPercent: 25, windowSeconds: 2_592_000 },
            ],
            balance: { amount: 12.5, currency: 'USD', label: 'Balance' },
            fetchedAt: '2026-12-22T06:00:00Z',
            source: 'live-api',
          },
        ],
      }
      fixture.dom.window.localStorage.setItem(
        'cordisx.quota-snapshot.v1',
        JSON.stringify({ savedAt: Date.now(), data: cachedSnapshot }),
      )

      const freshSnapshot: QuotaSnapshot = {
        ...cachedSnapshot,
        cached: false,
        stale: false,
        entries: cachedSnapshot.entries.map(entry =>
          entry.providerId === 'opencode-go'
            ? {
              ...entry,
              windows: [
                { id: 'rolling-5h', label: '5h', usedPercent: 25, remainingPercent: 75, windowSeconds: 18_000 },
                { id: 'weekly-7d', label: '7d', usedPercent: 40, remainingPercent: 60, windowSeconds: 604_800 },
              ],
            }
            : entry
        ),
      }
      let releaseRefresh!: () => void
      const refreshGate = new Promise<void>(resolve => {
        releaseRefresh = resolve
      })
      const fetchSpy = vi.fn(async (url: string) => {
        if (url === '/api/quotas?refresh=1') {
          await refreshGate
          return new Response(JSON.stringify(freshSnapshot), { status: 200 })
        }
        if (url === '/api/quotas') {
          return new Response(JSON.stringify(cachedSnapshot), { status: 200 })
        }
        return new Response(JSON.stringify({ profiles: [], cached: false, stale: false }), { status: 200 })
      })
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      const providerState = {
        loading: false,
        entries: [],
        providers: [
          {
            providerId: 'opencode-go',
            title: 'OpenCode Go',
            models: [{ id: 'glm-5', label: 'GLM 5' }],
            enabled: true,
          },
          {
            providerId: 'agent-plan',
            title: 'Agent Plan',
            models: [{ id: 'agent-1', label: 'Agent 1' }],
            enabled: true,
          },
          {
            providerId: 'custom-no-quota',
            title: 'Custom No Quota',
            models: [{ id: 'custom-1', label: 'Custom 1' }],
            enabled: true,
          },
        ],
      }
      const registry = {
        snapshot: () => providerState,
        subscribe: () => () => {},
        refresh: async () => {},
        hasLiveSource: () => true,
      } as unknown as ModelProviderRegistry

      await fixture.render(<ModelServicesPage registry={registry} locale="zh-CN" />)

      // Immediate hydration from localStorage cache before background ?refresh=1 resolves.
      const opencodeInline = fixture.document.querySelector('[data-provider-quota-inline="opencode-go"]')
      const agentPlanInline = fixture.document.querySelector('[data-provider-quota-inline="agent-plan"]')
      expect(opencodeInline).not.toBeNull()
      const opencode5h = opencodeInline?.querySelector('[data-quota-window-chip="rolling-5h"]')
      expect(opencode5h?.textContent).toBe('5h')
      expect(opencode5h?.getAttribute('data-remaining-percent')).toBe('82')
      expect(opencode5h?.getAttribute('title')).toContain('82%')
      expect(opencode5h?.getAttribute('aria-label')).toContain('82%')
      expect(agentPlanInline).not.toBeNull()
      expect(agentPlanInline?.querySelector('[data-quota-balance-chip="true"]')?.textContent).toContain('$12.50')
      const agent30d = agentPlanInline?.querySelector('[data-quota-window-chip="monthly-30d"]')
      expect(agent30d?.textContent).toBe('30d')
      expect(agent30d?.getAttribute('data-remaining-percent')).toBe('25')
      // Balance pill renders AFTER quota window chips.
      const agentChildren = [...(agentPlanInline?.querySelector('[data-quota-chips="true"]')?.children ?? [])]
      expect(agentChildren.at(-1)?.getAttribute('data-quota-balance-chip')).toBe('true')
      expect(fixture.document.querySelector('[data-provider-quota-inline="custom-no-quota"]')).toBeNull()

      const planPills = [...fixture.document.querySelectorAll('.cxr-quota-plan-pill')].map(el => el.textContent)
      expect(planPills).toEqual(['Go', 'Team'])

      await act(async () => {
        releaseRefresh()
      })
      await vi.waitFor(() => {
        const chip = fixture.document.querySelector(
          '[data-provider-quota-inline="opencode-go"] [data-quota-window-chip="rolling-5h"]',
        )
        expect(chip?.getAttribute('data-remaining-percent')).toBe('75')
      })
      expect(fetchSpy).toHaveBeenCalledWith('/api/quotas', { credentials: 'same-origin' })
      expect(fetchSpy).toHaveBeenCalledWith('/api/quotas?refresh=1', { credentials: 'same-origin' })
      expect(fixture.dom.window.localStorage.getItem('cordisx.quota-snapshot.v1')).toContain('"remainingPercent":75')
    } finally {
      await fixture.dispose()
    }
  })

  it('renders inline quota chips and single plan pill on CatalogBinding cards', async () => {
    const fixture = reactManagerFixture()
    try {
      const view = {
        bindingRef: 'binding:opencode-go',
        providerId: 'opencode-go',
        title: 'OpenCode Go',
        sourceKind: 'manual',
        mode: 'only',
        revision: 'r1',
        scopeRevision: 's1',
        activity: 'idle',
        outcome: 'ok',
        credentialState: 'set',
        sourceCount: 1,
        capabilities: [],
        supplement: [],
        diagnostics: {
          scopeConfirmed: true,
          targetState: 'applied',
        },
        rows: [
          {
            id: 'glm-5',
            label: 'GLM 5',
            present: true,
            selectable: true,
            blocked: false,
            pinned: false,
            notListed: false,
            provenance: ['manual'],
            compatibility: 'supported',
          },
        ],
      } as unknown as CatalogManagementView
      const client = {
        command: vi.fn(),
        subscribe: () => () => {},
        snapshot: () => ({ epoch: '1', sequence: 1, views: [view], connected: true, loading: false }),
        refresh: async () => {},
      } as unknown as ModelCatalogClient

      await fixture.render(
        <CatalogBinding
          view={view}
          client={client}
          locale="zh-CN"
          query=""
          filters={new Set(['selectable'])}
          connected={true}
          onOpenDetail={() => {}}
          quota={{
            id: 'provider:opencode-go',
            kind: 'model-service',
            providerId: 'opencode-go',
            displayName: 'OpenCode Go',
            planLabel: 'Go',
            status: 'ok',
            windows: [
              { id: 'rolling-5h', label: '5h', usedPercent: 10, remainingPercent: 90, windowSeconds: 18_000 },
            ],
            fetchedAt: '2026-12-22T06:00:00Z',
            source: 'live-api',
          }}
        />,
      )

      const inline = fixture.document.querySelector('[data-provider-quota-inline="opencode-go"]')
      expect(inline).not.toBeNull()
      const chip5h = inline?.querySelector('[data-quota-window-chip="rolling-5h"]')
      expect(chip5h?.textContent).toBe('5h')
      expect(chip5h?.getAttribute('data-remaining-percent')).toBe('90')
      expect(chip5h?.getAttribute('aria-label')).toContain('90%')
      expect(fixture.document.querySelectorAll('.cxr-quota-plan-pill')).toHaveLength(1)
      expect(fixture.document.querySelector('.cxr-quota-plan-pill')?.textContent).toBe('Go')
    } finally {
      await fixture.dispose()
    }
  })

  it('skips /api/quotas fetches for guest-readonly sessions on ModelServicesPage', async () => {
    const fixture = reactManagerFixture()
    try {
      ;(fixture.dom.window as unknown as { __cordisxSessionPrincipalV1: { mode: string } })
        .__cordisxSessionPrincipalV1 = { mode: 'guest-readonly' }
      const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }))
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      const emptyState = { loading: false, entries: [], providers: [] }
      const registry = {
        snapshot: () => emptyState,
        subscribe: () => () => {},
        refresh: async () => {},
        hasLiveSource: () => true,
      } as unknown as ModelProviderRegistry

      await fixture.render(<ModelServicesPage registry={registry} locale="zh-CN" />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      await fixture.dispose()
    }
  })

  it('renders diagonal split composite icon for 2-brand groups, omits own-brand prefix icon, and places balance last', async () => {
    const fixture = reactManagerFixture()
    try {
      await fixture.render(
        <QuotaWindowChips
          zh={true}
          ownerBrand="antigravity"
          balance={{ amount: 42.5, currency: 'USD', label: 'Credits' }}
          windows={[
            { id: 'gemini-5h', label: 'Gemini · 5h', usedPercent: 10, remainingPercent: 90, windowSeconds: 18_000 },
            { id: '3p-5h', label: 'Claude/GPT · 5h', usedPercent: 20, remainingPercent: 80, windowSeconds: 18_000 },
          ]}
        />,
      )

      const geminiGroup = fixture.document.querySelector('[data-quota-group="gemini"]')
      expect(geminiGroup?.querySelector('[data-quota-split-brand="true"]')).toBeNull()
      // Native Gemini prefix icon is omitted inside AGY.
      expect(geminiGroup?.querySelector('.cxr-quota-group-icons')).toBeNull()

      const splitGroup = fixture.document.querySelector('[data-quota-group="claude-gpt"]')
      const splitBadge = splitGroup?.querySelector('[data-quota-split-brand="true"]')
      expect(splitBadge).not.toBeNull()
      expect(splitBadge?.querySelector('.cxr-quota-split-brand-a [data-selector-brand="claude"]')).not.toBeNull()
      expect(splitBadge?.querySelector('.cxr-quota-split-brand-b [data-selector-brand="openai"]')).not.toBeNull()

      const chipsRoot = fixture.document.querySelector('[data-quota-chips="true"]')!
      expect(chipsRoot.lastElementChild?.getAttribute('data-quota-balance-chip')).toBe('true')
      expect(chipsRoot.lastElementChild?.textContent).toBe('$42.50')

      const chip = splitGroup?.querySelector('[data-quota-window-chip="3p-5h"]')
      expect(chip?.textContent).toBe('5h')
      expect(chip?.getAttribute('data-remaining-percent')).toBe('80')
      expect(chip?.getAttribute('title')).toContain('80%')
      expect(chip?.getAttribute('aria-label')).toContain('80%')
    } finally {
      await fixture.dispose()
    }
  })
})
