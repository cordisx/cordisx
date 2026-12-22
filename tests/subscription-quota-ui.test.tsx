import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QuotaEntry, QuotaSnapshot, RuntimeProfileSummary } from '../packages/cli/src/quota/types.js'
import { readManagerAddress } from '../packages/cli/src/independent-manager/manager-document-address.js'
import {
  aggregateRuntimeProfiles,
  computeWindowBurnProjection,
  formatRuntimeCardTitle,
  groupQuotaWindows,
  parseSubscriptionDeepLink,
  quotaEntryTargetPath,
  quotaRemainingTone,
} from '../packages/cli/src/renderer/manager/components/quota-format.js'
import { analyzeQuotaWindowCycles } from '../packages/cli/src/renderer/manager/components/quota-history-cycles.js'
import {
  navigateToQuotaEntry,
  SubscriptionQuotaAction,
} from '../packages/cli/src/renderer/manager/components/SubscriptionQuotaAction.js'
import { ModelServicesPage } from '../packages/cli/src/renderer/manager/pages/ModelServicesPage.js'
import type { ModelProviderRegistry } from '../packages/cli/src/renderer/model-providers.js'
import { ProviderQuotaCard } from '../packages/cli/src/renderer/manager/pages/model-catalog/ProviderQuotaCard.js'
import { RegisterRuntimeProfileDialog } from '../packages/cli/src/renderer/manager/pages/model-catalog/RegisterRuntimeProfileDialog.js'
import {
  applySavedModelServicesOrder,
  clearSavedModelServicesOrder,
  MODEL_SERVICES_ORDER_STORAGE_KEY,
  moveOrderKeyByDelta,
  readSavedModelServicesOrder,
  reorderOrderKeys,
  writeSavedModelServicesOrder,
} from '../packages/cli/src/renderer/manager/pages/model-catalog/model-services-order.js'
import { RuntimeSubscriptionDetailPage } from '../packages/cli/src/renderer/manager/pages/model-catalog/RuntimeSubscriptionDetailPage.js'
import { RuntimeSubscriptionsSection } from '../packages/cli/src/renderer/manager/pages/model-catalog/RuntimeSubscriptionsSection.js'
import { reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/HostIcon.js', () => ({
  HostIcon: ({ token }: { readonly token: string }) => <span data-host-icon={token} />,
}))

const globals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => {
  Object.assign(globalThis, globals)
  vi.restoreAllMocks()
})

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:19646/',
  })
  const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0)
  const caf = (id: number) => dom.window.clearTimeout(id)
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: raf,
    cancelAnimationFrame: caf,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

const sampleSnapshot: QuotaSnapshot = {
  fetchedAt: '2026-12-22T05:00:00Z',
  cached: false,
  entries: [
    {
      id: 'runtime:claude-code:default',
      kind: 'runtime-subscription',
      runtime: 'claude-code',
      profileId: 'default',
      displayName: 'Claude Code',
      status: 'unauthenticated',
      windows: [],
      fetchedAt: '2026-12-22T05:00:00Z',
      source: 'config',
    },
    {
      id: 'runtime:agy:default',
      kind: 'runtime-subscription',
      runtime: 'agy',
      profileId: 'default',
      displayName: 'AGY',
      status: 'unsupported',
      windows: [],
      fetchedAt: '2026-12-22T05:00:00Z',
      source: 'config',
      errorMessage: 'AGY CLI not detected',
    },
    {
      id: 'runtime:codex:default',
      kind: 'runtime-subscription',
      runtime: 'codex',
      profileId: 'default',
      displayName: 'Codex (Default)',
      accountLabel: 'dev@example.com',
      planLabel: 'promax',
      status: 'warning',
      windows: [{
        id: 'primary-7d',
        label: '7d',
        usedPercent: 90,
        remainingPercent: 10,
        windowSeconds: 604_800,
        resetAt: '2026-12-26T05:00:00Z',
      }],
      balance: { amount: 1536.73, currency: 'USD', label: 'Credits' },
      details: {
        approxLocalMessages: [384, 1998],
        approxCloudMessages: [61, 384],
        resetCreditsAvailable: 0,
      },
      fetchedAt: '2026-12-22T05:00:00Z',
      source: 'live-api',
    },
    {
      id: 'provider:deepseek',
      kind: 'model-service',
      providerId: 'deepseek',
      displayName: 'DeepSeek',
      status: 'ok',
      windows: [],
      balance: { amount: 66.5, currency: 'CNY', granted: 6.5, toppedUp: 60 },
      fetchedAt: '2026-12-22T05:00:00Z',
      source: 'live-api',
    },
  ],
}

