import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AccountMenu, type AuthMeResponse } from '../packages/cli/src/renderer/manager/components/AccountMenu.js'

vi.mock('../packages/cli/src/renderer/host-ui/HostIcon.js', () => ({
  HostIcon: ({ token, surfaceToken }: { readonly token: string; readonly surfaceToken?: string }) => (
    <span data-host-icon-key={token} {...(surfaceToken ? { 'data-host-icon': surfaceToken } : {})} />
  ),
}))

const globals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}
afterEach(() => Object.assign(globalThis, globals))

function setupDom(meResponse: AuthMeResponse) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://example.test/',
  })
  const fetchMock = vi.fn(async (input: string) => {
    if (input === '/api/auth/me') {
      return { ok: true, json: async () => meResponse }
    }
    return { ok: true, json: async () => ({ ok: true }) }
  })
  Object.defineProperty(dom.window, 'fetch', { value: fetchMock, configurable: true })
  Object.defineProperty(dom.window, '__cordisxSessionPrincipalV1', {
    value: meResponse.principal,
    configurable: true,
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return { dom, fetchMock }
}

it('renders avatar, provider badge, and portal menu for signed-in multi-account user', async () => {
  const me: AuthMeResponse = {
    principal: {
      mode: 'owner',
      canManageShares: true,
      account: {
        accountId: 'acc_alice_123456',
        role: 'admin',
        displayName: '奉自利',
        avatarUrl: 'https://example.test/avatar.png',
      },
    },
    isLoopback: false,
    activeAccount: {
      accountId: 'acc_alice_123456',
      displayName: '奉自利',
      avatarUrl: 'https://example.test/avatar.png',
      role: 'admin',
      providerId: 'feishu',
      providerLabel: '飞书',
      providerIcon: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      subject: 'ou_alice',
      active: true,
    },
    accounts: [
      {
        accountId: 'acc_alice_123456',
        displayName: '奉自利',
        avatarUrl: 'https://example.test/avatar.png',
        role: 'admin',
        providerId: 'feishu',
        providerLabel: '飞书',
        providerIcon: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        subject: 'ou_alice',
        active: true,
      },
      {
        accountId: 'acc_bob_12345678',
        displayName: 'Bob',
        role: 'member',
        providerId: 'feishu',
        providerLabel: '飞书',
        providerIcon: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        subject: 'ou_bob',
        active: false,
      },
    ],
    enabledProviders: [{ id: 'feishu', displayName: '飞书', kind: 'oauth2' }],
    canLogout: true,
  }
  const { dom, fetchMock } = setupDom(me)
  const onNavigateAccounts = vi.fn()
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => {
      root.render(
        <AccountMenu
          compact={false}
          surface="standalone"
          zh={true}
          railExpanded={false}
          onNavigateAccounts={onNavigateAccounts}
        />,
      )
    })
    await vi.waitFor(() => {
      const btn = dom.window.document.querySelector('[data-standalone-account-trigger="true"]')
      expect(btn?.getAttribute('title')).toBe('奉自利 · 飞书')
    })
    const trigger = dom.window.document.querySelector<HTMLButtonElement>('[data-standalone-account-trigger="true"]')!
    expect(trigger.querySelector<HTMLImageElement>('.cxr-account-avatar-img')?.getAttribute('src')).toBe(
      'https://example.test/avatar.png',
    )
    expect(trigger.querySelector<HTMLImageElement>('.cxr-account-platform-badge-img')?.getAttribute('src')).toBe(
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    )

    // Open portal menu (popover chunk loads lazily on first click)
    await act(async () => {
      trigger.click()
    })
    await vi.waitFor(() => {
      expect(dom.window.document.body.querySelector('[data-account-menu-popover="true"]')).not.toBeNull()
    })
    const popover = dom.window.document.body.querySelector('[data-account-menu-popover="true"]')
    expect(popover).not.toBeNull()
    expect(popover?.textContent).toContain('奉自利')
    expect(popover?.textContent).toContain('管理员')
    expect(popover?.textContent).toContain('飞书')
    expect(popover?.textContent).toContain('切换账号')
    expect(popover?.textContent).toContain('Bob')
    expect(popover?.textContent).toContain('添加账号')
    expect(popover?.textContent).toContain('账号管理')
    expect(popover?.textContent).toContain('退出登录')

    // Click manage accounts
    await act(async () => {
      popover!.querySelector<HTMLButtonElement>('[data-account-menu-manage="true"]')!.click()
    })
    expect(onNavigateAccounts).toHaveBeenCalledTimes(1)

    // Reopen and switch to Bob
    await act(async () => {
      trigger.click()
    })
    const popover2 = dom.window.document.body.querySelector('[data-account-menu-popover="true"]')!
    await act(async () => {
      popover2.querySelector<HTMLButtonElement>('[data-account-switch-target="acc_bob_12345678"]')!.click()
    })
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/switch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ accountId: 'acc_bob_12345678' }),
      }),
    )
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('hides AccountMenu completely in guest-readonly mode', async () => {
  const me: AuthMeResponse = {
    principal: { mode: 'guest-readonly', canManageShares: false, shareId: 'sh_1' },
    activeAccount: null,
    accounts: [],
    enabledProviders: [],
    canLogout: false,
  }
  const { dom } = setupDom(me)
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => {
      root.render(
        <AccountMenu
          compact={false}
          surface="standalone"
          zh={true}
          railExpanded={false}
          onNavigateAccounts={vi.fn()}
        />,
      )
    })
    expect(dom.window.document.querySelector('[data-standalone-account-trigger="true"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
