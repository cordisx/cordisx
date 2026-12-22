import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it, vi } from 'vitest'
import { CommandRegistry } from '../packages/cli/src/renderer/commands.js'
import { WorkspaceColumns } from '../packages/cli/src/renderer/host-ui/WorkspaceColumns.js'
import { ManagerFrame } from '../packages/cli/src/renderer/manager/components/ManagerFrame.js'
import { ManagerColumnHeader } from '../packages/cli/src/renderer/manager/components/ManagerHeader.js'
import { pageChromeButton, PageRegistry } from '../packages/cli/src/renderer/navigation-pages.js'
import { mountPageHeaderActions } from '../packages/cli/src/renderer/page-header-actions.js'

vi.mock('../packages/cli/src/renderer/host-ui/BrandMark.js', () => ({
  BrandMark: () => <span className="cxr-brand-mark" />,
}))

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const previous = {
  window: globalThis.window,
  document: globalThis.document,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}
afterEach(() => Object.assign(globalThis, previous))

function setup(
  options: { readonly headerHeight?: number; readonly standalone?: boolean; readonly hasTabs?: boolean } = {},
) {
  const { standalone = true, hasTabs = false } = options
  let headerHeight = options.headerHeight ?? 53
  const wrapperStart = standalone ? '<div class="cxr-standalone-layer">' : '<div class="cxr-backdrop">'
  const tabsMarkup = hasTabs ? '<div class="cxr-tabs" role="tablist"></div>' : ''
  const dom = new JSDOM(
    `<!doctype html><html><body>${wrapperStart}<main class="cxr-main" data-cordisx-standalone-has-header="true"><header class="cxr-header"><span class="cxr-header-seat"></span><div class="cxr-heading"><h2>App</h2></div><div class="cxr-titlebar-actions"><div class="cxr-titlebar-actions" data-manager-page-header-actions="true"></div><div class="cxr-titlebar-actions" data-manager-workspace-collapse="true"></div></div></header><div class="cxr-content">${tabsMarkup}<div id="root"></div></div></main></div></body></html>`,
    { url: 'https://host.invalid/' },
  )
  let width = 1000
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: function(this: HTMLElement) {
      const height = this.tagName === 'HEADER' ? headerHeight : 600
      return { width, height, x: 0, y: 0, top: 0, left: 0, right: width, bottom: height }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', {
    configurable: true,
    value: () => ({ length: 1 }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return {
    dom,
    resize(next: number) {
      width = next
      dom.window.dispatchEvent(new dom.window.Event('resize'))
    },
    setHeaderHeight(next: number) {
      headerHeight = next
      dom.window.dispatchEvent(new dom.window.Event('resize'))
    },
  }
}

function Counter() {
  const [count, setCount] = useState(0)
  return <button type="button" onClick={() => setCount(value => value + 1)}>Count {count}</button>
}

it('keeps the detail mounted while switching between wide and narrow columns', async () => {
  const { dom, resize } = setup()
  const root = createRoot(dom.window.document.getElementById('root')!)
  const main = dom.window.document.querySelector<HTMLElement>('.cxr-main')!
  try {
    await act(async () =>
      root.render(
        <WorkspaceColumns
          middle={<nav>Sessions</nav>}
          main={<Counter />}
          middleLabel="Sessions"
          mainLabel="Detail"
          narrowBackLabel="Back to sessions"
          defaultNarrowView="main"
        />,
      )
    )
    const counter = dom.window.document.querySelector<HTMLButtonElement>('button')!
    await act(async () => counter.click())
    expect(counter.textContent).toBe('Count 1')
    expect(main.style.getPropertyValue('--cxr-workspace-middle-size')).toBe('280px')
    const split = dom.window.document.querySelector<HTMLElement>('.cxr-ui-workspace-columns__split')!
    expect(split.style.gridTemplateColumns).toBe('280px 1px minmax(0,1fr)')
    expect(dom.window.document.querySelector('[role="separator"]')?.getAttribute('data-separator')).toBe('hairline')
    expect(dom.window.document.querySelector<HTMLElement>('[aria-label="Sessions"]')?.style.paddingTop).toBe('53px')

    await act(async () => resize(500))
    const middlePane = dom.window.document.querySelector<HTMLElement>('[aria-label="Sessions"]')!
    const detailPane = dom.window.document.querySelector<HTMLElement>('[aria-label="Detail"]')!
    // Narrow mode keeps both panes mounted as a left push-drawer instead of display:none swapping.
    expect(middlePane.hasAttribute('hidden')).toBe(false)
    expect(detailPane.hasAttribute('hidden')).toBe(false)
    expect(middlePane.getAttribute('aria-hidden')).toBe('true')
    expect((middlePane as HTMLElement & { inert: boolean }).inert).toBe(true)
    expect(detailPane.querySelector('.cxr-ui-workspace-columns__scrim')).toBeNull()
    expect(dom.window.document.querySelector('button')?.textContent).toBe('Back to sessions')

    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('button')!.click())
    expect(middlePane.hasAttribute('hidden')).toBe(false)
    expect(middlePane.getAttribute('aria-hidden')).toBeNull()
    expect((middlePane as HTMLElement & { inert: boolean }).inert).toBe(false)
    expect(middlePane.style.paddingTop).toBe('53px')
    expect(detailPane.hasAttribute('hidden')).toBe(false)
    const scrim = detailPane.querySelector<HTMLElement>('.cxr-ui-workspace-columns__scrim')
    expect(scrim).not.toBeNull()

    // Clicking scrim closes the drawer back to main.
    await act(async () => scrim!.click())
    expect(middlePane.getAttribute('aria-hidden')).toBe('true')
    expect((middlePane as HTMLElement & { inert: boolean }).inert).toBe(true)
    expect(detailPane.querySelector('.cxr-ui-workspace-columns__scrim')).toBeNull()

    // Escape closes the drawer back to main.
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('button')!.click())
    expect(detailPane.querySelector('.cxr-ui-workspace-columns__scrim')).not.toBeNull()
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(middlePane.getAttribute('aria-hidden')).toBe('true')
    expect(detailPane.querySelector('.cxr-ui-workspace-columns__scrim')).toBeNull()

    await act(async () => resize(1000))
    expect(dom.window.document.querySelector('[aria-label="Detail"]')?.hasAttribute('hidden')).toBe(false)
    expect(dom.window.document.querySelector('button')).toBe(counter)
    expect(counter.textContent).toBe('Count 1')
    const separator = dom.window.document.querySelector<HTMLElement>('[role="separator"]')!
    await act(async () =>
      separator.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    )
    expect(main.style.getPropertyValue('--cxr-workspace-middle-size')).toBe('288px')
    expect(split.style.gridTemplateColumns).toBe('288px 1px minmax(0,1fr)')
  } finally {
    await act(async () => root.unmount())
    expect(main.style.getPropertyValue('--cxr-workspace-middle-size')).toBe('')
    dom.window.close()
  }
})

