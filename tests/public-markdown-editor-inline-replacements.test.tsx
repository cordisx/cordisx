import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MarkdownEditorInlineReplacement, MarkdownEditorProps } from '../packages/cli/src/ui.js'
import { PublicMarkdownEditor } from '../packages/cli/src/renderer/host-ui/PublicMarkdownEditor.js'
import { createMarkdownEditorInlinePlugin } from '../packages/cli/src/renderer/host-ui/markdown-editor-inline-plugin.js'
import {
  applyStyleDeclarationsViaCssom,
  collectDomSelectionRects,
  installCspSafeOutputInnerHtml,
  rewriteInlineStyleAttributesToData,
  syncInlineReplacementStyles,
} from '../packages/cli/src/renderer/host-ui/markdown-editor-inline-dom.js'
import {
  computeInlineReplacementWidthPx,
  fitInlineDisplayText,
  measureDisplayTextWidthPx,
  sanitizeInlineCssLength,
  sanitizeInlineReplacements,
  sanitizeInlineText,
  toShikitorInlineReplacements,
} from '../packages/cli/src/renderer/host-ui/markdown-editor-inline-replacements.js'

const shikitor = vi.hoisted(() => ({ create: vi.fn() }))
vi.mock('@shikitor/core', () => ({
  create: shikitor.create,
  definePlugin: <T,>(plugin: T) => plugin,
}))
vi.mock('@shikitor/core/index.css', () => ({ default: '.shikitor{position:relative}' }))
vi.mock(
  '../packages/cli/src/renderer/host-ui/public-markdown-editor.css',
  () => ({ default: '.cxr-markdown-editor{position:relative}' }),
)

const globals = new Map<string, unknown>()
let root: Root | undefined
let dom: JSDOM | undefined

interface MockEditor {
  value: string
  options: Record<string, unknown>
  element: HTMLElement
  dispose: ReturnType<typeof vi.fn>
  updateOptions: ReturnType<typeof vi.fn>
}

const editors: MockEditor[] = []

function setupDom() {
  dom = new JSDOM('<!doctype html><html data-theme="dark"><body><div id="root"></div></body></html>', {
    url: 'https://host.invalid/',
  })
  const view = dom.window
  Object.defineProperties(view.HTMLElement.prototype, {
    attachEvent: { configurable: true, value() {} },
    detachEvent: { configurable: true, value() {} },
  })
  Object.defineProperties(view, {
    requestAnimationFrame: { value: (callback: FrameRequestCallback) => view.setTimeout(() => callback(0), 0) },
    cancelAnimationFrame: { value: (id: number) => view.clearTimeout(id) },
    matchMedia: { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
  })
  for (
    const [key, value] of Object.entries({
      window: view,
      document: view.document,
      HTMLElement: view.HTMLElement,
      HTMLTextAreaElement: view.HTMLTextAreaElement,
      Node: view.Node,
      Element: view.Element,
      MutationObserver: view.MutationObserver,
      IS_REACT_ACT_ENVIRONMENT: true,
    })
  ) {
    globals.set(key, Reflect.get(globalThis, key))
    Reflect.set(globalThis, key, value)
  }
  return view
}

async function mountEditor(initial: Partial<MarkdownEditorProps> = {}) {
  const view = setupDom()
  shikitor.create.mockImplementation(async (input: HTMLTextAreaElement, options: Record<string, unknown>) => {
    const element = view.document.createElement('div')
    element.className = 'shikitor shikitor--attached'
    input.before(element)
    const editor: MockEditor = {
      value: input.value,
      options,
      element,
      dispose: vi.fn(() => element.remove()),
      updateOptions: vi.fn((update: (options: Record<string, unknown>) => Record<string, unknown>) => {
        editor.options = update(editor.options)
        return Promise.resolve()
      }),
    }
    Object.defineProperty(editor, Symbol.dispose, { value: () => editor.dispose() })
    editors.push(editor)
    return editor
  })
  root = createRoot(view.document.getElementById('root')!)
  let props: MarkdownEditorProps = { value: '', onValueChange: vi.fn(), 'aria-label': 'Message', ...initial }
  const render = async (next: Partial<MarkdownEditorProps> = {}) => {
    props = { ...props, ...next }
    await act(async () => {
      root!.render(<PublicMarkdownEditor {...props} />)
    })
  }
  await render()
  return { view, render, input: view.document.querySelector('textarea')! }
}

function createPointerEvent(
  view: JSDOM['window'],
  type: string,
  init: { clientX?: number; clientY?: number; button?: number; detail?: number; pointerId?: number } = {},
) {
  const event = new view.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
    detail: init.detail ?? 1,
  })
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 })
  return event
}

