import { createGeneratedAgentAvatarRef } from '@cordisx/protocol/agent-avatar/v1'
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeTableDeepLinkId,
  extractTableData,
  parseTableDeepLinkHash,
  serializeTableToCsv,
  serializeTableToHtml,
  serializeTableToMarkdown,
  serializeTableToTsv,
} from '../packages/cli/src/renderer/host-ui/MarkdownTableBlock.js'
import { PublicMarkdownViewer } from '../packages/cli/src/renderer/host-ui/PublicMarkdownViewer.js'
import { HorizontalSplitPane } from '../packages/cli/src/renderer/host-ui/HorizontalSplitPane.js'
import { PublicSelectionRail } from '../packages/cli/src/renderer/host-ui/PublicSelectionRail.js'
import {
  AgentAvatar,
  AttachmentPlaceholder,
  Icon,
  SHARED_REACT_STYLES,
} from '../packages/cli/src/renderer/react-runtime.js'
import { AgentAvatar as UnavailableAgentAvatar } from '../packages/cli/src/ui.js'

interface TestGlobals {
  readonly document: typeof globalThis.document
  readonly window: typeof globalThis.window
  readonly MutationObserver: typeof globalThis.MutationObserver
  readonly IS_REACT_ACT_ENVIRONMENT: typeof globalThis.IS_REACT_ACT_ENVIRONMENT
}

const previous: TestGlobals = {
  document: globalThis.document,
  window: globalThis.window,
  MutationObserver: globalThis.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
}

afterEach(() => Object.assign(globalThis, previous))