describe('computeWindowBurnProjection', () => {
  it('computes elapsed percent, burn rate, pace tone, and guards edge cases', () => {
    const nowMs = Date.parse('2026-12-25T17:00:00Z') // 3.5 days elapsed in 7d window
    const steady = computeWindowBurnProjection({
      id: 'p-7d',
      label: '7d',
      usedPercent: 50,
      remainingPercent: 50,
      windowSeconds: 604_800,
      resetAt: '2026-12-29T05:00:00Z',
    }, nowMs)
    expect(steady?.elapsedPercent).toBeCloseTo(50, 1)
    expect(steady?.paceTone).toBe('steady')
    expect(steady?.paceRatio).toBeCloseTo(1, 2)

    const exhausted = computeWindowBurnProjection({
      id: 'p-5h',
      label: '5h',
      usedPercent: 100,
      remainingPercent: 0,
      windowSeconds: 18_000,
      resetAt: '2026-12-25T20:00:00Z',
    }, nowMs)
    expect(exhausted?.paceTone).toBe('exhausted')
    expect(exhausted?.estimatedExhaustionSeconds).toBe(0)

    const zeroUsed = computeWindowBurnProjection({
      id: 'p-5h',
      label: '5h',
      usedPercent: 0,
      remainingPercent: 100,
      resetAt: '2026-12-25T20:00:00Z',
    }, nowMs)
    expect(zeroUsed?.paceTone).toBe('comfortable')
    expect(zeroUsed?.burnRatePerHour).toBe(0)

    const tooEarly = computeWindowBurnProjection({
      id: 'p-5h',
      label: '5h',
      usedPercent: 10,
      remainingPercent: 90,
      windowSeconds: 18_000,
      resetAt: new Date(nowMs + 17_980_000).toISOString(),
    }, nowMs)
    expect(tooEarly?.burnRatePerHour).toBeUndefined()

    const missingReset = computeWindowBurnProjection({
      id: 'p-5h',
      label: '5h',
      usedPercent: 20,
      remainingPercent: 80,
    }, nowMs)
    expect(missingReset).toBeUndefined()
  })
})

describe('SubscriptionQuotaAction', () => {
  it('renders unified icon-rich popover without header title or section headings, live entries first', async () => {
    const dom = setupDom()
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify(sampleSnapshot), { status: 200, headers: { 'content-type': 'application/json' } })
    )
    Object.defineProperty(dom.window, 'fetch', { value: fetchSpy, configurable: true })

    const onNavigateManage = vi.fn()
    const onOpenEntry = vi.fn()
    const root = createRoot(dom.window.document.getElementById('root')!)
    await act(async () => {
      root.render(
        <SubscriptionQuotaAction
          compact={false}
          surface="standalone"
          navPosition="left"
          zh={true}
          railExpanded={false}
          onNavigateManage={onNavigateManage}
          onOpenEntry={onOpenEntry}
        />,
      )
    })

    const trigger = dom.window.document.querySelector<HTMLButtonElement>('[data-standalone-quota-trigger="true"]')!
    await act(async () => trigger.click())
    await vi.waitFor(() =>
      expect(dom.window.document.querySelector('[data-quota-entry-id="runtime:codex:default"]')).not.toBeNull()
    )

    const popover = dom.window.document.querySelector('[data-quota-popover="true"]')!
    expect(popover.textContent).not.toContain('订阅额度与余额')
    expect(popover.textContent).not.toContain('运行时订阅')
    expect(popover.textContent).not.toContain('模型服务余额')
    expect(popover.textContent).toContain('¥66.50')
    expect(popover.querySelector('[data-selector-brand="openai"]')).not.toBeNull()

    // Live entries sorted first, unsupported middle, unauthenticated strictly bottom
    const ids = [...popover.querySelectorAll('[data-quota-entry-id]')].map(el => el.getAttribute('data-quota-entry-id'))
    expect(ids).toEqual([
      'runtime:codex:default',
      'provider:deepseek',
      'runtime:agy:default',
      'runtime:claude-code:default',
    ])
    // Corner status dots present, no oval status pills
    expect(popover.querySelectorAll('.cxr-quota-tile-dot').length).toBe(4)
    expect(popover.textContent).not.toContain('偏高')
    expect(popover.textContent).not.toContain('正常')
    // Remaining % ring chip shown for Codex (90% used -> 10% left, danger red); numeric % hidden beside ring
    const codexChip = popover.querySelector('[data-quota-window-chip="primary-7d"]')!
    expect(codexChip.textContent).toBe('7d')
    expect(codexChip.getAttribute('data-remaining-percent')).toBe('10')
    expect(codexChip.getAttribute('aria-label')).toContain('10%')
    expect(codexChip.getAttribute('title')).toContain('10%')
    expect(codexChip.getAttribute('data-tone')).toBe('danger')
    expect(codexChip.querySelector('.cxr-quota-ring')).not.toBeNull()
    expect(dom.window.document.querySelector('.cxr-quota-dot')?.getAttribute('data-level')).toBe('warning')

    const refreshBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-quota-refresh="true"]')!
    await act(async () => refreshBtn.click())
    expect(fetchSpy).toHaveBeenCalledWith('/api/quotas?refresh=1', { credentials: 'same-origin' })

    // Clicking an entry triggers onOpenEntry and closes popover
    const codexCard = popover.querySelector<HTMLElement>('[data-quota-entry-id="runtime:codex:default"]')!
    await act(async () => codexCard.click())
    expect(onOpenEntry).toHaveBeenCalledTimes(1)
    expect(dom.window.document.querySelector('[data-quota-popover="true"]')).toBeNull()

    // Reopen, Escape closes popover
    await act(async () => trigger.click())
    await vi.waitFor(() => expect(dom.window.document.querySelector('[data-quota-popover="true"]')).not.toBeNull())
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(dom.window.document.querySelector('[data-quota-popover="true"]')).toBeNull()

    // Reopen and click manage footer button
    await act(async () => trigger.click())
    await vi.waitFor(() => expect(dom.window.document.querySelector('[data-quota-manage-link="true"]')).not.toBeNull())
    const manageBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-quota-manage-link="true"]')!
    await act(async () => manageBtn.click())
    expect(onNavigateManage).toHaveBeenCalledTimes(1)

    await act(async () => root.unmount())
  })
})

