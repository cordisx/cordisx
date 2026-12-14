import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'

describe('AccountsPage unified SchemaForm & active anonymous shares icon buttons', () => {
  it('renders webAccess/provider via SchemaForm, renders share icon buttons, copies via fallback, and revokes', async () => {
    const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
      url: 'http://10.37.51.228:19646/manager/accounts',
    })
    const keys = [
      'window',
      'document',
      'navigator',
      'HTMLElement',
      'Element',
      'Node',
      'MutationObserver',
      'getComputedStyle',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'fetch',
      'IS_REACT_ACT_ENVIRONMENT',
    ] as const
    const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))

    let copiedText = ''
    const execCommand = vi.fn((command: string) => {
      if (command === 'copy') {
        const active = dom.window.document.activeElement as HTMLTextAreaElement | null
        copiedText = active?.value ?? ''
        return true
      }
      return false
    })
    Object.defineProperty(dom.window.document, 'execCommand', {
      configurable: true,
      value: execCommand,
    })

    const savedPayloads: unknown[] = []
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/auth/settings' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body ?? '{}'))
        savedPayloads.push(parsed)
        return new Response(
          JSON.stringify({
            webAccess: parsed.webAccess,
            providers: [
              {
                id: 'feishu',
                label: '飞书',
                labelEn: 'Feishu',
                kind: 'oauth2',
                enabled: Boolean(parsed.providers?.feishu?.enabled),
                configured: true,
                callbackUrl: 'http://10.37.51.228:19646/api/auth/providers/feishu/callback',
                fields: [
                  { key: 'useChannelFeishuApp', label: '复用已配置的飞书渠道应用', type: 'boolean' },
                  { key: 'appId', label: '自定义 App ID', type: 'string', placeholder: 'cli_xxxxxxxx' },
                ],
                config: parsed.providers?.feishu ?? { enabled: false },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (input === '/api/auth/settings') {
        return new Response(
          JSON.stringify({
            webAccess: { enabled: true, bindHost: '0.0.0.0', port: 19646, publicOrigin: 'http://10.37.51.228:19646' },
            providers: [
              {
                id: 'feishu',
                label: '飞书',
                labelEn: 'Feishu',
                kind: 'oauth2',
                enabled: true,
                configured: true,
                callbackUrl: 'http://10.37.51.228:19646/api/auth/providers/feishu/callback',
                fields: [
                  { key: 'useChannelFeishuApp', label: '复用已配置的飞书渠道应用', type: 'boolean' },
                  { key: 'appId', label: '自定义 App ID', type: 'string', placeholder: 'cli_xxxxxxxx' },
                ],
                config: { enabled: true, useChannelFeishuApp: true, appId: '' },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (input === '/api/accounts') {
        return new Response(JSON.stringify({ accounts: [] }), { status: 200 })
      }
      if (input === '/api/shares') {
        return new Response(
          JSON.stringify({
            shares: [
              {
                shareId: 'share_active_1234567890',
                providerId: 'codex',
                remoteSessionId: 'sess-1',
                title: 'Active Share',
                createdAt: '2026-12-14T10:00:00Z',
                expiresAt: null,
                revokedAt: null,
                allowLiveStream: true,
                createdByAccountId: 'local-owner',
                url: 'http://10.37.51.228:19646/s/token_active_123456789012345678901234567890',
                jsonUrl: 'http://10.37.51.228:19646/s/token_active_123456789012345678901234567890.json',
              },
              {
                shareId: 'share_legacy_1234567890',
                providerId: 'codex',
                remoteSessionId: 'sess-2',
                title: 'Legacy Share',
                createdAt: '2026-12-14T09:00:00Z',
                expiresAt: null,
                revokedAt: null,
                allowLiveStream: false,
                createdByAccountId: 'local-owner',
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (input === '/api/shares/share_active_1234567890' && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ revoked: true, shareId: 'share_active_1234567890' }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const raf = (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(Date.now()), 0)
    const caf = (id: number) => dom.window.clearTimeout(id)
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      MutationObserver: dom.window.MutationObserver,
      getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
      requestAnimationFrame: raf,
      cancelAnimationFrame: caf,
      fetch: fetchMock,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: undefined, userAgent: dom.window.navigator.userAgent },
    })

    const { AccountsPage } = await import('../packages/cli/src/renderer/manager/pages/AccountsPage.js')
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<AccountsPage locale="zh-CN" />)
      })
      await act(async () => {
        await Promise.resolve()
      })

      // Unified SchemaForm renders webAccess & Feishu provider groups with read-only copyable callbackUrl and footer
      expect(container.querySelector('[data-schema-form-group="web-access"] .cxf-form-grid')).not.toBeNull()
      expect(container.querySelector('[data-schema-form-group="provider-feishu"] .cxf-form-grid')).not.toBeNull()
      const callbackRow = container.querySelector('[data-config-path="providers.feishu.__callbackUrl"]')!
      expect(callbackRow).not.toBeNull()
      const callbackCopyBtn = callbackRow.querySelector<HTMLButtonElement>('.cxf-copyable-input-btn')!
      expect(callbackCopyBtn).not.toBeNull()
      await act(async () => {
        callbackCopyBtn.click()
        await Promise.resolve()
      })
      expect(copiedText).toBe('http://10.37.51.228:19646/api/auth/providers/feishu/callback')

      const submitBtn = container.querySelector<HTMLButtonElement>('[data-schema-form-submit="true"]')!
      const resetBtn = container.querySelector<HTMLButtonElement>('[data-schema-form-reset="true"]')!
      expect(submitBtn.disabled).toBe(true)
      expect(resetBtn.disabled).toBe(true)

      // Toggle webAccess.enabled -> footer becomes dirty and saves cleanly without leaking __callbackUrl
      const enabledToggle = container.querySelector<HTMLElement>('[data-config-path="webAccess.enabled"] .t-switch')!
      await act(async () => {
        enabledToggle.click()
      })
      expect(submitBtn.disabled).toBe(false)
      expect(resetBtn.disabled).toBe(false)
      await act(async () => {
        submitBtn.click()
        await Promise.resolve()
      })
      expect(savedPayloads).toHaveLength(1)
      expect(savedPayloads[0]).toEqual({
        webAccess: { enabled: false, bindHost: '0.0.0.0', port: 19646, publicOrigin: 'http://10.37.51.228:19646' },
        providers: { feishu: { enabled: true, useChannelFeishuApp: true, appId: '' } },
      })

      const activeCopyBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-copy-btn="share_active_1234567890"]',
      )!
      const activeJsonBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-copy-json-btn="share_active_1234567890"]',
      )!
      const activeRevokeBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-revoke-btn="share_active_1234567890"]',
      )!
      const legacyCopyBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-copy-btn="share_legacy_1234567890"]',
      )!
      const legacyJsonBtn = container.querySelector<HTMLButtonElement>(
        '[data-share-copy-json-btn="share_legacy_1234567890"]',
      )!

      expect(activeCopyBtn).not.toBeNull()
      expect(activeCopyBtn.disabled).toBe(false)
      expect(activeCopyBtn.getAttribute('aria-label')).toBe('复制分享链接')
      expect(activeJsonBtn).not.toBeNull()
      expect(activeJsonBtn.disabled).toBe(false)
      expect(activeJsonBtn.getAttribute('aria-label')).toBe('复制 JSON 链接')
      expect(activeRevokeBtn.getAttribute('aria-label')).toBe('撤销分享链接')
      expect(activeRevokeBtn.textContent?.trim()).toBe('')

      expect(legacyCopyBtn).not.toBeNull()
      expect(legacyCopyBtn.disabled).toBe(true)
      expect(legacyJsonBtn).not.toBeNull()
      expect(legacyJsonBtn.disabled).toBe(true)

      await act(async () => {
        activeCopyBtn.click()
        await Promise.resolve()
      })
      expect(execCommand).toHaveBeenCalledWith('copy')
      expect(copiedText).toBe('http://10.37.51.228:19646/s/token_active_123456789012345678901234567890')
      expect(activeCopyBtn.dataset.copied).toBe('true')

      await act(async () => {
        activeJsonBtn.click()
        await Promise.resolve()
      })
      expect(copiedText).toBe('http://10.37.51.228:19646/s/token_active_123456789012345678901234567890.json')
      expect(activeJsonBtn.dataset.copied).toBe('true')

      await act(async () => {
        activeRevokeBtn.click()
        await Promise.resolve()
      })
      expect(container.querySelector('[data-share-id="share_active_1234567890"]')).toBeNull()
      expect(container.querySelector('[data-share-id="share_legacy_1234567890"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, key)
        else Object.defineProperty(globalThis, key, descriptor)
      }
      dom.window.close()
    }
  })
})
