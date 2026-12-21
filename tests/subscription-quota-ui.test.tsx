import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QuotaSnapshot, RuntimeProfileSummary } from '../packages/cli/src/quota/types.js'
import { SubscriptionQuotaAction } from '../packages/cli/src/renderer/manager/components/SubscriptionQuotaAction.js'
import { ProviderQuotaCard } from '../packages/cli/src/renderer/manager/pages/model-catalog/ProviderQuotaCard.js'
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
      id: 'runtime:codex:default',
      kind: 'runtime-subscription',
      runtime: 'codex',
      profileId: 'default',
      displayName: 'Codex (Default)',
      accountLabel: 'dev@example.com',
      planLabel: 'plus',
      status: 'warning',
      windows: [{ id: 'primary-5h', label: '5h', usedPercent: 90, remainingPercent: 10 }],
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

describe('SubscriptionQuotaAction', () => {
  it('opens popover, loads quotas, refreshes, shows warning dot, navigates, and dismisses with Escape', async () => {
    const dom = setupDom()
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify(sampleSnapshot), { status: 200, headers: { 'content-type': 'application/json' } })
    )
    Object.defineProperty(dom.window, 'fetch', { value: fetchSpy, configurable: true })

    const onNavigateManage = vi.fn()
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
        />,
      )
    })

    const trigger = dom.window.document.querySelector<HTMLButtonElement>('[data-standalone-quota-trigger="true"]')!
    await act(async () => trigger.click())
    await vi.waitFor(() =>
      expect(dom.window.document.querySelector('[data-quota-entry-id="runtime:codex:default"]')).not.toBeNull()
    )

    expect(dom.window.document.querySelector('.cxr-quota-dot')?.getAttribute('data-level')).toBe('warning')
    expect(dom.window.document.body.textContent).toContain('运行时订阅')
    expect(dom.window.document.body.textContent).toContain('模型服务余额')
    expect(dom.window.document.body.textContent).toContain('¥66.50')

    const refreshBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-quota-refresh="true"]')!
    await act(async () => refreshBtn.click())
    expect(fetchSpy).toHaveBeenCalledWith('/api/quotas?refresh=1', { credentials: 'same-origin' })

    // Escape closes popover
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(dom.window.document.querySelector('[data-quota-popover="true"]')).toBeNull()

    // Reopen and navigate
    await act(async () => trigger.click())
    await vi.waitFor(() => expect(dom.window.document.querySelector('[data-quota-manage-link="true"]')).not.toBeNull())
    const manageBtn = dom.window.document.querySelector<HTMLButtonElement>('[data-quota-manage-link="true"]')!
    await act(async () => manageBtn.click())
    expect(onNavigateManage).toHaveBeenCalledTimes(1)

    await act(async () => root.unmount())
  })
})

describe('ProviderQuotaCard', () => {
  it('renders live balance for DeepSeek and console link fallback for OpenCode Go', async () => {
    const dom = setupDom()
    const fetchSpy = vi.fn(async (url: string) => {
      if (url.includes('opencode-go')) {
        return new Response(
          JSON.stringify({
            id: 'provider:opencode-go',
            kind: 'model-service',
            providerId: 'opencode-go',
            displayName: 'OpenCode Go',
            status: 'unsupported',
            windows: [],
            fetchedAt: '2026-12-22T05:00:00Z',
            source: 'config',
            dashboardUrl: 'https://opencode.ai',
            errorMessage: 'OpenCode Go 未公开 REST 余额接口，可在控制台查看',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify(sampleSnapshot.entries[1]), {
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
    expect(opencodeCard.textContent).toContain('OpenCode Go 未公开 REST 余额接口')
    expect(opencodeCard.querySelector('[data-provider-quota-console-link="true"]')?.getAttribute('href')).toBe(
      'https://opencode.ai',
    )

    await act(async () => root.unmount())
  })
})

describe('RuntimeSubscriptionsSection', () => {
  it('renders profiles with quota bars, allows registering a new profile, and displays login URL/code', async () => {
    const fixture = reactManagerFixture()
    try {
      const profiles: RuntimeProfileSummary[] = [
        {
          runtime: 'codex',
          id: 'default',
          displayName: 'Default',
          dataMode: 'shared',
          isDefault: true,
          authStatus: 'authenticated',
          accountLabel: 'main@example.com',
          planLabel: 'plus',
          quota: sampleSnapshot.entries[0],
        },
      ]
      const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/runtime-profiles' && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { id: string; displayName: string; dataMode: 'host-isolated' }
          const added: RuntimeProfileSummary = {
            runtime: 'codex',
            id: body.id,
            displayName: body.displayName,
            dataMode: body.dataMode,
            isDefault: false,
            authStatus: 'unauthenticated',
          }
          profiles.push(added)
          return new Response(JSON.stringify({ profile: added }), { status: 201 })
        }
        if (url === '/api/runtime-profiles/codex/work/login' && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              job: {
                runtime: 'codex',
                profileId: 'work',
                state: 'awaiting-user',
                verificationUrl: 'https://auth.openai.com/codex/device',
                userCode: 'WXYZ-5678',
                startedAt: '2026-12-22T05:00:00Z',
                updatedAt: '2026-12-22T05:00:01Z',
              },
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ profiles }), { status: 200 })
      })
      Object.defineProperty(fixture.dom.window, 'fetch', { value: fetchSpy, configurable: true })

      await fixture.render(<RuntimeSubscriptionsSection locale="zh-CN" />)
      await vi.waitFor(() =>
        expect(fixture.document.querySelector('[data-runtime-profile-card="codex:default"]')).not.toBeNull()
      )
      expect(fixture.document.body.textContent).toContain('main@example.com')

      await fixture.click('[data-register-profile-toggle="true"]')
      await fixture.type('input[placeholder*="工作账号"]', 'Work')
      await fixture.type('input[placeholder="work"]', 'work')
      await fixture.click('[data-profile-create-submit="true"]')

      await vi.waitFor(() =>
        expect(fixture.document.querySelector('[data-runtime-profile-card="codex:work"]')).not.toBeNull()
      )

      await fixture.click('[data-profile-login="codex:work"]')
      await vi.waitFor(() => expect(fixture.document.body.textContent).toContain('WXYZ-5678'))
      expect(fixture.document.body.textContent).toContain('https://auth.openai.com/codex/device')
    } finally {
      await fixture.dispose()
    }
  })
})
