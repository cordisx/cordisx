import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  DesktopWebManagerBinding,
  DesktopWebManagerResolution,
} from '../packages/cli/src/renderer/desktop-web-manager-binding.js'
import { installStandaloneManager } from '../packages/cli/src/renderer/manager/install-standalone.js'
import { installReactCordisXManager } from '../packages/cli/src/renderer/manager/install.js'
import { HostManagerNavigationController } from '../packages/cli/src/renderer/manager/navigation-controller.js'
import { managerModel, managerSnapshot } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  BrandMark: ({ className }: { readonly className?: string }) => <span className={className} data-brand-mark="true" />,
  createBrandMarkElement: (document: Document) => document.createElement('span'),
}))

const previous = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  MessageEvent: globalThis.MessageEvent,
  KeyboardEvent: globalThis.KeyboardEvent,
  MouseEvent: globalThis.MouseEvent,
  getComputedStyle: globalThis.getComputedStyle,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => Object.assign(globalThis, previous))

function setupNewChatDesktopDom(options: { readonly withInitialQuota?: boolean } = {}) {
  const withInitialQuota = options.withInitialQuota ?? true
  const dom = new JSDOM(
    `<!doctype html><html class="electron-dark"><head></head><body>
      <aside data-app-shell-left-panel-appearance="default">
        <nav data-app-navigation-rail="true" aria-label="应用导航" class="flex flex-col items-center gap-2">
          <div class="flex flex-1 flex-col gap-2" data-testid="top-rail">
            <div><button type="button" data-sidebar-destination="builtin:home" aria-current="page">首页</button></div>
            <div><button type="button" data-sidebar-destination="builtin:automations">自动化</button></div>
            <div><button type="button" data-sidebar-destination="builtin:skills">技能</button></div>
          </div>
          <div class="relative shrink-0 w-9">
            <div class="flex items-center flex-col gap-2" data-testid="bottom-rail-footer">
              <div class="flex items-center empty:hidden flex-col gap-2" data-testid="bottom-rail-usage">${
      withInitialQuota
        ? '<button type="button" aria-label="额度" data-testid="quota-ring"><svg viewBox="0 0 28 28"><circle cx="14" cy="14" r="11"></circle></svg></button>'
        : ''
    }</div>
              <div class="flex w-full" data-testid="bottom-rail-avatar-wrap">
                <button type="button" aria-label="账户" data-testid="user-avatar"><img alt="Avatar" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" /></button>
              </div>
            </div>
          </div>
        </nav>
      </aside>
      <main data-new-chat-surface="true">
        <h1>新聊天</h1>
        <div data-codex-composer-root="" data-composer-placement="new-chat"><textarea placeholder="随便问点什么"></textarea></div>
      </main>
    </body></html>`,
    { url: 'app://-/index.html', pretendToBeVisual: true },
  )
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    MessageEvent: dom.window.MessageEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', {
    configurable: true,
    value: () => ({ length: 1 }) as DOMRectList,
  })
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    attachEvent: { configurable: true, value() {} },
    detachEvent: { configurable: true, value() {} },
    scrollIntoView: { configurable: true, value() {} },
  })
  return dom
}