afterEach(async () => {
  if (root !== undefined) await act(async () => root!.unmount())
  root = undefined
  dom?.window.close()
  dom = undefined
  for (const [key, value] of globals) {
    if (value === undefined) Reflect.deleteProperty(globalThis, key)
    else Reflect.set(globalThis, key, value)
  }
  globals.clear()
  editors.splice(0)
  vi.clearAllMocks()
})

describe('inline replacement sanitization and sizing', () => {
  it('sanitizes control characters, bidi overrides, and unsafe CSS lengths', () => {
    expect(sanitizeInlineText('  hello\r\n\tworld\u0000\u202e!  ', 100)).toBe('hello world!')
    expect(sanitizeInlineCssLength('140px')).toBe('140px')
    expect(sanitizeInlineCssLength('1.45em')).toBe('1.45em')
    expect(sanitizeInlineCssLength('120px; background: url(https://evil.invalid)')).toBeUndefined()
    expect(sanitizeInlineCssLength('var(--cx-danger)')).toBeUndefined()
    expect(sanitizeInlineCssLength('-20px')).toBeUndefined()
    expect(sanitizeInlineCssLength('9999px')).toBeUndefined()
  })

  it('sorts, de-overlaps, filters invalid ranges, and preserves plain attribute metadata', () => {
    const value = '前文 [[quote:a]] 中间 [[quote:b]] 后文'
    const firstStart = value.indexOf('[[quote:a]]')
    const firstEnd = firstStart + '[[quote:a]]'.length
    const secondStart = value.indexOf('[[quote:b]]')
    const secondEnd = secondStart + '[[quote:b]]'.length
    const items: MarkdownEditorInlineReplacement[] = [
      {
        id: 'b',
        start: secondStart,
        end: secondEnd,
        label: '<b>Second</b>',
        prefix: '❝',
        tone: 'quote',
        removable: true,
      },
      { id: 'overlap', start: firstStart + 2, end: firstEnd + 1, label: 'Overlap' },
      {
        id: 'a',
        start: firstStart,
        end: firstEnd,
        label: 'First\nLine',
        title: 'Quote\tA',
        inlineSize: '120px;color:red',
      },
      { id: 'oob', start: 0, end: 999, label: 'Out of bounds' },
      { id: 'empty', start: 5, end: 5, label: 'Empty' },
    ]
    const sanitized = sanitizeInlineReplacements(value, items)
    expect(sanitized.map(item => item.id)).toEqual(['a', 'b'])
    expect(sanitized[0]).toMatchObject({
      start: firstStart,
      end: firstEnd,
      label: 'First Line',
      title: 'Quote A',
      tone: 'neutral',
      interaction: 'atomic',
      blockSize: '1.55em',
      removable: false,
    })
    expect(sanitized[0]?.inlineSize).toMatch(/^\d+px$/)
    const shikitorItems = toShikitorInlineReplacements(sanitized)
    expect(shikitorItems).toHaveLength(2)
    expect(shikitorItems?.[1]?.properties).toMatchObject({
      class: 'cxr-md-inline-pill cxr-md-inline-pill--quote cxr-md-inline-pill--removable',
      'data-cx-inline-id': 'b',
      'data-cx-inline-tone': 'quote',
      'data-cx-inline-label': '<b>Second</b>',
      'data-cx-inline-prefix': '❝',
      'data-cx-inline-text': '❝ <b>Second</b>',
      'data-cx-inline-width': sanitized[1]?.inlineSize,
      'data-cx-inline-height': '1.55em',
      'data-cx-inline-removable': 'true',
    })
  })

  it('computes tighter widths for short labels and sizes truncated CJK quotes tightly without trailing dead gap', () => {
    const metrics = { fontSizePx: 14, fontFamily: 'sans-serif', fontWeight: '400' }
    const tiny = computeInlineReplacementWidthPx('a', false, metrics)
    const shortEn = computeInlineReplacementWidthPx('Hello', false, metrics)
    const shortZh = computeInlineReplacementWidthPx('引用测试文字', false, metrics)
    const shortZhRemovable = computeInlineReplacementWidthPx('引用测试文字', true, metrics)
    const longCjk = '这是一段非常非常长的引用内容用来验证最大宽度限制是否准确生效'
    const veryLong = computeInlineReplacementWidthPx(longCjk, true, metrics)
    expect(tiny).toBe(48)
    expect(shortEn).toBeGreaterThanOrEqual(48)
    expect(shortEn).toBeLessThan(120)
    expect(shortZh).toBeGreaterThan(shortEn)
    expect(shortZhRemovable).toBe(shortZh)
    expect(veryLong).toBeLessThan(240)
    expect(veryLong).toBeGreaterThan(200)

    const token = '[[quote:long-cjk]]'
    const fullLabel = '找到了！润威之前直接给你发过一些详细资料和截图记录'
    const fullTitle = `助手: ${fullLabel}`
    const sanitized = sanitizeInlineReplacements(
      token,
      [{ id: 'long-cjk', start: 0, end: token.length, prefix: '❝', label: fullLabel, title: fullTitle, tone: 'quote' }],
      metrics,
    )
    expect(sanitized).toHaveLength(1)
    const item = sanitized[0]!
    expect(item.label).toBe(fullLabel)
    expect(item.title).toBe(fullTitle)
    expect(item.displayText.endsWith('…')).toBe(true)
    expect(item.displayText.endsWith('……')).toBe(false)
    expect(item.displayText.startsWith('❝ 找到了！')).toBe(true)

    const expectedWidth = Math.ceil(measureDisplayTextWidthPx(item.displayText, metrics) + 6)
    expect(item.inlineSize).toBe(`${expectedWidth}px`)
    expect(expectedWidth).toBeLessThan(240)

    const shikitorItems = toShikitorInlineReplacements(sanitized)
    expect(shikitorItems?.[0]?.properties).toMatchObject({
      'data-cx-inline-label': fullLabel,
      'data-cx-inline-text': item.displayText,
      'data-cx-inline-width': `${expectedWidth}px`,
      title: fullTitle,
    })

    // Never splits UTF-16 surrogate pairs and trims trailing whitespace before ellipsis.
    const emojiLabel = '前文   🚀🌟🎉🔥💡🎯🧠🛠️📦✨🚀🌟🎉🔥💡🎯'
    const fittedEmoji = fitInlineDisplayText(emojiLabel, 90, metrics)
    expect(fittedEmoji.truncated).toBe(true)
    expect(fittedEmoji.text.endsWith('…')).toBe(true)
    expect(fittedEmoji.text.endsWith(' …')).toBe(false)
    expect(fittedEmoji.text.isWellFormed()).toBe(true)
  })

  it('merges DOM selection rects across pill and adjacent text into one uniform band per visual row', () => {
    const view = setupDom()
    const container = view.document.createElement('div')
    const output = view.document.createElement('div')
    const line = view.document.createElement('span')
    line.className = 'shikitor-output-line'
    line.dataset.line = '1'

    const value = '[[q:1]] 123\nsecond'
    const pill = view.document.createElement('span')
    pill.dataset.shikitorInlineReplacement = '0'
    pill.dataset.shikitorInlineReplacementInteraction = 'atomic'
    pill.dataset.shikitorSourceStart = '0'
    pill.dataset.shikitorSourceEnd = '7'
    pill.dataset.shikitorSourceText = '[[q:1]]'
    pill.textContent = '[[q:1]]'

    const textNode = view.document.createTextNode(' 123')
    line.append(pill, textNode)
    output.append(line)
    container.append(output)
    view.document.body.append(container)

    const makeRect = (left: number, top: number, width: number, height: number): DOMRect =>
      ({
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect

    container.getBoundingClientRect = () => makeRect(10, 20, 400, 60)
    // Pill height ~21.7px centered at y=30.85; text height ~17px centered at y=30.85.
    pill.getBoundingClientRect = () => makeRect(10, 20, 220, 21.7)
    const rangeProto = view.Range.prototype
    const originalGetClientRects = rangeProto.getClientRects
    rangeProto.getClientRects = function getClientRectsMock() {
      return [makeRect(231, 22.35, 32, 17)] as unknown as DOMRectList
    }

    const resolvePosition = (offset: number) => {
      const nl = value.indexOf('\n')
      if (offset <= nl) return { line: 1, character: offset, offset }
      return { line: 2, character: offset - nl - 1, offset }
    }
    const mockShikitor = {
      value,
      rawTextHelper: {
        resolvePosition,
        lineStart: ({ line: l }: { line: number }) => (l === 1 ? 0 : 12),
        lineEnd: ({ line: l }: { line: number }) => (l === 1 ? 11 : value.length),
      },
    }

    try {
      // Single visual row: pill [0..220] + text [221..253] -> 1 merged rect [0..253] at uniform lineHeight 21.
      const singleRow = collectDomSelectionRects(output, container, mockShikitor as never, 0, 11, 21)
      expect(singleRow).toHaveLength(1)
      expect(singleRow?.[0]?.left).toBeCloseTo(0, 4)
      expect(singleRow?.[0]?.width).toBeCloseTo(253, 4)
      expect(singleRow?.[0]?.height).toBe(21)
      expect(singleRow?.[0]?.top).toBeCloseTo(0.35, 2)

      // Wrapped across 2 visual rows -> 2 distinct uniform-height bands.
      rangeProto.getClientRects = function getWrappedClientRectsMock() {
        return [makeRect(231, 22.35, 32, 17), makeRect(10, 43.35, 90, 17)] as unknown as DOMRectList
      }
      const twoRows = collectDomSelectionRects(output, container, mockShikitor as never, 0, 11, 21)
      expect(twoRows).toHaveLength(2)
      expect(twoRows?.[0]).toMatchObject({ left: 0, width: 253, height: 21 })
      expect(twoRows?.[1]).toMatchObject({ left: 0, width: 90, height: 21 })
      expect(twoRows?.[1]!.top).toBeGreaterThan(twoRows?.[0]!.top + 18)
    } finally {
      rangeProto.getClientRects = originalGetClientRects
    }
  })
})

describe('PublicMarkdownEditor inlineReplacements lifecycle', () => {
  it('keeps plugins empty when inlineReplacements is omitted and toggles plugin lazily without recreating', async () => {
    const ui = await mountEditor({ value: '前文 [[q:1]] 后文' })
    expect(shikitor.create).toHaveBeenCalledTimes(1)
    expect(editors[0]?.options.plugins).toEqual([])
    expect(editors[0]?.options.inlineReplacements).toBeUndefined()

    const start = '前文 '.length
    const end = start + '[[q:1]]'.length
    await ui.render({
      inlineReplacements: [{ id: 'q1', start, end, label: '引用内容', prefix: '❝', tone: 'quote', removable: true }],
    })
    expect(shikitor.create).toHaveBeenCalledTimes(1)
    const activePlugins = editors[0]?.options.plugins as unknown[]
    expect(activePlugins).toHaveLength(1)
    expect(editors[0]?.options.inlineReplacements).toHaveLength(1)
    const installedPlugin = activePlugins[0]

    // Updating offsets while active reuses the exact same plugin reference.
    await ui.render({
      value: '更新前文 [[q:1]] 后文',
      inlineReplacements: [{
        id: 'q1',
        start: 5,
        end: 12,
        label: '引用内容',
        prefix: '❝',
        tone: 'quote',
        removable: true,
      }],
    })
    expect((editors[0]?.options.plugins as unknown[])[0]).toBe(installedPlugin)

    // Removing all inlineReplacements restores empty plugins array so less-dom can resume.
    await ui.render({ inlineReplacements: [] })
    expect(editors[0]?.options.plugins).toEqual([])
    expect(editors[0]?.options.inlineReplacements).toBeUndefined()
    expect(shikitor.create).toHaveBeenCalledTimes(1)
  })
})

describe('markdown editor inline-replacement plugin (attached mode)', () => {
  function createAttachedHarness(
    value: string,
    pillRange: { start: number; end: number },
    platform: 'macos' | 'linux' = 'macos',
  ) {
    const view = setupDom()
    const wrapper = view.document.createElement('div')
    wrapper.className = 'cxr-markdown-editor'
    const target = view.document.createElement('div')
    target.className = 'shikitor shikitor--attached'
    const container = view.document.createElement('div')
    container.className = 'shikitor-container'
    const output = view.document.createElement('div')
    output.className = 'shikitor-output'
    const pill = view.document.createElement('span')
    pill.className = 'cxr-md-inline-pill shikitor-inline-replacement'
    pill.dataset.shikitorInlineReplacement = '0'
    pill.dataset.shikitorInlineReplacementInteraction = 'atomic'
    pill.dataset.shikitorSourceStart = String(pillRange.start)
    pill.dataset.shikitorSourceEnd = String(pillRange.end)
    pill.dataset.shikitorSourceText = value.slice(pillRange.start, pillRange.end)
    pill.dataset.cxInlineId = 'q-1'
    pill.dataset.cxInlineRemovable = 'true'
    pill.dataset.cxInlineWidth = '186px'
    pill.dataset.cxInlineHeight = '1.55em'
    pill.textContent = value.slice(pillRange.start, pillRange.end)
    pill.getBoundingClientRect = () =>
      ({ left: 40, top: 6, right: 160, bottom: 26, width: 120, height: 20, x: 40, y: 6, toJSON: () => ({}) }) as DOMRect
    output.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 400, bottom: 40, width: 400, height: 40, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    container.getBoundingClientRect = output.getBoundingClientRect
    output.append(pill)
    container.append(output)
    target.append(container)

    const input = view.document.createElement('textarea')
    input.value = value
    wrapper.append(target, input)
    view.document.body.append(wrapper)

    const callbacks = {
      onHover: vi.fn(),
      onClick: vi.fn(),
      onRemove: vi.fn(),
      onValueChange: vi.fn(),
      onLayoutChange: vi.fn(),
    }

    const resolvePosition = (offset: number) => ({ line: 1, character: offset, offset })
    const mockShikitor = {
      element: target,
      inputElement: input,
      input: { platform },
      get value() {
        return input.value
      },
      cursor: resolvePosition(0),
      optionsRef: { current: { cursor: resolvePosition(0) } },
      selectionsRef: { current: [] as unknown[] },
      rawTextHelper: {
        resolvePosition,
        line: () => input.value,
        lineStart: () => 0,
        lineEnd: () => input.value.length,
      },
      _getCursorAbsolutePosition: (cursor: { offset: number }) => ({ x: cursor.offset * 8, y: 0 }),
    }

    const plugin = createMarkdownEditorInlinePlugin(() => callbacks)
    const dispose = plugin.apply({
      shikitor: mockShikitor,
      on: () => () => {},
    } as never) as () => void

    return { view, input, target, pill, callbacks, dispose }
  }

  it('jumps across atomic pills on ArrowLeft/ArrowRight and deletes atomically on Backspace/Delete', () => {
    const value = '前文 [[q:1]] 后文'
    const start = 3
    const end = 10
    const harness = createAttachedHarness(value, { start, end })
    harness.input.focus()

    // ArrowRight at start jumps straight to end.
    harness.input.setSelectionRange(start, start)
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    )
    expect(harness.input.selectionStart).toBe(end)
    expect(harness.input.selectionEnd).toBe(end)

    // ArrowLeft at end jumps straight back to start.
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }),
    )
    expect(harness.input.selectionStart).toBe(start)
    expect(harness.input.selectionEnd).toBe(start)

    // Caret placed inside the pill normalizes out to nearest boundary on select.
    harness.input.setSelectionRange(start + 1, start + 1)
    harness.input.dispatchEvent(new harness.view.Event('select', { bubbles: true }))
    expect(harness.input.selectionStart).toBe(start)

    // Backspace immediately after pill deletes entire pill in 1 keypress.
    harness.input.setSelectionRange(end, end)
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }),
    )
    expect(harness.input.value).toBe('前文  后文')
    expect(harness.callbacks.onValueChange).toHaveBeenCalledWith('前文  后文')
    harness.dispose()

    // Delete immediately before pill deletes entire pill in 1 keypress.
    const harness2 = createAttachedHarness(value, { start, end })
    harness2.input.focus()
    harness2.input.setSelectionRange(start, start)
    harness2.input.dispatchEvent(
      new harness2.view.KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }),
    )
    expect(harness2.input.value).toBe('前文  后文')
    expect(harness2.callbacks.onValueChange).toHaveBeenCalledWith('前文  后文')
    harness2.dispose()
  })

  it('handles Cmd/Opt/Ctrl/Home/End cursor navigation and atomic-safe range deletion without corrupting pills', () => {
    const pill = '[[quote:9f8c7b6a-5432-4109-8765-43210fedcba9]]'
    const value = `前文 ${pill} 后文\n第二行`
    const start = 3
    const end = start + pill.length
    const line1End = value.indexOf('\n')
    const harness = createAttachedHarness(value, { start, end }, 'macos')
    harness.input.focus()

    // Cmd+Right jumps to end of line 1 (past pill AND trailing text).
    harness.input.setSelectionRange(0, 0)
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'ArrowRight', metaKey: true, bubbles: true, cancelable: true }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd]).toEqual([line1End, line1End])

    // Cmd+Left jumps back to offset 0 (not trapped at pill end).
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'ArrowLeft', metaKey: true, bubbles: true, cancelable: true }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd]).toEqual([0, 0])

    // Shift+Cmd+Right selects entire line 1 including pill and trailing text.
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', {
        key: 'ArrowRight',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd, harness.input.selectionDirection]).toEqual([
      0,
      line1End,
      'forward',
    ])

    // Shift+Cmd+Left from line 1 end selects entire line 1 backward.
    harness.input.setSelectionRange(line1End, line1End)
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd, harness.input.selectionDirection]).toEqual([
      0,
      line1End,
      'backward',
    ])

    // Opt+Left right after pill jumps cleanly to pill start (never trapped at end).
    harness.input.setSelectionRange(end, end)
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd]).toEqual([start, start])

    // Opt+Right right before pill jumps cleanly to pill end.
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd]).toEqual([end, end])

    // Cmd+Down / Cmd+Up jump to document end / start.
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'ArrowDown', metaKey: true, bubbles: true, cancelable: true }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd]).toEqual([value.length, value.length])
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'ArrowUp', metaKey: true, bubbles: true, cancelable: true }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd]).toEqual([0, 0])

    // Ctrl+E / Ctrl+A jump to logical line end / start.
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'e', ctrlKey: true, bubbles: true, cancelable: true }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd]).toEqual([line1End, line1End])
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }),
    )
    expect([harness.input.selectionStart, harness.input.selectionEnd]).toEqual([0, 0])

    // Cmd+Backspace at line 1 end deletes entire line 1 cleanly without slicing raw [[quote:...]] markup.
    harness.input.setSelectionRange(line1End, line1End)
    harness.input.dispatchEvent(
      new harness.view.KeyboardEvent('keydown', { key: 'Backspace', metaKey: true, bubbles: true, cancelable: true }),
    )
    expect(harness.input.value).toBe('\n第二行')
    expect(harness.input.selectionStart).toBe(0)
    harness.dispose()

    // Opt+Backspace right after pill deletes only the pill atomically; Opt+Delete before pill deletes pill atomically.
    const harnessWordDel = createAttachedHarness(`前文 ${pill} 后文`, { start, end }, 'macos')
    harnessWordDel.input.focus()
    harnessWordDel.input.setSelectionRange(end, end)
    harnessWordDel.input.dispatchEvent(
      new harnessWordDel.view.KeyboardEvent('keydown', {
        key: 'Backspace',
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(harnessWordDel.input.value).toBe('前文  后文')
    expect(harnessWordDel.input.selectionStart).toBe(start)
    harnessWordDel.dispose()

    // Non-macOS (Linux/Windows): Ctrl+Left/Right, Home/End, Ctrl+Backspace work atomically.
    const linuxHarness = createAttachedHarness(`前文 ${pill} 后文`, { start, end }, 'linux')
    linuxHarness.input.focus()
    linuxHarness.input.setSelectionRange(end, end)
    linuxHarness.input.dispatchEvent(
      new linuxHarness.view.KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(linuxHarness.input.selectionStart).toBe(start)
    linuxHarness.input.dispatchEvent(
      new linuxHarness.view.KeyboardEvent('keydown', {
        key: 'End',
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(linuxHarness.input.selectionStart).toBe(`前文 ${pill} 后文`.length)
    linuxHarness.input.setSelectionRange(end, end)
    linuxHarness.input.dispatchEvent(
      new linuxHarness.view.KeyboardEvent('keydown', {
        key: 'Backspace',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    expect(linuxHarness.input.value).toBe('前文  后文')
    linuxHarness.dispose()
  })

  it('fires hover, click, and remove callbacks cleanly with atomic caret placement', () => {
    const value = '前文 [[q:1]] 后文'
    const start = 3
    const end = 10
    const harness = createAttachedHarness(value, { start, end })

    // Hover pill body.
    harness.input.dispatchEvent(createPointerEvent(harness.view, 'pointermove', { clientX: 80, clientY: 16 }))
    expect(harness.callbacks.onHover).toHaveBeenCalledWith('q-1', { left: 40, top: 6, width: 120, height: 20 })
    expect(harness.pill.dataset.cxInlineHover).toBe('true')
    expect(harness.pill.dataset.cxInlineRemoveHover).toBeUndefined()
    expect(harness.input.dataset.cxInlineCursor).toBe('pointer')

    // Click right half of pill body -> places caret at pill end + fires onClick.
    harness.input.dispatchEvent(createPointerEvent(harness.view, 'pointerdown', { clientX: 115, clientY: 16 }))
    harness.input.dispatchEvent(createPointerEvent(harness.view, 'pointerup', { clientX: 115, clientY: 16 }))
    expect(harness.input.selectionStart).toBe(end)
    expect(harness.input.selectionEnd).toBe(end)
    expect(harness.callbacks.onClick).toHaveBeenCalledWith('q-1', { left: 40, top: 6, width: 120, height: 20 })
    expect(harness.callbacks.onRemove).not.toHaveBeenCalled()

    // Hover remove zone (rightmost 20px: 140..160) & click -> fires onRemove, not onClick.
    harness.callbacks.onClick.mockClear()
    harness.input.dispatchEvent(createPointerEvent(harness.view, 'pointermove', { clientX: 152, clientY: 16 }))
    expect(harness.pill.dataset.cxInlineRemoveHover).toBe('true')
    harness.input.dispatchEvent(createPointerEvent(harness.view, 'pointerdown', { clientX: 152, clientY: 16 }))
    harness.input.dispatchEvent(createPointerEvent(harness.view, 'pointerup', { clientX: 152, clientY: 16 }))
    expect(harness.callbacks.onRemove).toHaveBeenCalledWith('q-1')
    expect(harness.callbacks.onClick).not.toHaveBeenCalled()

    // Moving outside clears hover.
    harness.input.dispatchEvent(createPointerEvent(harness.view, 'pointerleave'))
    expect(harness.callbacks.onHover).toHaveBeenLastCalledWith(undefined)
    harness.dispose()
  })

  it('syncs data-cx-inline-width/height to CSS custom properties via CSSOM on mount and mutation', async () => {
    const value = '前文 [[q:1]] 后文'
    const harness = createAttachedHarness(value, { start: 3, end: 10 })
    expect(harness.pill.style.getPropertyValue('--shikitor-inline-replacement-size')).toBe('186px')
    expect(harness.pill.style.getPropertyValue('--shikitor-inline-replacement-block-size')).toBe('1.55em')

    harness.pill.dataset.cxInlineWidth = '214px'
    harness.pill.dataset.cxInlineHeight = '22px'
    await new Promise(resolve => harness.view.setTimeout(resolve, 10))
    expect(harness.pill.style.getPropertyValue('--shikitor-inline-replacement-size')).toBe('214px')
    expect(harness.pill.style.getPropertyValue('--shikitor-inline-replacement-block-size')).toBe('22px')

    // Rejects invalid CSS lengths in data attributes.
    harness.pill.dataset.cxInlineWidth = '120px; background: url(https://evil.invalid)'
    syncInlineReplacementStyles(harness.pill.parentElement!)
    expect(harness.pill.style.getPropertyValue('--shikitor-inline-replacement-size')).toBe('214px')
    harness.dispose()
  })

  it('commits output.innerHTML through CSSOM without injecting raw style attributes and filters unsafe values', () => {
    const view = setupDom()
    const output = view.document.createElement('div')
    view.document.body.append(output)
    const onCommit = vi.fn()
    const dispose = installCspSafeOutputInnerHtml(output, onCommit)

    output.innerHTML =
      '<pre class="shiki" style="background-color:#24292e;color:#e1e4e8"><code><span class="line shikitor-output-line" data-line="1"><span class="shikitor-output-token" style="color:#79b8ff;background-image:url(https://evil.invalid)">前文 </span><span class="cxr-md-inline-pill shikitor-inline-replacement" data-shikitor-inline-replacement="0" data-cx-inline-width="196px" data-cx-inline-height="1.55em" style="--shikitor-inline-replacement-size:196px;--shikitor-inline-replacement-block-size:1.55em">[[q:1]]</span></span></code></pre>'

    expect(onCommit).toHaveBeenCalledTimes(1)
    const token = output.querySelector<HTMLElement>('.shikitor-output-token')!
    const pill = output.querySelector<HTMLElement>('.shikitor-inline-replacement')!
    expect(token.style.getPropertyValue('color')).toBe('rgb(121, 184, 255)')
    expect(token.style.getPropertyValue('background-image')).toBe('')
    expect(pill.style.getPropertyValue('--shikitor-inline-replacement-size')).toBe('196px')
    expect(pill.style.getPropertyValue('--shikitor-inline-replacement-block-size')).toBe('1.55em')

    const extra = view.document.createElement('span')
    applyStyleDeclarationsViaCssom(extra, 'color: #fff; --cx-ok: 12px; background: expression(alert(1))')
    expect(extra.style.getPropertyValue('color')).toBe('rgb(255, 255, 255)')
    expect(extra.style.getPropertyValue('--cx-ok')).toBe('12px')
    expect(extra.style.getPropertyValue('background')).toBe('')

    expect(
      rewriteInlineStyleAttributesToData(
        '<span data-style="keep" style="color:#fff">literal style="untouched"</span>',
      ),
    ).toBe('<span data-style="keep" data-cx-csp-style="color:#fff">literal style="untouched"</span>')
    expect(output.querySelector('[data-cx-csp-style]')).toBeNull()

    dispose()
    expect(Object.prototype.hasOwnProperty.call(output, 'innerHTML')).toBe(false)
  })
})
