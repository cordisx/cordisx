import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'
import { AccountsPage } from '../packages/cli/src/renderer/manager/pages/AccountsPage.js'

describe('AccountsPage active anonymous shares icon buttons', () => {
  it('renders copy and revoke icon buttons, copies via plain-HTTP fallback, disables legacy copy, and revokes', async () => {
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

    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/auth/settings') {
        return new Response(
          JSON.stringify({
            webAccess: { enabled: true, bindHost: '0.0.0.0', port: 19646 },
            providers: [],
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

    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      Node: dom.window.Node,
      MutationObserver: dom.window.MutationObserver,
      fetch: fetchMock,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: undefined },
    })

    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(<AccountsPage locale="zh-CN" />)
      })
      await act(async () => {
        await Promise.resolve()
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