it('does not create a middle column or separator when none is supplied', async () => {
  const { dom } = setup()
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => root.render(<WorkspaceColumns main={<p>Details only</p>} />))
    expect(dom.window.document.querySelector('[role="separator"]')).toBeNull()
    expect(dom.window.document.querySelector('[data-workspace-middle="false"]')?.textContent).toContain('Details only')
    expect(
      dom.window.document.querySelector<HTMLElement>('.cxr-main')!.style.getPropertyValue(
        '--cxr-workspace-middle-size',
      ),
    )
      .toBe('')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('collapses and expands the middle column via the Host header action while preserving list state', async () => {
  const { dom } = setup()
  const collapseSeat = dom.window.document.querySelector<HTMLElement>('[data-manager-workspace-collapse="true"]')!
  const root = createRoot(dom.window.document.getElementById('root')!)

  function Harness() {
    const [collapsed, setCollapsed] = useState(false)
    return (
      <WorkspaceColumns
        middle={<Counter />}
        main={
          <div>
            {collapsed
              ? (
                <button type="button" data-expand-list aria-expanded="false" onClick={() => setCollapsed(false)}>
                  Expand list
                </button>
              )
              : null}
            <span>Main content</span>
          </div>
        }
        middleLabel="Chats"
        mainLabel="Conversation"
        middleCollapsible
        middleCollapsed={collapsed}
        onMiddleCollapsedChange={setCollapsed}
        collapseMiddleLabel="Collapse chat list"
      />
    )
  }

  try {
    await act(async () => root.render(<Harness />))
    const listCounter = dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Chats"] button')!
    await act(async () => listCounter.click())
    expect(listCounter.textContent).toBe('Count 1')

    const collapseButton = collapseSeat.querySelector<HTMLButtonElement>('button[aria-label="Collapse chat list"]')
    expect(collapseButton).not.toBeNull()
    expect(dom.window.document.querySelector('[role="separator"]')).not.toBeNull()

    await act(async () => collapseButton!.click())
    expect(dom.window.document.querySelector('[data-workspace-middle-collapsed="true"]')).not.toBeNull()
    const collapsedMiddle = dom.window.document.querySelector<HTMLElement>('[aria-label="Chats"]')!
    const collapsedLeftPane = dom.window.document.querySelector<HTMLElement>(
      '.cxr-ui-horizontal-split-pane__pane[data-pane="left"]',
    )!
    const splitRoot = dom.window.document.querySelector<HTMLElement>('.cxr-ui-horizontal-split-pane')!
    expect(collapsedMiddle.hasAttribute('hidden')).toBe(false)
    expect(collapsedMiddle.getAttribute('aria-hidden')).toBe('true')
    expect(collapsedMiddle.getAttribute('data-collapsed')).toBe('true')
    expect(collapsedLeftPane.getAttribute('aria-hidden')).toBe('true')
    expect((collapsedLeftPane as HTMLElement & { inert?: boolean }).inert).toBe(true)
    expect(splitRoot.getAttribute('data-left-collapsed')).toBe('true')
    expect(splitRoot.style.gridTemplateColumns).toBe('0px 0px minmax(0,1fr)')
    expect(dom.window.document.querySelector('[role="separator"]')).toBeNull()
    expect(collapseSeat.querySelector('button[aria-label="Collapse chat list"]')).toBeNull()
    expect(dom.window.document.querySelector('.cxr-ui-workspace-columns__collapsed-header')).toBeNull()

    const expandButton = dom.window.document.querySelector<HTMLButtonElement>('[data-expand-list]')!
    expect(dom.window.document.activeElement).toBe(expandButton)
    await act(async () => expandButton.click())
    expect(dom.window.document.querySelector('[data-workspace-middle-collapsed="true"]')).toBeNull()
    expect(dom.window.document.querySelector('[aria-label="Chats"]')?.getAttribute('aria-hidden')).toBeNull()
    expect((collapsedLeftPane as HTMLElement & { inert?: boolean }).inert).toBe(false)
    expect(splitRoot.getAttribute('data-left-collapsed')).toBe('false')
    expect(dom.window.document.querySelector('[aria-label="Chats"] button')).toBe(listCounter)
    expect(listCounter.textContent).toBe('Count 1')
    expect(collapseSeat.querySelector('button[aria-label="Collapse chat list"]')).not.toBeNull()
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('renders a generic Host expand control in uncontrolled collapsible mode and restores focus', async () => {
  const { dom } = setup()
  const collapseSeat = dom.window.document.querySelector<HTMLElement>('[data-manager-workspace-collapse="true"]')!
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () =>
      root.render(
        <WorkspaceColumns
          middle={<Counter />}
          main={<div>Main body</div>}
          middleLabel="Items"
          mainLabel="Detail"
          middleCollapsible
          collapseMiddleLabel="Collapse list"
          expandMiddleLabel="Expand list"
        />,
      )
    )
    const counter = dom.window.document.querySelector<HTMLButtonElement>('[aria-label="Items"] button')!
    await act(async () => counter.click())
    expect(counter.textContent).toBe('Count 1')

    const collapseButton = collapseSeat.querySelector<HTMLButtonElement>('button[aria-label="Collapse list"]')!
    await act(async () => collapseButton.click())

    const expandButton = dom.window.document.querySelector<HTMLButtonElement>(
      '.cxr-ui-workspace-columns__collapsed-header button[aria-label="Expand list"]',
    )
    expect(expandButton).not.toBeNull()
    expect(expandButton?.getAttribute('aria-expanded')).toBe('false')
    expect(expandButton?.querySelector('[data-host-icon="host:sidebar-expand"]')).not.toBeNull()
    expect(dom.window.document.activeElement).toBe(expandButton)

    await act(async () => expandButton!.click())
    expect(dom.window.document.querySelector('.cxr-ui-workspace-columns__collapsed-header')).toBeNull()
    expect(dom.window.document.querySelector('[aria-label="Items"] button')).toBe(counter)
    expect(counter.textContent).toBe('Count 1')
    const restoredCollapse = collapseSeat.querySelector<HTMLButtonElement>('button[aria-label="Collapse list"]')
    expect(restoredCollapse).not.toBeNull()
    expect(dom.window.document.activeElement).toBe(restoredCollapse)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('reserves the shared header height token before layout measurement settles', async () => {
  const { dom, setHeaderHeight } = setup({ headerHeight: 0 })
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () =>
      root.render(
        <WorkspaceColumns
          middle={<nav>List</nav>}
          main={<div>Detail</div>}
          middleLabel="List"
          mainLabel="Detail"
        />,
      )
    )
    const middlePane = dom.window.document.querySelector<HTMLElement>('[aria-label="List"]')!
    expect(middlePane.style.paddingTop).toBe('var(--cx-header-height, 53px)')

    await act(async () => setHeaderHeight(53))
    expect(middlePane.style.paddingTop).toBe('53px')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('keeps Host standalone headers intact when page tabs or non-standalone shells are present', async () => {
  for (const variant of [{ standalone: true, hasTabs: true }, { standalone: false, hasTabs: false }]) {
    const { dom } = setup(variant)
    const main = dom.window.document.querySelector<HTMLElement>('.cxr-main')!
    const collapseSeat = dom.window.document.querySelector<HTMLElement>('[data-manager-workspace-collapse="true"]')!
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          <WorkspaceColumns
            middle={<nav>List</nav>}
            main={<div>Detail</div>}
            middleLabel="List"
            mainLabel="Detail"
            middleCollapsible
            collapseMiddleLabel="Collapse list"
          />,
        )
      )
      expect(main.style.getPropertyValue('--cxr-workspace-middle-size')).toBe('')
      expect(collapseSeat.querySelector('button[aria-label="Collapse list"]')).toBeNull()
      expect(dom.window.document.querySelector<HTMLElement>('[aria-label="List"]')?.style.paddingTop).toBe('')
      expect(
        dom.window.document.querySelector(
          '.cxr-ui-workspace-columns__middle-bar button[aria-label="Collapse list"]',
        ),
      ).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  }
})

it('rejects arbitrary ReactNode, DOM, style, and callback header customization props on WorkspaceColumns', () => {
  expect(Reflect.get(WorkspaceColumns, 'headerContract')).toBeUndefined()
  const forbiddenCases: ReadonlyArray<Readonly<Record<string, unknown>>> = [
    { middleHeaderTitle: <span>Forbidden title</span> },
    { middleHeaderActions: <button type="button">Forbidden action</button> },
    { middleHeader: { style: { color: 'red' } } },
    { headerTitle: 'Forbidden' },
    { headerActions: [] },
    { renderMiddleHeader: () => <span>Forbidden</span> },
    { onMiddleHeaderAction: () => undefined },
  ]
  for (const extraProps of forbiddenCases) {
    const forbiddenKey = Object.keys(extraProps)[0]!
    expect(() =>
      WorkspaceColumns(
        {
          middle: <nav>Sessions</nav>,
          main: <section>Main</section>,
          ...extraProps,
        } as Parameters<typeof WorkspaceColumns>[0],
      )
    ).toThrow(new RegExp(`does not accept arbitrary header prop "${forbiddenKey}"`))
  }
})

it('composes Host-owned page.headerActions commands beside the WorkspaceColumns collapse button and cleans up on route unmount', async () => {
  const { dom, resize } = setup()
  const headerActionsSeat = dom.window.document.querySelector<HTMLElement>('[data-manager-page-header-actions="true"]')!
  const collapseSeat = dom.window.document.querySelector<HTMLElement>('[data-manager-workspace-collapse="true"]')!
  const root = createRoot(dom.window.document.getElementById('root')!)
  const pages = new PageRegistry()
  const commands = new CommandRegistry()
  let searchCount = 0
  let createCount = 0

  const pageMetadata = {
    $schema: 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/page.v4.schema.json',
    schemaVersion: 4,
    id: 'web-chat',
    title: { key: 'title', fallback: 'Conversations' },
    description: { key: 'description', fallback: 'Chat workspace' },
    icon: 'host:chat',
    contentInset: 'none',
    headerActions: [
      {
        id: 'search',
        label: { key: 'search', fallback: 'Search' },
        icon: 'host:search',
        command: { id: 'toggle-search' },
      },
      {
        id: 'new-chat',
        label: { key: 'new.chat', fallback: 'New chat' },
        icon: 'host:new',
        command: { id: 'new-chat' },
      },
    ],
  } as const

  const disposePage = pages.register('conversations', pageMetadata, () => undefined)
  const disposeSearch = commands.register(
    'conversations',
    { id: 'toggle-search', title: { key: 'search', fallback: 'Search' }, icon: 'host:search' },
    () => {
      searchCount += 1
    },
  )
  let disposeNewChat: (() => void) | undefined = commands.register(
    'conversations',
    { id: 'new-chat', title: { key: 'new.chat', fallback: 'New chat' }, icon: 'host:new' },
    () => {
      createCount += 1
    },
  )
  const disposeHeaderActions = mountPageHeaderActions({
    chrome: headerActionsSeat,
    actions: pageMetadata.headerActions,
    button: (label, icon) => pageChromeButton(dom.window.document, label, icon),
    resolve: text => text.fallback ?? text.key,
    localize: () => undefined,
    visible: () => true,
    available: action => commands.has('conversations', action.command),
    subscribe: refresh => commands.subscribe(refresh),
    execute: async (action, actionId) => {
      await commands.execute('conversations', action.command, `page:conversations:web-chat:header:${actionId}`)
    },
  })

  try {
    await act(async () =>
      root.render(
        <WorkspaceColumns
          middle={<nav>Sessions</nav>}
          main={<div>Main detail</div>}
          middleLabel="Sessions"
          mainLabel="Detail"
          middleCollapsible
          collapseMiddleLabel="Collapse list"
          expandMiddleLabel="Expand list"
        />,
      )
    )

    const actionButtons = [
      ...headerActionsSeat.querySelectorAll<HTMLButtonElement>('button.cordisx-page-chrome-action'),
    ]
    expect(actionButtons.map(button => button.getAttribute('aria-label'))).toEqual(['Search', 'New chat'])
    expect(actionButtons.every(button => !button.disabled)).toBe(true)
    const collapseButton = collapseSeat.querySelector<HTMLButtonElement>('button[aria-label="Collapse list"]')
    expect(collapseButton).not.toBeNull()

    await act(async () => {
      actionButtons[0]!.click()
      actionButtons[1]!.click()
    })
    expect(searchCount).toBe(1)
    expect(createCount).toBe(1)

    // Disposing a command immediately disables its Host-owned header button without affecting siblings.
    await act(async () => {
      disposeNewChat?.()
      disposeNewChat = undefined
    })
    expect(actionButtons[0]!.disabled).toBe(false)
    expect(actionButtons[1]!.disabled).toBe(true)

    // Narrow mode defaults to the main pane (drawer closed) when defaultNarrowView is omitted, keeping Host page header actions intact.
    await act(async () => resize(500))
    expect(dom.window.document.querySelector('[data-workspace-pane]')?.getAttribute('data-workspace-pane')).toBe('main')
    expect(collapseSeat.children).toHaveLength(0)
    expect(headerActionsSeat.querySelectorAll('button.cordisx-page-chrome-action')).toHaveLength(2)

    // Returning to wide restores the collapse button cleanly.
    await act(async () => resize(1000))
    expect(collapseSeat.querySelectorAll('button[aria-label="Collapse list"]')).toHaveLength(1)
  } finally {
    await act(async () => root.unmount())
    disposeHeaderActions()
    disposeNewChat?.()
    disposeSearch()
    disposePage()
    pages.dispose()
    commands.dispose()
    expect(headerActionsSeat.children).toHaveLength(0)
    expect(collapseSeat.children).toHaveLength(0)
    dom.window.close()
  }
})

it('composes with ManagerFrame and ManagerColumnHeader using aligned standalone CSS tokens', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://host.invalid/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: function(this: HTMLElement) {
      const height = this.tagName === 'HEADER' ? 53 : 720
      return { width: 1082, height, x: 0, y: 0, top: 0, left: 0, right: 1082, bottom: height }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', {
    configurable: true,
    value: () => ({ length: 1 }),
  })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () =>
      root.render(
        <ManagerFrame
          standaloneMode
          standaloneApplication
          workspaceMode={false}
          open
          surface="modal"
          locale="zh-CN"
          sidebar={<nav className="cxr-application-rail" />}
          header={
            <ManagerColumnHeader
              leading={<span data-leading="true" />}
              heading={<h2>对话</h2>}
              actions={
                <>
                  <div className="cxr-titlebar-actions" data-manager-page-header-actions="true" />
                  <div className="cxr-titlebar-actions" data-manager-workspace-collapse="true" />
                </>
              }
            />
          }
        >
          <div className="cxr-content" data-content-layout="embedded">
            <WorkspaceColumns
              middle={<aside>List</aside>}
              main={<section>Main</section>}
              middleLabel="List"
              mainLabel="Main"
              middleCollapsible
              collapseMiddleLabel="收起列表"
              expandMiddleLabel="展开列表"
            />
          </div>
        </ManagerFrame>,
      )
    )

    const main = dom.window.document.querySelector<HTMLElement>('.cxr-main')!
    const header = main.firstElementChild as HTMLElement
    expect(main.getAttribute('data-cordisx-standalone-has-header')).toBe('true')
    expect(main.style.getPropertyValue('--cxr-workspace-middle-size')).toBe('280px')
    expect(header.classList.contains('cxr-header')).toBe(true)
    const collapseButton = header.querySelector<HTMLButtonElement>(
      '[data-manager-workspace-collapse="true"] button.cxr-ui-workspace-columns__collapse',
    )
    expect(collapseButton).not.toBeNull()
    expect(collapseButton?.getAttribute('aria-label')).toBe('收起列表')

    const standaloneCss = readFileSync(
      path.join(repoRoot, 'packages/cli/src/renderer/manager/manager-standalone.css'),
      'utf8',
    )
    const contentCss = readFileSync(
      path.join(repoRoot, 'packages/cli/src/renderer/manager/manager-content.css'),
      'utf8',
    )
    expect(standaloneCss).toContain('--cx-rail-brand-inset: calc(')
    expect(standaloneCss).toContain('var(--cx-header-height, 53px)')
    expect(standaloneCss).toContain('margin-block-end: calc(var(--cx-rail-brand-inset) + 1px);')
    expect(standaloneCss).toContain('inset-block-end: calc(-1 * (var(--cx-rail-brand-inset) + 1px));')
    expect(standaloneCss).toContain('var(--cxr-workspace-middle-size, 280px)')
    expect(standaloneCss).not.toContain('calc(var(--cxr-workspace-middle-size, 280px) + 4px)')
    expect(standaloneCss).toContain(':not(:has(.cxr-tabs, .cxr-manager-record-summary))')
    expect(contentCss).toContain('.cxr-titlebar-actions .cxr-ui-workspace-columns__collapse')
    const runtimeSource = readFileSync(
      path.join(repoRoot, 'packages/cli/src/renderer/react-runtime.ts'),
      'utf8',
    )
    expect(runtimeSource).toContain(
      '.cxr-ui-workspace-columns[data-workspace-mode="narrow"]{position:relative;overflow:hidden}',
    )
    expect(runtimeSource).toContain('--cxr-workspace-drawer-width,min(300px,84vw)')
    expect(runtimeSource).toContain('.cxr-ui-workspace-columns__scrim')
    expect(runtimeSource).not.toContain(
      '[data-workspace-mode="narrow"][data-workspace-pane="main"] .cxr-ui-workspace-columns__middle{display:none}',
    )
    expect(standaloneCss).toContain('[data-workspace-mode="narrow"][data-workspace-pane="middle"]')
    expect(standaloneCss).toContain('z-index: 4;')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('portals the collapse button and reserves header padding for the narrow drawer when open', async () => {
  const { dom, resize } = setup({ headerHeight: 53 })
  const main = dom.window.document.querySelector<HTMLElement>('.cxr-main')!
  const collapseSeat = dom.window.document.querySelector<HTMLElement>('[data-manager-workspace-collapse="true"]')!
  const root = createRoot(dom.window.document.getElementById('root')!)
  const onNarrowViewChange = vi.fn()
  try {
    await act(async () => resize(500))
    await act(async () =>
      root.render(
        <WorkspaceColumns
          middle={<nav>List</nav>}
          main={
            <button type="button" className="cxr-ui-workspace-columns__expand" aria-expanded="false">
              Open list
            </button>
          }
          middleLabel="List"
          mainLabel="Main"
          narrowView="middle"
          onNarrowViewChange={onNarrowViewChange}
          middleCollapsible
          collapseMiddleLabel="Collapse drawer"
        />,
      )
    )
    const middlePane = dom.window.document.querySelector<HTMLElement>('[aria-label="List"]')!
    expect(middlePane.style.paddingTop).toBe('53px')
    expect(main.style.getPropertyValue('--cxr-workspace-middle-size')).toBe('')
    const collapseButton = collapseSeat.querySelector<HTMLButtonElement>('button[aria-label="Collapse drawer"]')
    expect(collapseButton).not.toBeNull()

    await act(async () => collapseButton!.click())
    expect(onNarrowViewChange).toHaveBeenCalledWith('main')
    const expandButton = dom.window.document.querySelector<HTMLButtonElement>('.cxr-ui-workspace-columns__expand')!
    expect(dom.window.document.activeElement).toBe(expandButton)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('does not portal the collapse button in narrow mode when narrowView is main', async () => {
  const { dom, resize } = setup({ headerHeight: 53 })
  const collapseSeat = dom.window.document.querySelector<HTMLElement>('[data-manager-workspace-collapse="true"]')!
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => resize(500))
    await act(async () =>
      root.render(
        <WorkspaceColumns
          middle={<nav>List</nav>}
          main={<div>Main</div>}
          middleLabel="List"
          mainLabel="Main"
          narrowView="main"
          middleCollapsible
          collapseMiddleLabel="Collapse drawer"
        />,
      )
    )
    expect(collapseSeat.querySelector('button[aria-label="Collapse drawer"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('defaults to the main pane (drawer closed) in narrow mode when defaultNarrowView is omitted', async () => {
  const { dom, resize } = setup()
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => resize(500))
    await act(async () =>
      root.render(
        <WorkspaceColumns
          middle={<nav>Sessions</nav>}
          main={<div>Main detail</div>}
          middleLabel="Sessions"
          mainLabel="Detail"
          narrowBackLabel="Open list"
        />,
      )
    )
    const rootEl = dom.window.document.querySelector<HTMLElement>('.cxr-ui-workspace-columns')!
    const middlePane = dom.window.document.querySelector<HTMLElement>('[aria-label="Sessions"]')!
    expect(rootEl.getAttribute('data-workspace-mode')).toBe('narrow')
    expect(rootEl.getAttribute('data-workspace-pane')).toBe('main')
    expect(middlePane.getAttribute('aria-hidden')).toBe('true')
    expect((middlePane as HTMLElement & { inert: boolean }).inert).toBe(true)
    expect(dom.window.document.querySelector('.cxr-ui-workspace-columns__scrim')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})

it('renders host:sidebar-expand in the fallback narrow-bar trigger button', async () => {
  const { dom, resize } = setup()
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(async () => resize(500))
    await act(async () =>
      root.render(
        <WorkspaceColumns
          middle={<nav>List</nav>}
          main={<div>Main</div>}
          middleLabel="List"
          mainLabel="Main"
          narrowView="main"
          narrowBackLabel="Open list"
        />,
      )
    )
    const backButton = dom.window.document.querySelector<HTMLButtonElement>(
      '.cxr-ui-workspace-columns__narrow-bar button',
    )
    expect(backButton).not.toBeNull()
    expect(backButton?.querySelector('[data-host-icon="host:sidebar-expand"]')).not.toBeNull()
    expect(backButton?.querySelector('[data-host-icon="action.back"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