describe('ProviderQuotaCard', () => {
  it('renders live balance for DeepSeek and burn projection for OpenCode Go windows', async () => {
    const dom = setupDom()
    const opencodeEntry: QuotaEntry = {
      id: 'provider:opencode-go',
      kind: 'model-service',
      providerId: 'opencode-go',
      displayName: 'OpenCode Go',
      planLabel: 'Go',
      status: 'ok',
      windows: [{
        id: 'rolling-5h',
        label: '5h',
        usedPercent: 20,
        remainingPercent: 80,
        windowSeconds: 18_000,
        resetAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
      }],
      fetchedAt: '2026-12-22T05:00:00Z',
      source: 'live-api',
      dashboardUrl: 'https://opencode.ai',
    }
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.includes('opencode-go')) {
        return new Response(JSON.stringify(opencodeEntry), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(sampleSnapshot.entries[3]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    Object.defineProperty(dom.window, 'fetch', { value: fetchSpy, configurable: true })

    const root = createRoot(dom.window.document.getElementById('root')!)
    await act(async () => {
      root.render(
        <>
          <ProviderQuotaCard providerId="deepseek" locale="zh-CN" />
          <ProviderQuotaCard providerId="opencode-go" locale="zh-CN" />
        </>,
      )
    })

    await vi.waitFor(() =>
      expect(dom.window.document.querySelector('[data-provider-quota-amount="true"]')?.textContent).toBe('¥66.50')
    )
    const opencodeCard = dom.window.document.querySelector('[data-provider-quota-card="opencode-go"]')!
    expect(opencodeCard.querySelector('.cxr-quota-pace-marker')).not.toBeNull()
    expect(opencodeCard.textContent).toContain('5h')

    await act(async () => root.unmount())
  })
})

describe('remaining-% tones, title dedup, window grouping, and account aggregation', () => {
  it('maps remaining-% tones, groups AGY windows cleanly, deduplicates titles, and aggregates shared accounts', () => {
    expect(quotaRemainingTone(50)).toBe('ok')
    expect(quotaRemainingTone(30)).toBe('ok')
    expect(quotaRemainingTone(29.9)).toBe('warning')
    expect(quotaRemainingTone(15)).toBe('danger')
    expect(quotaRemainingTone(0)).toBe('danger')

    expect(
      formatRuntimeCardTitle({
        runtime: 'agy',
        id: 'default',
        displayName: 'AGY',
        dataMode: 'shared',
        isDefault: true,
      }),
    )
      .toBe('AGY')
    expect(
      formatRuntimeCardTitle({
        runtime: 'codex',
        id: 'default',
        displayName: 'Default',
        dataMode: 'shared',
        isDefault: true,
      }),
    )
      .toBe('Codex')
    expect(
      formatRuntimeCardTitle({
        runtime: 'codex',
        id: 'work',
        displayName: 'Work',
        dataMode: 'host-isolated',
        isDefault: false,
      }),
    )
      .toBe('Codex · Work')

    const groups = groupQuotaWindows([
      { id: 'gemini-weekly', label: 'Gemini · 7d', usedPercent: 8, remainingPercent: 92, windowSeconds: 604_800 },
      { id: 'gemini-5h', label: 'Gemini · 5h', usedPercent: 14, remainingPercent: 86, windowSeconds: 18_000 },
      { id: '3p-weekly', label: 'Claude/GPT · 7d', usedPercent: 0, remainingPercent: 100, windowSeconds: 604_800 },
      { id: '3p-5h', label: 'Claude/GPT · 5h', usedPercent: 0, remainingPercent: 100, windowSeconds: 18_000 },
    ])
    expect(groups.map(g => g.key)).toEqual(['gemini', 'claude-gpt'])
    expect(groups[0]?.brands).toEqual(['gemini'])
    expect(groups[0]?.items.map(i => i.shortLabel)).toEqual(['5h', '7d'])
    expect(groups[1]?.brands).toEqual(['claude', 'openai'])

    const agg = aggregateRuntimeProfiles([
      {
        runtime: 'claude-code',
        id: 'default',
        displayName: 'Claude Code',
        dataMode: 'shared',
        isDefault: true,
        authStatus: 'unauthenticated',
      },
      {
        runtime: 'codex',
        id: 'default',
        displayName: 'Default',
        dataMode: 'shared',
        isDefault: true,
        authStatus: 'authenticated',
        accountLabel: 'me@example.com',
      },
      {
        runtime: 'codex',
        id: 'cold',
        displayName: 'Cold',
        dataMode: 'shared',
        isDefault: false,
        authStatus: 'authenticated',
        accountLabel: 'me@example.com',
      },
    ])
    expect(agg).toHaveLength(2)
    expect(agg[0]?.runtime).toBe('codex')
    expect(agg[0]?.profiles).toHaveLength(2)
    expect(agg[1]?.runtime).toBe('claude-code')
  })
})

describe('RuntimeSubscriptionsSection & RegisterRuntimeProfileDialog', () => {
  it('aggregates same-account rows, sorts unauthenticated bottom, renders corner dots & profile count chip', async () => {
    const fixture = reactManagerFixture()
    try {
      const profiles: RuntimeProfileSummary[] = [
        {
          runtime: 'claude-code',
          id: 'default',
          displayName: 'Claude Code',
          dataMode: 'shared',
          isDefault: true,
          authStatus: 'unauthenticated',
          quota: sampleSnapshot.entries[1],
        },
        {
          runtime: 'codex',
          id: 'default',
          displayName: 'Default',
          dataMode: 'shared',
          isDefault: true,
          authStatus: 'authenticated',
          accountLabel: 'main@example.com',
          planLabel: 'promax',
          quota: sampleSnapshot.entries[2],
        },
        {
          runtime: 'codex',
          id: 'cold-preview',
          displayName: 'Cold preview',
          dataMode: 'shared',
          isDefault: false,
          authStatus: 'authenticated',
          accountLabel: 'main@example.com',
          planLabel: 'promax',
          quota: sampleSnapshot.entries[2],
        },
      ]
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ profiles }), { status: 200 }))
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      const onSelectProfile = vi.fn()
      await fixture.render(<RuntimeSubscriptionsSection locale="zh-CN" onSelectProfile={onSelectProfile} />)
      await vi.waitFor(() =>
        expect(fixture.document.querySelector('[data-runtime-profile-card="codex:default"]')).not.toBeNull()
      )
      // Aggregated into 1 codex row with count chip 2 and standalone email tag pill
      expect(fixture.document.querySelectorAll('[data-runtime-profile-card]').length).toBe(2)
      expect(fixture.document.querySelector('[data-profile-count-chip="codex:default"]')?.textContent).toContain('2')
      expect(fixture.document.querySelector('[data-runtime-account-tag="codex:default"]')?.textContent).toBe(
        'main@example.com',
      )
      // Unauthenticated sorted strictly to bottom
      const cardKeys = [...fixture.document.querySelectorAll('[data-runtime-profile-card]')].map(el =>
        el.getAttribute('data-runtime-profile-card')
      )
      expect(cardKeys).toEqual(['codex:default', 'claude-code:default'])
      // Corner status dot present, no standalone register/refresh button, no chunky text buttons
      expect(fixture.document.querySelectorAll('.cxr-quota-tile-dot').length).toBe(2)
      expect(fixture.document.querySelector('[data-register-profile-toggle="true"]')).toBeNull()
      expect(fixture.document.body.textContent).not.toContain('设为默认')
      expect(fixture.document.body.textContent).not.toContain('Claude Code · Claude Code')
      expect(fixture.document.body.textContent).not.toContain('Codex · Default')

      await fixture.click('[data-runtime-profile-open="codex:default"]')
      expect(onSelectProfile).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'default' }),
        expect.arrayContaining([
          expect.objectContaining({ id: 'default' }),
          expect.objectContaining({ id: 'cold-preview' }),
        ]),
      )

      // SWR focus revalidation
      const callsBeforeFocus = fetchSpy.mock.calls.length
      await act(async () => {
        fixture.dom.window.dispatchEvent(new fixture.dom.window.Event('focus'))
      })
      await vi.waitFor(() => expect(fetchSpy.mock.calls.length).toBeGreaterThan(callsBeforeFocus))
    } finally {
      await fixture.dispose()
    }
  })

  it('registers a new profile via RegisterRuntimeProfileDialog', async () => {
    const fixture = reactManagerFixture()
    try {
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ profile: { id: 'team' } }), { status: 201 }))
      vi.stubGlobal('fetch', fetchSpy)
      const onCreated = vi.fn()
      const onClose = vi.fn()
      await fixture.render(
        <RegisterRuntimeProfileDialog open={true} locale="zh-CN" onClose={onClose} onCreated={onCreated} />,
      )
      await fixture.type('input[placeholder*="工作账号"]', 'Team')
      await fixture.type('input[placeholder="work"]', 'team')
      await fixture.click('[data-profile-create-submit="true"]')
      await vi.waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1))
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/runtime-profiles',
        expect.objectContaining({ method: 'POST' }),
      )
    } finally {
      await fixture.dispose()
    }
  })
})