async function flushEffects() {
  await act(async () => {
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

describe('Desktop bottom-left rail entry & in-app Web Manager modal', () => {
  it('relocates the CordisX trigger above 额度 (and migrates cleanly when 额度 mounts asynchronously) with zero duplicates', async () => {
    const dom = setupNewChatDesktopDom({ withInitialQuota: false })
    const { document } = dom.window
    const model = managerModel(managerSnapshot({ localization: { locale: 'zh-CN', direction: 'ltr', version: 1 } }))
    const webManager: DesktopWebManagerBinding = {
      resolve: vi.fn(async (path = '/manager/plugins') => ({
        status: 'ready',
        webOrigin: 'http://127.0.0.1:43110',
        url: `http://127.0.0.1:43110${path}`,
        path,
      })),
    }

    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installReactCordisXManager(document, model, { webManager })
      })
      await flushEffects()

      const topRail = document.querySelector<HTMLElement>('[data-testid="top-rail"]')!
      const footerStack = document.querySelector<HTMLElement>('[data-testid="bottom-rail-footer"]')!
      const usageStack = document.querySelector<HTMLElement>('[data-testid="bottom-rail-usage"]')!
      const avatarWrap = document.querySelector<HTMLElement>('[data-testid="bottom-rail-avatar-wrap"]')!

      let railItems = document.querySelectorAll<HTMLElement>('[data-cordisx-manager-rail-item]')
      expect(railItems).toHaveLength(1)
      expect(topRail.contains(railItems[0]!)).toBe(false)
      expect(railItems[0]!.dataset.cordisxRailAnchor).toBe('footer')
      expect(railItems[0]!.parentElement).toBe(footerStack)
      expect(railItems[0]!.nextElementSibling).toBe(avatarWrap)

      // Async mount of the circular 额度 ring inside bottom-rail-usage
      await act(async () => {
        usageStack.innerHTML =
          '<button type="button" aria-label="额度" data-testid="quota-ring"><svg viewBox="0 0 28 28"></svg></button>'
        await Promise.resolve()
        await new Promise(resolve => setTimeout(resolve, 0))
      })

      const quotaButton = document.querySelector<HTMLElement>('[data-testid="quota-ring"]')!
      railItems = document.querySelectorAll<HTMLElement>('[data-cordisx-manager-rail-item]')
      expect(railItems).toHaveLength(1)
      expect(document.querySelectorAll('[data-cordisx-manager-trigger]')).toHaveLength(1)
      expect(railItems[0]!.dataset.cordisxRailAnchor).toBe('quota')
      expect(railItems[0]!.parentElement).toBe(usageStack)
      expect(railItems[0]!.nextElementSibling).toBe(quotaButton)

      const trigger = document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!
      expect(trigger.getAttribute('title')).toBe('CordisX')
      expect(trigger.dataset.cordisxRailTooltip).toBe('CordisX')
    } finally {
      await act(async () => dispose?.())
      dom.window.close()
    }
  })

  it('opens the live webOrigin iframe modal on 新聊天, preserves the iframe across Escape/backdrop/close, updates on port change, and opens externally', async () => {
    const dom = setupNewChatDesktopDom({ withInitialQuota: true })
    const { document } = dom.window
    const model = managerModel(managerSnapshot({ localization: { locale: 'zh-CN', direction: 'ltr', version: 1 } }))
    const controller = new HostManagerNavigationController()

    let currentPort = 43110
    const resolveMock = vi.fn(async (path = '/manager/plugins'): Promise<DesktopWebManagerResolution> => ({
      status: 'ready',
      webOrigin: `http://127.0.0.1:${currentPort}`,
      url: `http://127.0.0.1:${currentPort}${path}`,
      path,
    }))
    const openExternalMock = vi.fn(async (path = '/manager/plugins') => ({
      opened: true,
      url: `http://127.0.0.1:${currentPort}${path}`,
    }))
    const webManager: DesktopWebManagerBinding = {
      resolve: resolveMock,
      openExternal: openExternalMock,
    }

    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installReactCordisXManager(document, model, {
          webManager,
          navigationController: controller,
        })
      })
      await flushEffects()

      const trigger = document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!
      await act(async () => trigger.click())
      await flushEffects()

      const modal = document.querySelector<HTMLElement>('[data-cordisx-web-manager-modal="true"]')!
      expect(modal).not.toBeNull()
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBe(modal)
      expect(document.querySelector('[data-cordisx-manager-pane]')).toBeNull()
      expect(modal.closest('[data-cordisx-react-manager]')?.parentElement).toBe(document.body)

      const firstIframe = document.querySelector<HTMLIFrameElement>('[data-cordisx-web-manager-iframe="true"]')!
      expect(firstIframe).not.toBeNull()
      expect(firstIframe.getAttribute('src')).toBe('http://127.0.0.1:43110/manager/plugins')
      expect(firstIframe.getAttribute('allow')).toBe('clipboard-read; clipboard-write')
      await act(async () => {
        firstIframe.dispatchEvent(new dom.window.Event('load'))
      })

      // Close via parent Escape key and verify iframe stays alive in DOM (hidden) for 0ms instant re-open
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()
      const shellAfterEscape = document.querySelector<HTMLElement>('[data-cordisx-web-manager-shell="true"]')!
      expect(shellAfterEscape.style.display).toBe('none')
      expect(document.querySelector('[data-cordisx-web-manager-iframe="true"]')).toBe(firstIframe)

      // Re-open on same port -> exact same iframe node without reload
      await act(async () => trigger.click())
      await flushEffects()
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).not.toBeNull()
      expect(document.querySelector('[data-cordisx-web-manager-iframe="true"]')).toBe(firstIframe)

      // Close via cross-frame Escape postMessage from embedded Web Manager iframe
      await act(async () => {
        dom.window.dispatchEvent(
          new dom.window.MessageEvent('message', {
            data: { type: 'cordisx:manager-escape' },
            origin: 'http://127.0.0.1:43110',
          }),
        )
      })
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()

      // Re-open and close via outside backdrop mousedown
      await act(async () => trigger.click())
      await flushEffects()
      const backdrop = document.querySelector<HTMLElement>('[data-cordisx-web-manager-modal="true"]')!
      await act(async () => {
        backdrop.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true }))
      })
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()

      // Programmatic navigation on same webOrigin posts cordisx:manager-navigate to keep-alive iframe
      const postSpy = vi.spyOn(firstIframe.contentWindow!, 'postMessage')
      await act(async () => {
        controller.openRoute({ kind: 'primary', page: 'model-services' })
      })
      await flushEffects()
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).not.toBeNull()
      expect(postSpy).toHaveBeenCalledWith(
        { type: 'cordisx:manager-navigate', address: '/manager/model-services' },
        'http://127.0.0.1:43110',
      )

      // External browser open action opens current active route
      const openExternalBtn = document.querySelector<HTMLButtonElement>(
        '[data-cordisx-web-modal-open-external="true"]',
      )!
      await act(async () => openExternalBtn.click())
      await flushEffects()
      expect(openExternalMock).toHaveBeenCalledWith('/manager/model-services')

      // Close via corner × button, simulate service restart on new port 52999, re-open -> updates iframe.src!
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-cordisx-web-modal-close="true"]')!.click()
      })
      expect(document.querySelector('[data-cordisx-manager-modal="true"]')).toBeNull()

      currentPort = 52999
      await act(async () => trigger.click())
      await flushEffects()
      const updatedIframe = document.querySelector<HTMLIFrameElement>('[data-cordisx-web-manager-iframe="true"]')!
      expect(updatedIframe.getAttribute('src')).toBe('http://127.0.0.1:52999/manager/model-services')
    } finally {
      await act(async () => dispose?.())
      dom.window.close()
    }
  })

  it('renders an inline fallback with direct URL, 重试, and 在浏览器中打开 when webOrigin is unreachable, then recovers on retry', async () => {
    const dom = setupNewChatDesktopDom({ withInitialQuota: true })
    const { document } = dom.window
    const model = managerModel(managerSnapshot({ localization: { locale: 'zh-CN', direction: 'ltr', version: 1 } }))

    let reachable = false
    const webManager: DesktopWebManagerBinding = {
      resolve: vi.fn(async (path = '/manager/plugins'): Promise<DesktopWebManagerResolution> =>
        reachable
          ? {
            status: 'ready',
            webOrigin: 'http://127.0.0.1:43110',
            url: `http://127.0.0.1:43110${path}`,
            path,
          }
          : {
            status: 'unavailable',
            path,
            reason: 'connect ECONNREFUSED 127.0.0.1:43110',
            webOrigin: 'http://127.0.0.1:43110',
          }
      ),
      openExternal: vi.fn(async (path = '/manager/plugins') => ({
        opened: true,
        url: `http://127.0.0.1:43110${path}`,
      })),
    }

    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installReactCordisXManager(document, model, { webManager })
      })
      await flushEffects()

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-cordisx-manager-trigger]')!.click()
      })
      await flushEffects()

      const fallback = document.querySelector<HTMLElement>('[data-cordisx-web-modal-fallback="true"]')!
      expect(fallback).not.toBeNull()
      expect(fallback.textContent).toContain('http://127.0.0.1:43110/manager/plugins')
      expect(fallback.textContent).toContain('cordisx status')

      reachable = true
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-cordisx-web-modal-retry="true"]')!.click()
      })
      await flushEffects()

      expect(document.querySelector('[data-cordisx-web-modal-fallback="true"]')).toBeNull()
      expect(
        document.querySelector<HTMLIFrameElement>('[data-cordisx-web-manager-iframe="true"]')?.getAttribute('src'),
      ).toBe('http://127.0.0.1:43110/manager/plugins')
    } finally {
      await act(async () => dispose?.())
      dom.window.close()
    }
  })

  it('bridges Escape and cordisx:manager-navigate inside an embedded standalone Web Manager frame', async () => {
    const childDom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
      url: 'http://127.0.0.1:43110/manager/plugins',
      pretendToBeVisual: true,
    })
    const parentPostMessage = vi.fn()
    const fakeParent = { postMessage: parentPostMessage } as unknown as Window
    Object.defineProperty(childDom.window, 'parent', {
      configurable: true,
      value: fakeParent,
    })
    Object.assign(globalThis, {
      window: childDom.window,
      document: childDom.window.document,
      HTMLElement: childDom.window.HTMLElement,
      Element: childDom.window.Element,
      Node: childDom.window.Node,
      MutationObserver: childDom.window.MutationObserver,
      MessageEvent: childDom.window.MessageEvent,
      KeyboardEvent: childDom.window.KeyboardEvent,
      getComputedStyle: childDom.window.getComputedStyle.bind(childDom.window),
      requestAnimationFrame: childDom.window.requestAnimationFrame.bind(childDom.window),
      cancelAnimationFrame: childDom.window.cancelAnimationFrame.bind(childDom.window),
      IS_REACT_ACT_ENVIRONMENT: true,
    })
    Object.defineProperties(childDom.window.HTMLElement.prototype, {
      attachEvent: { configurable: true, value() {} },
      detachEvent: { configurable: true, value() {} },
      scrollIntoView: { configurable: true, value() {} },
    })

    const controller = new HostManagerNavigationController()
    const model = managerModel()
    let dispose: (() => void) | undefined
    try {
      await act(async () => {
        dispose = installStandaloneManager(childDom.window.document, model, {
          navigationController: controller,
        })
      })

      await act(async () => {
        childDom.window.dispatchEvent(new childDom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      expect(parentPostMessage).toHaveBeenCalledWith({ type: 'cordisx:manager-escape' }, '*')

      const openRouteSpy = vi.spyOn(controller, 'openRoute')
      await act(async () => {
        childDom.window.dispatchEvent(
          new childDom.window.MessageEvent('message', {
            data: { type: 'cordisx:manager-navigate', address: '/manager/notification-rules' },
            source: fakeParent,
          }),
        )
      })
      expect(openRouteSpy).toHaveBeenCalledWith({ kind: 'notification-rules' })
      expect(childDom.window.location.pathname).toBe('/manager/notification-rules')
    } finally {
      await act(async () => dispose?.())
      childDom.window.close()
    }
  })

  it('matches native bottom-left rail button styling and keeps modal clear of macOS traffic lights', async () => {
    const { readFile } = await import('node:fs/promises')
    const [navCss, modalCss] = await Promise.all([
      readFile('packages/cli/src/renderer/manager/manager-navigation.css', 'utf8'),
      readFile('packages/cli/src/renderer/manager/desktop-web-manager-modal.css', 'utf8'),
    ])
    expect(navCss).toMatch(/\[data-cordisx-manager-rail-item\] \.cxr-trigger \{[^}]*border-radius: 8px;/s)
    expect(navCss).toMatch(/\[data-cordisx-manager-rail-item\] \.cxr-trigger \{[^}]*background: transparent;/s)
    expect(navCss).toMatch(/\[data-cordisx-manager-rail-item\] \.cxr-trigger \{[^}]*opacity: 1;/s)
    expect(navCss).toMatch(
      /\[data-cordisx-manager-rail-item\] \.cxr-trigger > \.cxr-trigger-mark \{[^}]*width: 28px;[^}]*height: 28px;/s,
    )
    expect(modalCss).toMatch(/\.cxr-web-modal-backdrop \{[^}]*padding: 52px 24px 24px;/s)
    expect(modalCss).toMatch(
      /\.cxr-web-modal-dialog \{[^}]*height: min\(900px, calc\(100vh - 76px\)\);[^}]*max-height: calc\(100vh - 76px\);/s,
    )
  })
})
