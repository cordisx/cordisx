import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStandaloneStartup } from '../packages/cli/src/independent-manager/standalone-startup.js'
import { cordisXSharedModuleSource } from '../packages/cli/src/launcher/react-virtual-modules.js'
import { BrandLoaderMark, LoadingState } from '../packages/cli/src/renderer/host-ui/BrandLoader.js'
import { EmptyState } from '../packages/cli/src/renderer/host-ui/EmptyState.js'
import { ManagerPageSuspense } from '../packages/cli/src/renderer/manager/lazy-pages-registry.js'
import { REACT_MANAGER_STYLES } from '../packages/cli/src/renderer/manager/styles.js'
import { installSharedReactRuntime, SHARED_REACT_STYLES } from '../packages/cli/src/renderer/react-runtime.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  BrandMark: () => <span />,
  createBrandMarkElement: (document: Document) => document.createElement('span'),
}))

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const savedGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLElement: globalThis.HTMLElement,
  Element: globalThis.Element,
  Node: globalThis.Node,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => {
  globalThis.__cordisxSharedReactRuntime?.dispose()
  Object.assign(globalThis, savedGlobals)
})

function attachDom(html = '<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>'): JSDOM {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:4310/' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

describe('CordisX branded loading screen and LoadingState primitive', () => {
  it('renders interlocking three-ring geometry across variants, sizes, and delayed anti-flicker reveal', async () => {
    const dom = attachDom()
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          <div>
            <LoadingState variant="fullscreen" label="正在启动…" description="请稍候" />
            <LoadingState variant="page" delayed label="正在加载页面…" />
            <LoadingState variant="panel" label="正在加载…" />
            <LoadingState variant="inline" label="读取中" description="ignored in inline" />
            <BrandLoaderMark size="lg" />
          </div>,
        )
      })
      const states = [...container.querySelectorAll<HTMLElement>('.cxh-loading-state')]
      expect(states).toHaveLength(4)

      expect(states[0]?.dataset.loadingVariant).toBe('fullscreen')
      expect(states[0]?.dataset.loadingSize).toBe('lg')
      expect(states[0]?.dataset.loadingDelayed).toBeUndefined()
      expect(states[0]?.getAttribute('role')).toBe('status')
      expect(states[0]?.getAttribute('aria-busy')).toBe('true')
      expect(states[0]?.getAttribute('aria-label')).toBe('正在启动…')
      expect(states[0]?.querySelector('.cxh-loading-state-description')?.textContent).toBe('请稍候')

      expect(states[1]?.dataset.loadingVariant).toBe('page')
      expect(states[1]?.dataset.loadingSize).toBe('lg')
      expect(states[1]?.dataset.loadingDelayed).toBe('true')

      expect(states[2]?.dataset.loadingVariant).toBe('panel')
      expect(states[2]?.dataset.loadingSize).toBe('md')

      expect(states[3]?.dataset.loadingVariant).toBe('inline')
      expect(states[3]?.dataset.loadingSize).toBe('sm')
      expect(states[3]?.querySelector('.cxh-loading-state-description')).toBeNull()

      const svg = states[0]?.querySelector('svg.cxh-brand-loader-svg')
      expect(svg?.getAttribute('viewBox')).toBe('0 0 100 100')
      expect(svg?.querySelectorAll('circle.cxh-brand-loader-outer')).toHaveLength(1)
      expect(svg?.querySelectorAll('path.cxh-brand-loader-arc-back')).toHaveLength(2)
      expect(svg?.querySelectorAll('path.cxh-brand-loader-arc-front')).toHaveLength(2)
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('exposes LoadingState through SharedReactRuntime.ui and cordisx/ui with Host-owned light/dark and reduced-motion CSS', () => {
    const dom = attachDom()
    try {
      const uiModule = cordisXSharedModuleSource('cordisx/ui')
      expect(uiModule).toContain('export const LoadingState = runtime.ui.LoadingState;')

      const runtime = installSharedReactRuntime(dom.window.document)
      expect(typeof runtime.ui.LoadingState).toBe('function')
      expect(SHARED_REACT_STYLES).toContain('.cxh-brand-loader')
      expect(SHARED_REACT_STYLES).toContain('.cxh-loading-state')
      expect(SHARED_REACT_STYLES).toContain('grid-column: 1 / -1')
      expect(SHARED_REACT_STYLES).toContain('[data-cordisx-app-theme="light"] .cxh-brand-loader')
      expect(SHARED_REACT_STYLES).toContain('@media (prefers-reduced-motion: reduce)')
      expect(REACT_MANAGER_STYLES).toContain('.cxh-brand-loader')
      expect(REACT_MANAGER_STYLES).toContain(
        '.cxr-browse-results:has(> :is([data-empty-presentation="hero"], .cxh-loading-state))',
      )
    } finally {
      globalThis.__cordisxSharedReactRuntime?.dispose()
      dom.window.close()
    }
  })

  it('upgrades EmptyState(state="loading") and ManagerPageSuspense to the branded animated loader', async () => {
    const dom = attachDom()
    const container = dom.window.document.getElementById('root')!
    const root = createRoot(container)
    const PendingPage = lazy(() => new Promise<{ default: () => React.ReactElement }>(() => {}))
    try {
      await act(async () => {
        root.render(
          <div>
            <EmptyState
              icon="plugins"
              family="plugins"
              state="loading"
              title="正在加载插件…"
              action={{ label: '重试', onClick: () => {} }}
            />
            <ManagerPageSuspense locale="zh-CN">
              <PendingPage />
            </ManagerPageSuspense>
          </div>,
        )
      })
      const empty = container.querySelector('[data-empty-state="loading"]')
      expect(empty).not.toBeNull()
      expect(empty?.querySelector('.cxh-brand-loader[data-loader-size="lg"]')).not.toBeNull()
      expect(empty?.querySelector('.cxh-empty-illustration')).toBeNull()
      expect(empty?.querySelector('button')).toBeNull()

      const suspenseFallback = container.querySelector<HTMLElement>('[data-manager-page-loading="true"]')
      expect(suspenseFallback).not.toBeNull()
      expect(suspenseFallback?.classList.contains('cxh-loading-state')).toBe(true)
      expect(suspenseFallback?.dataset.loadingVariant).toBe('page')
      expect(suspenseFallback?.dataset.loadingDelayed).toBe('true')
      expect(suspenseFallback?.querySelector('.cxh-brand-loader')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('ships a compact CSP-safe inline boot splash in manager-standalone.html and removes it on startup handoff', async () => {
    const html = await readFile(
      path.join(projectRoot, 'packages/cli/assets/manager/manager-standalone.html'),
      'utf8',
    )
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(3_600)
    expect(html).toContain('id="cordisx-boot-splash"')
    expect(html).toContain('prefers-color-scheme: dark')
    expect(html).toContain('prefers-reduced-motion')
    expect(html).not.toMatch(/<script(?:\s[^>]*)?>[\s\S]+?<\/script>/iu)
    expect(html).not.toMatch(/\sstyle="/iu)

    const dom = attachDom(html)
    let startup: ReturnType<typeof createStandaloneStartup> | undefined
    try {
      expect(dom.window.document.getElementById('cordisx-boot-splash')).not.toBeNull()
      await act(async () => {
        startup = createStandaloneStartup(dom.window.document)
      })
      expect(dom.window.document.getElementById('cordisx-boot-splash')).toBeNull()
      expect(dom.window.document.querySelector('[data-manager-starting] .cxh-brand-loader')).not.toBeNull()
    } finally {
      await act(async () => startup?.dispose())
      dom.window.close()
    }
  })
})