function installDom(narrow = false): JSDOM {
  const dom = new JSDOM('<!doctype html><html data-theme="dark"><body><div id="root"></div></body></html>', {
    url: 'https://host.invalid/',
  })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (query: string) => ({
      matches: query === '(max-width: 640px)' ? narrow : query.includes('dark'),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  })
  Object.defineProperty(dom.window, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) => dom.window.setTimeout(() => callback(Date.now()), 0),
  })
  Object.defineProperty(dom.window, 'cancelAnimationFrame', {
    configurable: true,
    value: (handle: number) => dom.window.clearTimeout(handle),
  })
  Object.assign(globalThis, {
    document: dom.window.document,
    window: dom.window,
    MutationObserver: dom.window.MutationObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return dom
}

function Rail({ layout = 'responsive' }: { readonly layout?: 'responsive' | 'vertical' | 'horizontal' }) {
  const [value, setValue] = useState('identity')
  return (
    <>
      <PublicSelectionRail
        aria-label="Prompt sections"
        layout={layout}
        value={value}
        options={[
          { value: 'identity', label: 'Identity', controls: 'prompt-panel' },
          { value: 'disabled', label: 'Unavailable', controls: 'prompt-panel', disabled: true },
          { value: 'instructions', label: 'Instructions', description: 'System prompt', controls: 'prompt-panel' },
        ]}
        onChange={setValue}
      />
      <div id="prompt-panel" role="tabpanel">{value}</div>
    </>
  )
}

describe('public Host UI primitives', () => {
  it('renders canonical Reicon folder state and file semantics without a disclosure glyph', async () => {
    const dom = installDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const TreeIcon = ({ expanded }: { readonly expanded: boolean }) => (
      <div role="treeitem" aria-expanded={expanded}>
        <Icon name={expanded ? 'folder-open' : 'folder'} />
        <span>src</span>
      </div>
    )
    try {
      await act(async () => root.render(<TreeIcon expanded={false} />))
      const folder = dom.window.document.querySelector('[data-host-icon="host:folder"]')!
      expect(folder.querySelector('svg')?.getAttribute('data-host-icon-provider')).toBe('builtin:reicon')
      const closedGlyph = folder.querySelector('svg')?.innerHTML
      expect(dom.window.document.querySelectorAll('.cordisx-host-icon')).toHaveLength(1)

      await act(async () => root.render(<TreeIcon expanded />))
      const openFolder = dom.window.document.querySelector('[data-host-icon="host:folder-open"]')!
      expect(openFolder.querySelector('svg')?.getAttribute('data-host-icon-provider')).toBe('builtin:reicon')
      expect(openFolder.querySelector('svg')?.innerHTML).not.toBe(closedGlyph)
      expect(dom.window.document.querySelector('[role="treeitem"]')?.getAttribute('aria-expanded')).toBe('true')
      expect(dom.window.document.querySelectorAll('.cordisx-host-icon')).toHaveLength(1)

      await act(async () => root.render(<Icon name="file" />))
      expect(
        dom.window.document.querySelector('[data-host-icon="host:file"] svg')?.getAttribute('data-host-icon-provider'),
      ).toBe('builtin:reicon')
      expect(dom.window.document.querySelector('.cxr-ui-icon')).not.toBeNull()
      expect(SHARED_REACT_STYLES).toContain(
        '.cxr-ui-icon{display:inline-flex;flex:0 0 auto;inline-size:1em;block-size:1em;align-items:center;justify-content:center;line-height:0;vertical-align:middle}',
      )
      expect(SHARED_REACT_STYLES).toContain(
        '.cxr-ui-icon>.cordisx-host-icon{display:inline-flex;flex:0 0 100%;inline-size:100%;block-size:100%;align-items:center;justify-content:center;line-height:0}',
      )
      expect(SHARED_REACT_STYLES).toContain(
        '.cxr-ui-icon>svg,.cxr-ui-icon>.cordisx-host-icon>:is(svg,img){display:block;inline-size:100%;block-size:100%}',
      )
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('owns split-pane clamping, separator keyboard controls, focus, and pane overflow boundaries', async () => {
    const dom = installDom()
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 640, height: 480, x: 0, y: 0, top: 0, right: 640, bottom: 480, left: 0 }),
    })
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          <HorizontalSplitPane
            initialLeftSize={270}
            minLeftSize={220}
            maxLeftSize={360}
            separatorLabel="Prompts"
            left={<nav>Tree</nav>}
            right={<div role="tabpanel">Prompt</div>}
          />,
        )
      )
      const split = dom.window.document.querySelector<HTMLElement>('.cxr-ui-horizontal-split-pane')!
      const separator = dom.window.document.querySelector<HTMLElement>('[role="separator"]')!
      expect(split.style.gridTemplateColumns).toBe('270px 9px minmax(0,1fr)')
      expect(separator.getAttribute('aria-orientation')).toBe('vertical')
      expect(separator.getAttribute('aria-valuemin')).toBe('220')
      expect(separator.getAttribute('aria-valuemax')).toBe('360')
      expect(separator.tabIndex).toBe(0)
      expect(dom.window.document.querySelectorAll('.cxr-ui-horizontal-split-pane__pane')).toHaveLength(2)

      separator.focus()
      await act(async () =>
        separator.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      )
      expect(separator.getAttribute('aria-valuenow')).toBe('278')
      await act(async () =>
        separator.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', {
            key: 'ArrowRight',
            shiftKey: true,
            bubbles: true,
          }),
        )
      )
      expect(separator.getAttribute('aria-valuenow')).toBe('310')
      await act(async () =>
        separator.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }))
      )
      expect(separator.getAttribute('aria-valuenow')).toBe('360')
      await act(async () =>
        separator.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      )
      expect(separator.getAttribute('aria-valuenow')).toBe('220')
      expect(dom.window.document.activeElement).toBe(separator)
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('captures pointer drag authority and clamps movement to configured bounds', async () => {
    const dom = installDom()
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 640, height: 480, x: 0, y: 0, top: 0, right: 640, bottom: 480, left: 0 }),
    })
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          <HorizontalSplitPane
            initialLeftSize={270}
            minLeftSize={220}
            maxLeftSize={360}
            separatorLabel="Prompts"
            left={<nav>Tree</nav>}
            right={<div>Prompt</div>}
          />,
        )
      )
      const separator = dom.window.document.querySelector<HTMLElement>('[role="separator"]')!
      let captured: number | undefined
      Object.assign(separator, {
        setPointerCapture: (pointerId: number) => {
          captured = pointerId
        },
        hasPointerCapture: (pointerId: number) => captured === pointerId,
        releasePointerCapture: () => {
          captured = undefined
        },
      })
      const pointer = (type: string, clientX: number): Event => {
        const event = new dom.window.MouseEvent(type, { bubbles: true, button: 0, clientX })
        Object.defineProperty(event, 'pointerId', { value: 7 })
        return event
      }
      await act(async () => separator.dispatchEvent(pointer('pointerdown', 270)))
      expect(captured).toBe(7)
      await act(async () => separator.dispatchEvent(pointer('pointermove', 500)))
      expect(separator.getAttribute('aria-valuenow')).toBe('360')
      await act(async () => separator.dispatchEvent(pointer('pointerup', 500)))
      expect(captured).toBeUndefined()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('renders the public AgentAvatar through the Host resolver with unavailable and initials fallback boundaries', async () => {
    expect(() =>
      renderToString(
        <UnavailableAgentAvatar participant={{ id: 'outside', name: 'Outside' }} />,
      )
    ).toThrow('AgentAvatar is available only inside the CordisX renderer Host')

    const dom = installDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    const generated = createGeneratedAgentAvatarRef({ namespace: 'agent-definition', agentId: 'reviewer' })
    try {
      await act(async () =>
        root.render(
          <AgentAvatar
            data-public-agent-avatar="true"
            participant={{ id: 'reviewer', name: 'Reviewer', avatar: generated }}
          />,
        )
      )
      await vi.waitFor(() =>
        expect(
          dom.window.document.querySelector('[data-avatar-kind="generated"]')?.getAttribute('data-avatar-state'),
        ).toBe('resolved')
      )
      expect(dom.window.document.querySelector('.cxr-ui-agent-avatar>.cxa-avatar')).not.toBeNull()

      await act(async () =>
        root.render(
          <AgentAvatar
            participant={{
              id: 'reviewer',
              name: 'Reviewer',
              avatar: {
                kind: 'platform',
                provider: 'codex',
                identityRef: 'codex:agent.reviewer',
              } as never,
            }}
          />,
        )
      )
      const fallback = dom.window.document.querySelector<HTMLElement>('[data-avatar-kind="platform"]')!
      expect(fallback.dataset.avatarCode).toBe('unsupported-provider')
      expect(fallback.dataset.avatarState).toBe('fallback')
      expect(fallback.textContent).toBe('RE')
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('renders the attachment seat as disabled presentation with no command surface', async () => {
    const dom = installDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => root.render(<AttachmentPlaceholder aria-label="添加附件（暂不可用）" size={32} />))
      const button = dom.window.document.querySelector<HTMLButtonElement>('.cxr-ui-attachment-placeholder')!
      expect(button.disabled).toBe(true)
      expect(button.type).toBe('button')
      expect(button.getAttribute('aria-label')).toBe('添加附件（暂不可用）')
      expect(button.dataset.size).toBe('32')
      expect(button.querySelector('[data-host-icon="host:new"]')).not.toBeNull()
      expect(button.getAttribute('data-command')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('selects vertical sections with Arrow, Home, and End while skipping disabled tabs', async () => {
    const dom = installDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => root.render(<Rail layout="vertical" />))
      const tablist = dom.window.document.querySelector<HTMLElement>('[role="tablist"]')!
      expect(tablist.getAttribute('aria-orientation')).toBe('vertical')
      const identity = dom.window.document.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!
      await act(async () =>
        identity.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      )
      expect(dom.window.document.querySelector('[role="tabpanel"]')?.textContent).toBe('instructions')
      const instructions = dom.window.document.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!
      expect(dom.window.document.activeElement).toBe(instructions)
      await act(async () =>
        instructions.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
      )
      expect(dom.window.document.querySelector('[role="tabpanel"]')?.textContent).toBe('identity')
      const first = dom.window.document.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!
      await act(async () => first.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true })))
      expect(dom.window.document.querySelector('[role="tabpanel"]')?.textContent).toBe('instructions')
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('uses horizontal Arrow navigation in the narrow responsive layout', async () => {
    const dom = installDom(true)
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () => root.render(<Rail />))
      const tablist = dom.window.document.querySelector<HTMLElement>('[role="tablist"]')!
      expect(tablist.dataset.layout).toBe('horizontal')
      expect(tablist.getAttribute('aria-orientation')).toBe('horizontal')
      const identity = dom.window.document.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!
      await act(async () =>
        identity.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      )
      expect(dom.window.document.querySelector('[role="tabpanel"]')?.textContent).toBe('instructions')
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('sanitizes unsafe Markdown and preserves safe themed media and external-link fences', async () => {
    const dom = installDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          <PublicMarkdownViewer
            aria-label="Prompt Markdown"
            source={[
              '<picture>',
              '  <source media="(prefers-color-scheme: dark)" srcset="https://cdn.example/dark.svg">',
              '  <source media="(prefers-color-scheme: light)" srcset="https://cdn.example/light.svg">',
              '  <img alt="Agent" src="https://cdn.example/agent.png" onerror="alert(1)">',
              '</picture>',
              '',
              '[safe](https://example.com) [unsafe](javascript:alert(1))',
              '',
              '<script>alert(1)</script><iframe src="https://unsafe.invalid"></iframe>',
            ].join('\n')}
          />,
        )
      )
      const document = dom.window.document
      expect(document.querySelector('[aria-label="Prompt Markdown"]')).not.toBeNull()
      expect(document.querySelector('script')).toBeNull()
      expect(document.querySelector('iframe')).toBeNull()
      expect(document.querySelector('img')?.hasAttribute('onerror')).toBe(false)
      expect(document.querySelector('picture source[media="all"]')?.getAttribute('srcset')).toBe(
        'https://cdn.example/dark.svg',
      )
      const links = [...document.querySelectorAll<HTMLAnchorElement>('a')]
      expect(links[0]?.getAttribute('target')).toBe('_blank')
      expect(links[0]?.getAttribute('rel')).toBe('noopener noreferrer')
      expect(links[1]?.hasAttribute('href')).toBe(false)
      await act(async () => {
        document.documentElement.dataset.theme = 'light'
        await new Promise(resolve => dom.window.setTimeout(resolve, 0))
      })
      expect(document.querySelector('picture source[media="all"]')?.getAttribute('srcset')).toBe(
        'https://cdn.example/light.svg',
      )
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('wraps GFM Markdown tables in a scroll-safe container and preserves column alignment', async () => {
    const dom = installDom()
    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(
          <PublicMarkdownViewer
            aria-label="Table Markdown"
            source={[
              '| Name | Status | Latency |',
              '| :--- | :---: | ---: |',
              '| Alpha | Ready | 42ms |',
              '| Beta | Idle | 18ms |',
            ].join('\n')}
          />,
        )
      )
      const document = dom.window.document
      const wrap = document.querySelector('.cxr-markdown-table-wrap')
      expect(wrap).not.toBeNull()
      const table = wrap?.querySelector('table')
      expect(table).not.toBeNull()
      const headers = [...(table?.querySelectorAll<HTMLElement>('thead th') ?? [])]
      expect(headers).toHaveLength(3)
      expect(headers[1]?.style.textAlign).toBe('center')
      expect(headers[2]?.style.textAlign).toBe('right')
      const cells = [...(table?.querySelectorAll<HTMLElement>('tbody tr:first-child td') ?? [])]
      expect(cells).toHaveLength(3)
      expect(cells[1]?.style.textAlign).toBe('center')
      expect(cells[2]?.style.textAlign).toBe('right')
    } finally {
      await act(async () => root.unmount())
      dom.window.close()
    }
  })

  it('serializes extracted tables to Markdown, TSV, CSV, and safe HTML', () => {
    const dom = installDom()
    try {
      const container = dom.window.document.createElement('div')
      container.innerHTML = [
        '<table>',
        '<thead><tr><th align="left">内容</th><th style="text-align:center">状态</th><th style="text-align:right">耗时</th></tr></thead>',
        '<tbody>',
        '<tr><td>字段|更新, "全部"</td><td style="text-align:center">✅</td><td style="text-align:right">42ms</td></tr>',
        '<tr><td>&lt;script&gt;</td><td style="text-align:center">OK</td><td style="text-align:right">18ms</td></tr>',
        '</tbody>',
        '</table>',
      ].join('')
      const table = container.querySelector('table')!
      const data = extractTableData(table)
      expect(data.rowCount).toBe(2)
      expect(data.columnCount).toBe(3)
      expect(data.alignments).toEqual(['left', 'center', 'right'])
      expect(serializeTableToMarkdown(data)).toBe([
        '| 内容 | 状态 | 耗时 |',
        '| --- | :---: | ---: |',
        '| 字段\\|更新, "全部" | ✅ | 42ms |',
        '| <script> | OK | 18ms |',
      ].join('\n'))
      expect(serializeTableToTsv(data)).toBe([
        '内容\t状态\t耗时',
        '字段|更新, "全部"\t✅\t42ms',
        '<script>\tOK\t18ms',
      ].join('\n'))
      expect(serializeTableToCsv(data)).toBe([
        '内容,状态,耗时',
        '"字段|更新, ""全部""",✅,42ms',
        '<script>,OK,18ms',
      ].join('\r\n'))
      const html = serializeTableToHtml(data)
      expect(html).toContain('<th style="text-align:center">状态</th>')
      expect(html).toContain('<td style="text-align:right">42ms</td>')
      expect(html).toContain('&lt;script&gt;')
      expect(html).not.toContain('<script>')
    } finally {
      dom.window.close()
    }
  })

  it('computes deterministic table deep-link IDs and validates URL hash fragments', () => {
    const dom = installDom()
    try {
      const data = {
        headers: ['内容', '记录情况'],
        rows: [['四张表的字段及更新方式', '✅']],
        alignments: ['left', 'center'] as const,
        columnCount: 2,
        rowCount: 1,
      }
      const id1 = computeTableDeepLinkId(data)
      const id1Again = computeTableDeepLinkId(data)
      const id2 = computeTableDeepLinkId(data, 2)
      expect(id1).toMatch(/^t_[a-z0-9]+$/u)
      expect(id1Again).toBe(id1)
      expect(id2).toBe(`${id1}-2`)
      expect(parseTableDeepLinkHash(`#cx-table=${id1}`)).toBe(id1)
      expect(parseTableDeepLinkHash(`#cx-table=${encodeURIComponent(id2)}`)).toBe(id2)
      expect(parseTableDeepLinkHash('#cx-table=invalid!id')).toBeNull()
      expect(parseTableDeepLinkHash('#other=123')).toBeNull()
      expect(parseTableDeepLinkHash('')).toBeNull()
      expect(
        computeTableDeepLinkId({ headers: [], rows: [], alignments: [], columnCount: 0, rowCount: 0 }),
      ).toBe('')
    } finally {
      dom.window.close()
    }
  })

  it('supports outside-right gutter placement, crisp Host icons, More menu, copy link, and deep-link fullscreen', async () => {
    const dom = installDom()
    dom.window.document.documentElement.lang = 'zh-CN'
    Object.defineProperty(dom.window, 'innerWidth', { configurable: true, value: 1440 })
    const writeText = vi.fn().mockResolvedValue(undefined)
    const write = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(dom.window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText, write },
    })
    class MockClipboardItem {
      readonly items: Record<string, Blob>
      constructor(items: Record<string, Blob>) {
        this.items = items
      }
    }
    Object.defineProperty(dom.window, 'ClipboardItem', { configurable: true, value: MockClipboardItem })
    const origGetContext = dom.window.HTMLCanvasElement.prototype.getContext
    const origToBlob = dom.window.HTMLCanvasElement.prototype.toBlob
    const mockCtx = {
      font: '',
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      textBaseline: 'alphabetic',
      textAlign: 'left',
      measureText: (text: string) => ({ width: text.length * 8 }),
      scale: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      clip: vi.fn(),
      fillRect: vi.fn(),
      stroke: vi.fn(),
      fillText: vi.fn(),
    }
    dom.window.HTMLCanvasElement.prototype.getContext = vi.fn(() => mockCtx) as never
    dom.window.HTMLCanvasElement.prototype.toBlob = vi.fn(function mockToBlob(cb: BlobCallback) {
      cb(new Blob(['png-bytes'], { type: 'image/png' }))
    }) as never
    const createObjectURL = vi.fn(() => 'blob:https://host.invalid/table-csv')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(dom.window.URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(dom.window.URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
    let downloadedName: string | null = null
    const origClick = dom.window.HTMLAnchorElement.prototype.click
    dom.window.HTMLAnchorElement.prototype.click = function mockClick(this: HTMLAnchorElement) {
      downloadedName = this.download
    }
    const origGetRect = dom.window.HTMLElement.prototype.getBoundingClientRect
    let mockShellRight = 1000
    dom.window.HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.classList.contains('cxr-markdown-table-shell')) {
        return {
          x: 200,
          y: 100,
          left: 200,
          top: 100,
          right: mockShellRight,
          bottom: 300,
          width: mockShellRight - 200,
          height: 200,
          toJSON() {},
        } as DOMRect
      }
      return origGetRect.call(this)
    }

    const source = [
      '| 内容 | 记录情况 |',
      '| :--- | :---: |',
      '| 四张表的字段及更新方式 | ✅ |',
      '| 历史典型问题及判断示例 | ✅ |',
    ].join('\n')

    const root = createRoot(dom.window.document.getElementById('root')!)
    try {
      await act(async () =>
        root.render(<PublicMarkdownViewer aria-label="Interactive Table Markdown" source={source} />)
      )
      const doc = dom.window.document
      const shell = doc.querySelector<HTMLElement>('.cxr-markdown-table-shell')!
      expect(shell).not.toBeNull()
      expect(shell.dataset.actionsPlacement).toBe('outside')

      const toolbar = shell.querySelector('[role="toolbar"]')!
      expect(toolbar.querySelectorAll('button')).toHaveLength(3)
      const fullscreenIcon = shell.querySelector('[data-table-action="fullscreen"] [data-table-icon="fullscreen"] svg')
      expect(fullscreenIcon).not.toBeNull()
      expect(fullscreenIcon?.querySelectorAll('path')).toHaveLength(4)

      // Narrow space falls back to inside placement on resize
      mockShellRight = 1420
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.Event('resize'))
      })
      expect(shell.dataset.actionsPlacement).toBe('inside')

      // Copy Markdown from primary toolbar
      const copyMdBtn = shell.querySelector<HTMLButtonElement>('[data-table-action="copy-markdown"]')!
      await act(async () => {
        copyMdBtn.click()
        await new Promise(resolve => dom.window.setTimeout(resolve, 10))
      })
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(writeText.mock.calls[0]?.[0]).toContain('| 内容 | 记录情况 |')
      expect(writeText.mock.calls[0]?.[0]).toContain('| --- | :---: |')
      expect(copyMdBtn.dataset.copied).toBe('true')

      // Open More menu and verify crisp icons + actions
      const moreBtn = shell.querySelector<HTMLButtonElement>('[data-table-action="more"]')!
      await act(async () => {
        moreBtn.click()
      })
      const menu = doc.querySelector<HTMLElement>('.cxr-markdown-table-menu')!
      expect(menu).not.toBeNull()
      const tableIcon = menu.querySelector('[data-table-icon="table"] svg')
      expect(tableIcon).not.toBeNull()
      expect(tableIcon?.querySelectorAll('rect')).toHaveLength(1)
      expect(tableIcon?.querySelectorAll('path')).toHaveLength(3)
      const downloadIcon = menu.querySelector('[data-table-icon="download"] svg')
      expect(downloadIcon).not.toBeNull()
      expect(downloadIcon?.querySelectorAll('path')).toHaveLength(3)

      const copyTableItem = menu.querySelector<HTMLButtonElement>('[data-table-action="copy-table"]')!
      await act(async () => {
        copyTableItem.click()
        await new Promise(resolve => dom.window.setTimeout(resolve, 10))
      })
      expect(writeText.mock.calls.length + write.mock.calls.length).toBeGreaterThanOrEqual(2)

      // Copy as image from More menu
      await act(async () => {
        moreBtn.click()
      })
      const imageIcon = doc.querySelector('.cxr-markdown-table-menu [data-table-icon="image"] svg')
      expect(imageIcon).not.toBeNull()
      expect(imageIcon?.querySelectorAll('rect')).toHaveLength(1)
      expect(imageIcon?.querySelectorAll('circle')).toHaveLength(1)
      expect(imageIcon?.querySelectorAll('path')).toHaveLength(1)
      const writeCallsBeforeImage = write.mock.calls.length
      const copyImageItem = doc.querySelector<HTMLButtonElement>(
        '.cxr-markdown-table-menu [data-table-action="copy-image"]',
      )!
      await act(async () => {
        copyImageItem.click()
        await new Promise(resolve => dom.window.setTimeout(resolve, 20))
      })
      expect(write.mock.calls.length).toBe(writeCallsBeforeImage + 1)
      const menuImageItem = write.mock.calls.at(-1)?.[0]?.[0] as MockClipboardItem | undefined
      expect(menuImageItem?.items['image/png']?.type).toBe('image/png')

      // Export CSV from More menu
      await act(async () => {
        moreBtn.click()
      })
      const csvItem = doc.querySelector<HTMLButtonElement>(
        '.cxr-markdown-table-menu [data-table-action="download-csv"]',
      )!
      await act(async () => {
        csvItem.click()
        await new Promise(resolve => dom.window.setTimeout(resolve, 10))
      })
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(downloadedName).toBe('table.csv')
      expect(revokeObjectURL).toHaveBeenCalledTimes(1)

      // Copy deep link from More menu
      const tableId = shell.dataset.tableId!
      expect(tableId).toMatch(/^t_[a-z0-9]+$/u)
      await act(async () => {
        moreBtn.click()
      })
      const copyLinkItem = doc.querySelector<HTMLButtonElement>(
        '.cxr-markdown-table-menu [data-table-action="copy-link"]',
      )!
      await act(async () => {
        copyLinkItem.click()
        await new Promise(resolve => dom.window.setTimeout(resolve, 10))
      })
      const lastCopied = writeText.mock.calls.at(-1)?.[0]
      expect(lastCopied).toBe(`https://host.invalid/#cx-table=${tableId}`)

      // Open fullscreen lightbox viewer via button, test zoom + keyboard + backdrop click, close with Escape
      const fullscreenBtn = shell.querySelector<HTMLButtonElement>('[data-table-action="fullscreen"]')!
      await act(async () => {
        fullscreenBtn.click()
      })
      const viewer = doc.querySelector<HTMLElement>('.cxr-markdown-table-viewer[role="dialog"][aria-modal="true"]')
      expect(viewer).not.toBeNull()
      expect(doc.querySelector('.cxr-markdown-table-modal__panel')).toBeNull()
      expect(viewer?.querySelector('.cxr-markdown-table-viewer__header')).not.toBeNull()
      const stage = viewer?.querySelector<HTMLElement>('.cxr-markdown-table-viewer__stage')!
      const surface = viewer?.querySelector<HTMLElement>('.cxr-markdown-table-viewer__surface')!
      expect(stage).not.toBeNull()
      expect(surface).not.toBeNull()
      expect(viewer?.textContent).toContain('表格视图')
      expect(viewer?.textContent).toContain('2 行 × 2 列')
      expect(viewer?.dataset.scale).toBe('1.00')
      expect(viewer?.querySelector('.cxr-markdown-table-viewer__zoom-readout')?.textContent).toBe('100%')
      expect(viewer?.querySelector('table tbody')?.querySelectorAll('tr')).toHaveLength(2)
      expect(doc.body.style.overflow).toBe('hidden')

      // Zoom buttons update readout and data-scale
      const zoomInBtn = viewer!.querySelector<HTMLButtonElement>('[data-table-action="zoom-in"]')!
      const zoomOutBtn = viewer!.querySelector<HTMLButtonElement>('[data-table-action="zoom-out"]')!
      const zoomResetBtn = viewer!.querySelector<HTMLButtonElement>('[data-table-action="zoom-reset"]')!
      expect(zoomResetBtn.disabled).toBe(true)
      await act(async () => {
        zoomInBtn.click()
      })
      expect(viewer?.dataset.scale).toBe('1.15')
      expect(viewer?.querySelector('.cxr-markdown-table-viewer__zoom-readout')?.textContent).toBe('115%')
      expect(surface.style.getPropertyValue('--cx-table-zoom')).toBe('1.15')
      expect(zoomResetBtn.disabled).toBe(false)
      await act(async () => {
        zoomOutBtn.click()
      })
      expect(viewer?.dataset.scale).toBe('1.00')

      // Keyboard zoom shortcuts (+, -, 0)
      await act(async () => {
        doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '+', bubbles: true }))
      })
      expect(viewer?.querySelector('.cxr-markdown-table-viewer__zoom-readout')?.textContent).toBe('115%')
      await act(async () => {
        doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '-', bubbles: true }))
      })
      expect(viewer?.querySelector('.cxr-markdown-table-viewer__zoom-readout')?.textContent).toBe('100%')
      await act(async () => {
        doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '+', bubbles: true }))
      })
      expect(viewer?.dataset.scale).toBe('1.15')
      await act(async () => {
        doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '0', bubbles: true }))
      })
      expect(viewer?.dataset.scale).toBe('1.00')

      // Zooming out reaches 50% minimum and disables zoom-out button
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          zoomOutBtn.click()
        })
      }
      expect(viewer?.dataset.scale).toBe('0.50')
      expect(viewer?.querySelector('.cxr-markdown-table-viewer__zoom-readout')?.textContent).toBe('50%')
      expect(zoomOutBtn.disabled).toBe(true)
      await act(async () => {
        zoomResetBtn.click()
      })
      expect(viewer?.dataset.scale).toBe('1.00')

      // Wide horizontal overflow toggles sticky first-column + scroll-fade frame attributes
      const frame = viewer!.querySelector<HTMLElement>('.cxr-markdown-table-viewer__surface-frame')!
      Object.defineProperty(surface, 'scrollWidth', { configurable: true, value: 1800 })
      Object.defineProperty(surface, 'clientWidth', { configurable: true, value: 900 })
      Object.defineProperty(surface, 'scrollLeft', { configurable: true, writable: true, value: 0 })
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.Event('resize'))
      })
      expect(frame.dataset.overflowX).toBe('true')
      expect(frame.dataset.canScrollRight).toBe('true')
      expect(frame.dataset.scrolledX).toBeUndefined()
      await act(async () => {
        surface.scrollLeft = 120
        surface.dispatchEvent(new dom.window.Event('scroll'))
      })
      expect(frame.dataset.scrolledX).toBe('true')

      // Switching host theme while fullscreen viewer is open must not unmount it
      await act(async () => {
        doc.documentElement.dataset.theme = 'light'
        await new Promise(resolve => dom.window.setTimeout(resolve, 10))
      })
      expect(doc.querySelector('.cxr-markdown-table-viewer')).not.toBeNull()
      await act(async () => {
        doc.documentElement.dataset.theme = 'dark'
        await new Promise(resolve => dom.window.setTimeout(resolve, 10))
      })
      expect(doc.querySelector('.cxr-markdown-table-viewer')).not.toBeNull()

      // Copy as image from fullscreen lightbox toolbar
      const writeCallsBeforeViewerImage = write.mock.calls.length
      const viewerCopyImageBtn = viewer!.querySelector<HTMLButtonElement>('[data-table-action="copy-image"]')!
      await act(async () => {
        viewerCopyImageBtn.click()
        await new Promise(resolve => dom.window.setTimeout(resolve, 20))
      })
      expect(write.mock.calls.length).toBe(writeCallsBeforeViewerImage + 1)
      const viewerImageItem = write.mock.calls.at(-1)?.[0]?.[0] as MockClipboardItem | undefined
      expect(viewerImageItem?.items['image/png']?.type).toBe('image/png')
      expect(viewerCopyImageBtn.dataset.copied).toBe('true')

      // Clicking inside surface keeps viewer open; clicking empty stage closes it
      await act(async () => {
        surface.click()
      })
      expect(doc.querySelector('.cxr-markdown-table-viewer')).not.toBeNull()
      await act(async () => {
        stage.click()
      })
      expect(doc.querySelector('[role="dialog"]')).toBeNull()
      expect(doc.body.style.overflow).toBe('')

      // Re-mount directly with #cx-table=<id> hash -> opens straight into fullscreen, Escape clears hash
      await act(async () => root.unmount())
      dom.window.history.replaceState(null, '', `/#cx-table=${tableId}`)
      const root2 = createRoot(doc.getElementById('root')!)
      try {
        await act(async () =>
          root2.render(<PublicMarkdownViewer aria-label="Deep Link Table Markdown" source={source} />)
        )
        const deepDialog = doc.querySelector<HTMLElement>(
          '.cxr-markdown-table-viewer[role="dialog"][aria-modal="true"]',
        )
        expect(deepDialog).not.toBeNull()
        expect(deepDialog?.textContent).toContain('2 行 × 2 列')
        await act(async () => {
          doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        })
        expect(doc.querySelector('[role="dialog"]')).toBeNull()
        expect(dom.window.location.hash).toBe('')
      } finally {
        await act(async () => root2.unmount())
      }
    } finally {
      dom.window.HTMLCanvasElement.prototype.getContext = origGetContext
      dom.window.HTMLCanvasElement.prototype.toBlob = origToBlob
      dom.window.HTMLElement.prototype.getBoundingClientRect = origGetRect
      dom.window.HTMLAnchorElement.prototype.click = origClick
      dom.window.close()
    }
  })
})
