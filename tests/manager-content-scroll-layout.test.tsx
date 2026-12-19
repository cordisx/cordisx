import React from 'react'
import { readFileSync } from 'node:fs'
import * as csstree from 'css-tree'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { managerModel, managerSnapshot, reactManagerFixture } from './helpers/react-manager.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  BrandMark: () => <span data-mock-brand="true" />,
  createBrandMarkElement: (doc: Document) => doc.createElement('span'),
}))

function createMarketplaceStub() {
  return {
    snapshot: () => ({ sources: [], plugins: [], loading: false }),
    subscribe: () => () => {},
    refresh: async () => {},
  }
}

function createFetchStub() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/api/pane-observability/config')) {
      return new Response(
        JSON.stringify({
          namespace: 'host.pane-observability',
          schemaVersion: 1,
          values: {},
          effective: {},
          layers: {},
          locks: {},
          canEditPlatform: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/pane-observability/events') || url.includes('/api/pane-observability/recordings')) {
      return new Response(JSON.stringify({ events: [], recordings: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/api/config/')) {
      return new Response(
        JSON.stringify({
          values: {},
          effective: {},
          layers: {},
          locks: {},
          canEditPlatform: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
}

function collectCssRules(
  css: string,
): ReadonlyArray<{ readonly selector: string; readonly declarations: Map<string, string> }> {
  const ast = csstree.parse(css)
  const rules: Array<{ readonly selector: string; readonly declarations: Map<string, string> }> = []
  csstree.walk(ast, {
    visit: 'Rule',
    enter(node) {
      const selector = csstree.generate(node.prelude).replace(/\s+/gu, ' ').trim()
      const declarations = new Map<string, string>()
      csstree.walk(node.block, {
        visit: 'Declaration',
        enter(decl) {
          declarations.set(decl.property, csstree.generate(decl.value).trim())
        },
      })
      rules.push({ selector, declarations })
    },
  })
  return rules
}

describe('Web Manager scroll-container layout and keepalive CSS contracts', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('renders /manager/pane-observability and /manager/model-services/defaults with data-content-layout="document" while keeping fill-scroll form routes as "form"', async () => {
    const fetchStub = createFetchStub()
    globalThis.fetch = fetchStub as unknown as typeof globalThis.fetch
    const { ManagerApp } = await import('../packages/cli/src/renderer/manager/ManagerApp.js')

    for (
      const [pathname, expectedLayout, pageSelector] of [
        ['/manager/pane-observability', 'document', '[data-pane-observability-page="true"]'],
        ['/manager/model-services/defaults', 'document', '[data-model-defaults-page="true"]'],
        ['/manager/model-connection-create', 'form', '[data-model-connection-create]'],
      ] as const
    ) {
      const fixture = reactManagerFixture()
      fixture.dom.reconfigure({ url: `https://codex.local${pathname}` })
      const triggerSeat = fixture.document.createElement('div')
      fixture.document.body.append(triggerSeat)
      const state = managerSnapshot({
        localization: { locale: 'zh-CN', direction: 'ltr', version: 1 },
      })
      const model = managerModel(state)
      const marketplace = createMarketplaceStub() as unknown as Parameters<typeof ManagerApp>[0]['marketplace']
      try {
        await fixture.render(
          <ManagerApp
            model={model}
            marketplace={marketplace}
            triggerSeat={triggerSeat}
            presentationMode="standalone"
          />,
        )
        const content = fixture.element('.cxr-content')
        expect(fixture.document.querySelector(pageSelector), pathname).not.toBeNull()
        expect(content.getAttribute('data-content-layout'), pathname).toBe(expectedLayout)
      } finally {
        await fixture.dispose()
      }
    }
  })

  it('guards data-content-layout="form" overflow:hidden behind :has(fill-scroll form) and matches active keepalive-wrapped .cxr-manager-content-page rules', () => {
    const contentCss = readFileSync(
      new URL('../packages/cli/src/renderer/manager/manager-content.css', import.meta.url),
      'utf8',
    )
    const rules = collectCssRules(contentCss)

    const baseContent = rules.find(rule => rule.selector === '.cxr-content')
    expect(baseContent?.declarations.get('overflow')).toBe('auto')

    const baseForm = rules.find(rule => rule.selector === '.cxr-content[data-content-layout="form"]')
    expect(baseForm).toBeDefined()
    expect(baseForm?.declarations.has('overflow')).toBe(false)

    const fillFormSelector =
      '.cxr-content[data-content-layout="form"]:has(.cxf-form-page[data-form-page-layout="fill"],.cxms-service-editor-page)'
    const fillForm = rules.find(rule => rule.selector === fillFormSelector)
    expect(fillForm?.declarations.get('overflow')).toBe('hidden')
    expect(fillForm?.declarations.get('scrollbar-gutter')).toBe('auto')
    expect(fillForm?.declarations.get('padding-bottom')).toBe('0')

    const fillFormPage = rules.find(rule => rule.selector === `${fillFormSelector}>.cxr-page`)
    expect(fillFormPage?.declarations.get('min-height')).toBe('0')
    expect(fillFormPage?.declarations.get('flex')).toBe('1')

    const managerContentOverflowRule = rules.find(
      rule =>
        rule.selector
          === '.cxr-content:has(>.cxr-manager-content-page,>[data-manager-content-keepalive="active"]>.cxr-manager-content-page)',
    )
    expect(managerContentOverflowRule?.declarations.get('overflow')).toBe('hidden')

    const insetNoneRule = rules.find(
      rule =>
        rule.selector
          === '.cxr-content:has(>.cxr-manager-content-page [data-cordisx-manager-page-body][data-cordisx-page-content-inset="none"]),.cxr-content:has(>[data-manager-content-keepalive="active"]>.cxr-manager-content-page [data-cordisx-manager-page-body][data-cordisx-page-content-inset="none"])',
    )
    expect(insetNoneRule?.declarations.get('display')).toBe('flex')
    expect(insetNoneRule?.declarations.get('padding')).toBe('0')
    expect(insetNoneRule?.declarations.get('overflow')).toBe('hidden')

    const embeddedPageRule = rules.find(
      rule =>
        rule.selector
          === '.cxr-content[data-content-layout="embedded"]>.cxr-manager-content-page,.cxr-content[data-content-layout="embedded"]>[data-manager-content-keepalive="active"]>.cxr-manager-content-page',
    )
    expect(embeddedPageRule?.declarations.get('width')).toBe('100%')
    expect(embeddedPageRule?.declarations.get('height')).toBe('100%')
    expect(embeddedPageRule?.declarations.get('flex')).toBe('1')
  })
})