describe('RuntimeSubscriptionDetailPage', () => {
  it('renders burn-rate KPIs, credits capacity, and history chart', async () => {
    const fixture = reactManagerFixture()
    try {
      const fetchSpy = vi.fn(async (url: string) => {
        if (url.includes('/api/quotas/history')) {
          return new Response(
            JSON.stringify({
              entryId: 'runtime:codex:default',
              points: [
                {
                  fetchedAt: '2026-12-21T05:00:00Z',
                  windows: [{ id: 'primary-7d', label: '7d', usedPercent: 40 }],
                },
                {
                  fetchedAt: '2026-12-22T05:00:00Z',
                  windows: [{ id: 'primary-7d', label: '7d', usedPercent: 90 }],
                },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ profiles: [] }), { status: 200 })
      })
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      const onHeaderActionsChange = vi.fn()
      await fixture.render(
        <RuntimeSubscriptionDetailPage
          profile={{
            runtime: 'codex',
            id: 'default',
            displayName: 'Default',
            dataMode: 'shared',
            isDefault: true,
            authStatus: 'authenticated',
            accountLabel: 'dev@example.com',
            planLabel: 'promax',
            quota: sampleSnapshot.entries[2],
          }}
          groupedProfiles={[
            {
              runtime: 'codex',
              id: 'default',
              displayName: 'Default',
              dataMode: 'shared',
              isDefault: true,
              authStatus: 'authenticated',
              accountLabel: 'dev@example.com',
              planLabel: 'promax',
              quota: sampleSnapshot.entries[2],
            },
            {
              runtime: 'codex',
              id: 'cold-preview',
              displayName: 'Cold preview',
              dataMode: 'shared',
              isDefault: false,
              authStatus: 'authenticated',
              accountLabel: 'dev@example.com',
            },
          ]}
          locale="zh-CN"
          showHeaderBar={false}
          onHeaderActionsChange={onHeaderActionsChange}
          onBack={vi.fn()}
          onDeleted={vi.fn()}
          onMutated={vi.fn()}
        />,
      )

      await vi.waitFor(() => expect(fixture.document.querySelector('[data-quota-history-chart="true"]')).not.toBeNull())
      expect(fixture.document.querySelector('[data-quota-cycle-bars="true"]')).not.toBeNull()
      expect(fixture.document.querySelector('[data-quota-cycle-scroll="true"]')).not.toBeNull()
      expect(fixture.document.querySelector('[data-quota-trend-scroll="true"]')).not.toBeNull()
      expect(fixture.document.querySelector('[data-quota-forecast-line="true"]')).not.toBeNull()
      expect(fixture.document.body.textContent).toContain('384–1998')
      expect(fixture.document.body.textContent).toContain('61–384')
      expect(fixture.document.body.textContent).toContain('剩余 10%')
      expect(fixture.document.body.textContent).toContain('已用 90%')
      const profilesTab = fixture.document.querySelector<HTMLButtonElement>('[data-detail-tab="profiles"]')!
      expect(profilesTab).not.toBeNull()
      await act(async () => {
        profilesTab.click()
      })
      expect(fixture.document.querySelector('[data-associated-profiles="true"]')).not.toBeNull()
      expect(fixture.document.querySelector('[data-associated-profile-id="cold-preview"]')).not.toBeNull()
      const modelsTab = fixture.document.querySelector<HTMLButtonElement>('[data-detail-tab="models"]')!
      expect(modelsTab).not.toBeNull()
      expect(onHeaderActionsChange).toHaveBeenCalled()
      const usageTab = fixture.document.querySelector<HTMLButtonElement>('[data-detail-tab="usage"]')!
      await act(async () => {
        usageTab.click()
      })
      expect(fixture.document.querySelector('.cxr-quota-pace-marker')).not.toBeNull()
    } finally {
      await fixture.dispose()
    }
  })

  it('segments multi-cycle 30d history and projects dashed forecast from burn rate', () => {
    const analysis = analyzeQuotaWindowCycles(
      [
        {
          fetchedAt: '2026-11-28T10:00:00Z',
          windows: [{
            id: 'secondary-7d',
            label: '7d',
            usedPercent: 25,
            windowSeconds: 604_800,
            resetAt: '2026-12-03T10:00:00Z',
          }],
        },
        {
          fetchedAt: '2026-12-02T10:00:00Z',
          windows: [{
            id: 'secondary-7d',
            label: '7d',
            usedPercent: 78,
            windowSeconds: 604_800,
            resetAt: '2026-12-03T10:00:00Z',
          }],
        },
        {
          fetchedAt: '2026-12-08T10:00:00Z',
          windows: [{
            id: 'secondary-7d',
            label: '7d',
            usedPercent: 12,
            windowSeconds: 604_800,
            resetAt: '2026-12-10T10:00:00Z',
          }],
        },
        {
          fetchedAt: '2026-12-20T10:00:00Z',
          windows: [{
            id: 'secondary-7d',
            label: '7d',
            usedPercent: 40,
            windowSeconds: 604_800,
            resetAt: '2026-12-25T10:00:00Z',
          }],
        },
      ],
      'secondary-7d',
      {
        id: 'secondary-7d',
        label: '7d',
        usedPercent: 57,
        remainingPercent: 43,
        windowSeconds: 604_800,
        resetAt: '2026-12-25T10:00:00Z',
      },
      Date.parse('2026-12-22T10:00:00Z'),
    )
    expect(analysis).toBeDefined()
    expect(analysis!.cycles).toHaveLength(3)
    expect(analysis!.cycles.at(-1)?.isCurrent).toBe(true)
    expect(analysis!.forecast).toBeDefined()
    expect(analysis!.forecast!.exhaustAtMs).toBeDefined()
  })
})

describe('Subscription deep-link routing', () => {
  it('parses valid subscription query params, builds target URLs, and allows query in readManagerAddress', () => {
    expect(parseSubscriptionDeepLink('?subscription=codex%3Adefault')).toEqual({
      runtime: 'codex',
      profileId: 'default',
    })
    expect(parseSubscriptionDeepLink('?subscription=claude-code:work-1')).toEqual({
      runtime: 'claude-code',
      profileId: 'work-1',
    })
    expect(parseSubscriptionDeepLink('?subscription=invalid')).toBeUndefined()
    expect(parseSubscriptionDeepLink('?subscription=BAD_RT:default')).toBeUndefined()
    expect(parseSubscriptionDeepLink('')).toBeUndefined()

    expect(quotaEntryTargetPath(sampleSnapshot.entries[2]!)).toBe(
      '/manager/model-services?subscription=codex%3Adefault',
    )
    expect(quotaEntryTargetPath(sampleSnapshot.entries[3]!)).toBe('/manager/model-services/deepseek')

    expect(readManagerAddress('/manager/model-services?subscription=codex%3Adefault')).toEqual({
      kind: 'primary',
      page: 'model-services',
    })
    expect(readManagerAddress('/manager/model-services?foo=bar')).toEqual({ kind: 'unavailable' })
    expect(readManagerAddress('/manager/model-services?subscription=invalid')).toEqual({ kind: 'unavailable' })
  })

  it('auto-opens RuntimeSubscriptionDetailPage from ?subscription=, responds to popstate, and clears query on Back', async () => {
    const fixture = reactManagerFixture()
    try {
      fixture.dom.window.history.replaceState({}, '', '/manager/model-services?subscription=codex%3Adefault')
      const profiles: RuntimeProfileSummary[] = [{
        runtime: 'codex',
        id: 'default',
        displayName: 'Default',
        dataMode: 'shared',
        isDefault: true,
        authStatus: 'authenticated',
        accountLabel: 'main@example.com',
        planLabel: 'promax',
        quota: sampleSnapshot.entries[1],
      }]
      const fetchSpy = vi.fn(async (url: string) => {
        if (url.includes('/api/quotas/history')) {
          return new Response(JSON.stringify({ entryId: 'runtime:codex:default', points: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({ profiles }), { status: 200 })
      })
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      const emptyState = { loading: false, entries: [], providers: [] }
      const registry = {
        snapshot: () => emptyState,
        subscribe: () => () => {},
        refresh: async () => {},
        hasLiveSource: () => false,
      } as unknown as ModelProviderRegistry
      const onSecondaryPageChange = vi.fn()

      await fixture.render(
        <ModelServicesPage
          registry={registry}
          locale="zh-CN"
          onSecondaryPageChange={onSecondaryPageChange}
        />,
      )

      await vi.waitFor(() =>
        expect(onSecondaryPageChange).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'runtime-subscription-detail' }),
        )
      )
      expect(fixture.document.body.textContent).toContain('main@example.com')

      const lastPage = [...onSecondaryPageChange.mock.calls]
        .reverse()
        .map(call => call[0])
        .find(page => page?.id === 'runtime-subscription-detail')
      await act(async () => lastPage.back())
      expect(fixture.dom.window.location.pathname + fixture.dom.window.location.search).toBe('/manager/model-services')

      await act(async () => {
        fixture.dom.window.history.replaceState({}, '', '/manager/model-services?subscription=codex%3Adefault')
        fixture.dom.window.dispatchEvent(new fixture.dom.window.PopStateEvent('popstate'))
      })
      await vi.waitFor(() =>
        expect(onSecondaryPageChange.mock.calls.at(-1)?.[0]).toEqual(
          expect.objectContaining({ id: 'runtime-subscription-detail' }),
        )
      )
    } finally {
      await fixture.dispose()
    }
  })

  it('navigateToQuotaEntry routes runtime subscriptions and model services directly via location.assign', () => {
    const assignSpy = vi.fn()
    const onNavigateManage = vi.fn()
    const mockWin = { location: { assign: assignSpy } } as unknown as Window

    navigateToQuotaEntry(sampleSnapshot.entries[2]!, mockWin, onNavigateManage)
    expect(assignSpy).toHaveBeenCalledWith('/manager/model-services?subscription=codex%3Adefault')

    navigateToQuotaEntry(sampleSnapshot.entries[3]!, mockWin, onNavigateManage)
    expect(assignSpy).toHaveBeenCalledWith('/manager/model-services/deepseek')

    navigateToQuotaEntry(sampleSnapshot.entries[1]!, null, onNavigateManage)
    expect(onNavigateManage).toHaveBeenCalledTimes(1)
  })
})

describe('Progressive loading, localStorage cache, and bottom-of-list unauthenticated placement', () => {
  it('renders cold-start runtime placeholders immediately before fetch resolves, then updates optimistically', async () => {
    const fixture = reactManagerFixture()
    try {
      fixture.dom.window.localStorage.clear()
      let resolveFull!: () => void
      const fullGate = new Promise<void>(resolve => {
        resolveFull = resolve
      })
      const liveProfiles: RuntimeProfileSummary[] = [{
        runtime: 'codex',
        id: 'default',
        displayName: 'Default',
        dataMode: 'shared',
        isDefault: true,
        authStatus: 'authenticated',
        accountLabel: 'live@example.com',
        quota: sampleSnapshot.entries[2],
      }]
      const fetchSpy = vi.fn(async (url: string) => {
        if (url.includes('includeQuotas=0')) {
          return await new Promise<Response>(() => {})
        }
        await fullGate
        return new Response(JSON.stringify({ profiles: liveProfiles, cached: false, stale: false }), { status: 200 })
      })
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      await fixture.render(<RuntimeSubscriptionsSection locale="zh-CN" />)
      expect(fixture.document.querySelectorAll('[data-runtime-placeholder="true"]').length).toBe(4)
      expect(fixture.document.body.textContent).toContain('Codex')
      expect(fixture.document.body.textContent).toContain('AGY')
      expect(fixture.document.body.textContent).not.toContain('正在读取订阅与账号')

      await act(async () => {
        resolveFull()
      })
      await vi.waitFor(() => expect(fixture.document.body.textContent).toContain('live@example.com'))
      expect(fixture.document.querySelectorAll('[data-runtime-placeholder="true"]').length).toBe(0)
      expect(fixture.dom.window.localStorage.getItem('cordisx.runtime-profiles.v1')).toContain('live@example.com')
    } finally {
      await fixture.dispose()
    }
  })

  it('hydrates immediately from localStorage cache and silently revalidates when server reports stale', async () => {
    const fixture = reactManagerFixture()
    try {
      const cachedProfiles: RuntimeProfileSummary[] = [{
        runtime: 'codex',
        id: 'default',
        displayName: 'Default',
        dataMode: 'shared',
        isDefault: true,
        authStatus: 'authenticated',
        accountLabel: 'cached@example.com',
        quota: sampleSnapshot.entries[2],
      }]
      fixture.dom.window.localStorage.setItem(
        'cordisx.runtime-profiles.v1',
        JSON.stringify({ savedAt: Date.now(), data: cachedProfiles }),
      )
      const freshProfiles: RuntimeProfileSummary[] = [{
        ...cachedProfiles[0]!,
        accountLabel: 'fresh@example.com',
      }]
      let releaseRefresh!: () => void
      const refreshGate = new Promise<void>(resolve => {
        releaseRefresh = resolve
      })
      const fetchSpy = vi.fn(async (url: string) => {
        if (url === '/api/runtime-profiles?refresh=1') {
          await refreshGate
          return new Response(JSON.stringify({ profiles: freshProfiles, cached: false, stale: false }), { status: 200 })
        }
        return new Response(JSON.stringify({ profiles: cachedProfiles, cached: true, stale: true }), { status: 200 })
      })
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      await fixture.render(<RuntimeSubscriptionsSection locale="zh-CN" />)
      expect(fixture.document.body.textContent).toContain('cached@example.com')
      await act(async () => {
        releaseRefresh()
      })
      await vi.waitFor(() => expect(fixture.document.body.textContent).toContain('fresh@example.com'))
      expect(fetchSpy).toHaveBeenCalledWith('/api/runtime-profiles?refresh=1', { credentials: 'same-origin' })
    } finally {
      await fixture.dispose()
    }
  })

  it('places authenticated runtimes before model services and unauthenticated runtimes at the very bottom', async () => {
    const fixture = reactManagerFixture()
    try {
      const profiles: RuntimeProfileSummary[] = [
        {
          runtime: 'claude-code',
          id: 'default',
          displayName: 'Claude Code',
          dataMode: 'shared',
          isDefault: true,
          authStatus: 'unauthenticated',
        },
        {
          runtime: 'codex',
          id: 'default',
          displayName: 'Default',
          dataMode: 'shared',
          isDefault: true,
          authStatus: 'authenticated',
          accountLabel: 'me@example.com',
          quota: sampleSnapshot.entries[2],
        },
        {
          runtime: 'dsh',
          id: 'default',
          displayName: 'DSH',
          dataMode: 'shared',
          isDefault: true,
          authStatus: 'unauthenticated',
        },
      ]
      Object.defineProperty(fixture.dom.window, 'fetch', {
        value: vi.fn(async () =>
          new Response(JSON.stringify({ profiles, cached: false, stale: false }), { status: 200 })
        ),
        configurable: true,
      })

      const providerState = {
        loading: false,
        entries: [],
        providers: [{
          providerId: 'deepseek',
          title: 'DeepSeek',
          models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }],
          enabled: true,
        }],
      }
      const registry = {
        snapshot: () => providerState,
        subscribe: () => () => {},
        refresh: async () => {},
        hasLiveSource: () => true,
      } as unknown as ModelProviderRegistry

      await fixture.render(<ModelServicesPage registry={registry} locale="zh-CN" />)
      await vi.waitFor(() => {
        const bottom = fixture.document.querySelector('[data-runtime-section-placement="unauthenticated"]')
        expect(bottom?.textContent).toContain('Claude Code')
        expect(bottom?.textContent).toContain('DSH')
      })

      const results = fixture.document.querySelector('.cxmp-results')!
      const children = [...results.children]
      const listIdx = children.findIndex(el => el.getAttribute('data-model-services-sortable-list') === 'true')
      const unauthIdx = children.findIndex(el =>
        el.getAttribute('data-runtime-section-placement') === 'unauthenticated'
      )

      expect(listIdx).toBeGreaterThanOrEqual(0)
      expect(unauthIdx).toBeGreaterThan(listIdx)
      const sortableKeys = [...children[listIdx]!.querySelectorAll('[data-sortable-key]')].map(el =>
        el.getAttribute('data-sortable-key')
      )
      expect(sortableKeys).toEqual(['runtime:codex:acct:me@example.com', 'provider:deepseek'])
      expect(children[listIdx]?.textContent).not.toContain('Claude Code')
      expect(children[unauthIdx]?.getAttribute('data-runtime-section-placement')).toBe('unauthenticated')

      // Pure ordering helpers + localStorage persistence
      expect(
        applySavedModelServicesOrder(
          [{ orderKey: 'a' }, { orderKey: 'b' }, { orderKey: 'c' }],
          ['c', 'a'],
        ).map(i => i.orderKey),
      ).toEqual(['c', 'a', 'b'])
      expect(reorderOrderKeys(['a', 'b', 'c'], 'c', 'a', 'before')).toEqual(['c', 'a', 'b'])
      expect(reorderOrderKeys(['a', 'b', 'c'], 'a', 'c', 'after')).toEqual(['b', 'c', 'a'])
      expect(moveOrderKeyByDelta(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c'])
      expect(moveOrderKeyByDelta(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b'])
      writeSavedModelServicesOrder(fixture.dom.window, ['provider:deepseek', 'runtime:codex:acct:me@example.com'])
      expect(fixture.dom.window.localStorage.getItem(MODEL_SERVICES_ORDER_STORAGE_KEY)).toBeTruthy()
      expect(readSavedModelServicesOrder(fixture.dom.window)).toEqual([
        'provider:deepseek',
        'runtime:codex:acct:me@example.com',
      ])
      clearSavedModelServicesOrder(fixture.dom.window)
      expect(readSavedModelServicesOrder(fixture.dom.window)).toEqual([])
    } finally {
      await fixture.dispose()
    }
  })
})
