import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'
import type { Shikitor } from '@shikitor/core'
import {
  ATTACHED_CARET_AFFINITY_SYMBOL,
  ATTACHED_CARET_GEOMETRY_SYMBOL,
  type CaretInlineReplacementSpan,
  computeImeAlignmentOffset,
  installAttachedCaretGeometry,
  isImePreAlignKeyDown,
  rebaseInlineReplacementsForLiveValue,
  resolveCompositionAnchorOffset,
  resolveLiveLineBounds,
  syncAttachedScrollTop,
} from '../packages/cli/src/renderer/host-ui/markdown-editor-caret-geometry.js'
import {
  classifyCursorShortcut,
  isApplePlatform,
  isModifierOnlyKey,
  isVisualLineEndShortcut,
  resolveVisualRowIndexForOffset,
  resolveVisualWordOffset,
} from '../packages/cli/src/renderer/host-ui/markdown-editor-keyboard-nav.js'

describe('resolveLiveLineBounds', () => {
  it('computes exact line, character, lineStart, lineEnd, and lineCount across newlines and empty lines', () => {
    expect(resolveLiveLineBounds('', 0)).toEqual({
      line: 1,
      character: 0,
      lineStart: 0,
      lineEnd: 0,
      lineCount: 1,
    })

    expect(resolveLiveLineBounds('hello\n', 6)).toEqual({
      line: 2,
      character: 0,
      lineStart: 6,
      lineEnd: 6,
      lineCount: 2,
    })

    expect(resolveLiveLineBounds('hello\n\nworld', 6)).toEqual({
      line: 2,
      character: 0,
      lineStart: 6,
      lineEnd: 6,
      lineCount: 3,
    })

    expect(resolveLiveLineBounds('hello\n\nworld', 9)).toEqual({
      line: 3,
      character: 2,
      lineStart: 7,
      lineEnd: 12,
      lineCount: 3,
    })

    // Clamps out-of-range offsets cleanly.
    expect(resolveLiveLineBounds('abc', 99)).toEqual({
      line: 1,
      character: 3,
      lineStart: 0,
      lineEnd: 3,
      lineCount: 1,
    })
  })
})

describe('rebaseInlineReplacementsForLiveValue', () => {
  const token1 = '[[quote:11111111-1111-1111-1111-111111111111]]'
  const token2 = '[[quote:22222222-2222-2222-2222-222222222222]]'
  const baseValue = `前文 ${token1} 中间 ${token2} 后文`
  const span1Start = baseValue.indexOf(token1)
  const span2Start = baseValue.indexOf(token2)
  const baseSpans: readonly CaretInlineReplacementSpan[] = [
    {
      start: span1Start,
      end: span1Start + token1.length,
      inlineSize: '180px',
      blockSize: '1.55em',
      sourceText: token1,
    },
    {
      start: span2Start,
      end: span2Start + token2.length,
      inlineSize: '160px',
      blockSize: '1.55em',
      sourceText: token2,
    },
  ]

  it('preserves ranges when typing after pills', () => {
    const next = `${baseValue} 追加`
    const rebased = rebaseInlineReplacementsForLiveValue(next, baseValue, baseSpans)
    expect(rebased.map(item => [item.start, item.end])).toEqual([
      [span1Start, span1Start + token1.length],
      [span2Start, span2Start + token2.length],
    ])
  })

  it('shifts ranges by edit delta when inserting or deleting before pills', () => {
    const inserted = `新增${baseValue}`
    const rebasedInsert = rebaseInlineReplacementsForLiveValue(inserted, baseValue, baseSpans)
    expect(rebasedInsert.map(item => [item.start, item.end])).toEqual([
      [span1Start + 2, span1Start + token1.length + 2],
      [span2Start + 2, span2Start + token2.length + 2],
    ])

    const deleted = baseValue.slice(2)
    const rebasedDelete = rebaseInlineReplacementsForLiveValue(deleted, baseValue, baseSpans)
    expect(rebasedDelete.map(item => [item.start, item.end])).toEqual([
      [span1Start - 2, span1Start + token1.length - 2],
      [span2Start - 2, span2Start + token2.length - 2],
    ])
  })

  it('keeps first pill fixed and shifts second pill when typing between them', () => {
    const middleInsert = `前文 ${token1} 中间新增 ${token2} 后文`
    const rebased = rebaseInlineReplacementsForLiveValue(middleInsert, baseValue, baseSpans)
    expect(rebased.map(item => [item.start, item.end])).toEqual([
      [span1Start, span1Start + token1.length],
      [span2Start + 2, span2Start + token2.length + 2],
    ])
  })

  it('drops a pill whose source token was deleted or mutated', () => {
    const removedFirst = `前文  中间 ${token2} 后文`
    const rebased = rebaseInlineReplacementsForLiveValue(removedFirst, baseValue, baseSpans)
    expect(rebased).toHaveLength(1)
    expect(removedFirst.slice(rebased[0]!.start, rebased[0]!.end)).toBe(token2)
  })
})

describe('installAttachedCaretGeometry', () => {
  it('installs outside options.plugins, normalizes corrupted cursor objects, syncs scroll, and disposes cleanly', () => {
    const dom = new JSDOM('<!doctype html><body><div></div></body>')
    const doc = dom.window.document
    const wrapper = doc.querySelector('div')!
    const target = doc.createElement('div')
    target.className = 'shikitor shikitor--attached'
    const container = doc.createElement('div')
    container.className = 'shikitor-container'
    const output = doc.createElement('div')
    output.className = 'shikitor-output'
    container.append(output)
    target.append(container)
    const input = doc.createElement('textarea')
    input.value = 'hello\n'
    wrapper.append(target, input)

    const fallbackGetCursor = vi.fn(() => ({ x: 12, y: 24 }))
    const optionsRef = {
      current: {
        plugins: [] as unknown[],
        cursor: { offset: 6, line: 2, character: 1 } as unknown,
      },
    }
    const mockEditor = {
      element: target,
      inputElement: input,
      cursor: { offset: 6, line: 2, character: 1 },
      optionsRef,
      _getCursorAbsolutePosition: fallbackGetCursor,
    } as unknown as Shikitor & {
      [ATTACHED_CARET_GEOMETRY_SYMBOL]?: boolean
      _getCursorAbsolutePosition: (...args: unknown[]) => unknown
    }

    input.focus()
    input.setSelectionRange(6, 6)
    const controller = installAttachedCaretGeometry(input, mockEditor)

    expect(optionsRef.current.plugins).toEqual([])
    expect(mockEditor[ATTACHED_CARET_GEOMETRY_SYMBOL]).toBe(true)
    // Normalizes corrupted { offset: 6, line: 2, character: 1 } object to numeric offset 6.
    expect(optionsRef.current.cursor).toBe(6)

    // Scroll updates CSS vars and output.scrollTop synchronously without 10ms lag.
    input.scrollTop = 44
    input.dispatchEvent(new dom.window.Event('scroll'))
    expect(target.style.getPropertyValue('--shikitor-scroll-t')).toBe('44px')
    expect(output.scrollTop).toBe(44)

    controller.dispose()
    expect(mockEditor[ATTACHED_CARET_GEOMETRY_SYMBOL]).toBeUndefined()
    expect(doc.querySelector('[data-cordisx-caret-mirror]')).toBeNull()
    dom.window.close()
  })

  it('clamps phantom hidden-textarea scrollTop when collapsed pills fit without vertical overflow', () => {
    const dom = new JSDOM(
      '<!doctype html><body><div class="shikitor"><div class="shikitor-output"></div></div><textarea></textarea></body>',
    )
    const doc = dom.window.document
    const target = doc.querySelector<HTMLElement>('.shikitor')!
    const output = doc.querySelector<HTMLElement>('.shikitor-output')!
    const input = doc.querySelector<HTMLTextAreaElement>('textarea')!

    output.dataset.renderKind = 'html'
    input.style.overflowY = 'hidden'
    input.scrollTop = 12
    const clampedHidden = syncAttachedScrollTop(input, target, output, true)
    expect(clampedHidden).toBe(0)
    expect(input.scrollTop).toBe(0)
    expect(output.scrollTop).toBe(0)
    expect(target.style.getPropertyValue('--shikitor-scroll-t')).toBe('0px')

    // Even with overflowY='auto', clamp to output's visual scroll range.
    input.style.overflowY = 'auto'
    Object.defineProperty(output, 'scrollHeight', { configurable: true, value: 80 })
    Object.defineProperty(output, 'clientHeight', { configurable: true, value: 60 })
    input.scrollTop = 48
    const clampedAuto = syncAttachedScrollTop(input, target, output, true)
    expect(clampedAuto).toBe(20)
    expect(input.scrollTop).toBe(20)
    expect(target.style.getPropertyValue('--shikitor-scroll-t')).toBe('20px')
    dom.window.close()
  })

  it('pins cordis@4.0.0-rc.9 in cordisx runtime dependencies so @shikitor/core plugins keep Fiber.prototype.await()', () => {
    const cliManifest = JSON.parse(
      readFileSync(new URL('../packages/cli/package.json', import.meta.url), 'utf8'),
    ) as { dependencies?: Record<string, string> }
    expect(cliManifest.dependencies?.cordis).toBe('4.0.0-rc.9')
  })
})

describe('IME alignment geometry', () => {
  it('computes negative, positive, vertical, scroll-adjusted, and epsilon-snapped dx/dy offsets', () => {
    // Pill narrower than raw token (e.g. 240px pill vs 340px [[quote:uuid]]): shifts textarea left.
    expect(
      computeImeAlignmentOffset({
        visualX: 240,
        visualY: 0,
        visualScrollLeft: 0,
        visualScrollTop: 0,
        nativeX: 340,
        nativeY: 0,
        nativeScrollLeft: 0,
        nativeScrollTop: 0,
      }),
    ).toEqual({ dx: -100, dy: 0 })

    // Pill wider than short token (e.g. 200px pill vs 45px [[q:1]]): shifts textarea right.
    expect(
      computeImeAlignmentOffset({
        visualX: 200,
        visualY: 0,
        visualScrollLeft: 0,
        visualScrollTop: 0,
        nativeX: 45,
        nativeY: 0,
        nativeScrollLeft: 0,
        nativeScrollTop: 0,
      }),
    ).toEqual({ dx: 155, dy: 0 })

    // Multi-line vertical drift: native wrapped an extra row above line 2 (dy < 0) and vice versa (dy > 0).
    expect(
      computeImeAlignmentOffset({
        visualX: 12,
        visualY: 22,
        visualScrollLeft: 0,
        visualScrollTop: 0,
        nativeX: 12,
        nativeY: 44,
        nativeScrollLeft: 0,
        nativeScrollTop: 0,
      }),
    ).toEqual({ dx: 0, dy: -22 })

    expect(
      computeImeAlignmentOffset({
        visualX: 12,
        visualY: 44,
        visualScrollLeft: 0,
        visualScrollTop: 10,
        nativeX: 12,
        nativeY: 22,
        nativeScrollLeft: 0,
        nativeScrollTop: 4,
      }),
    ).toEqual({ dx: 0, dy: 16 })

    // Sub-0.5px jitter snaps to zero so transform does not activate spuriously.
    expect(
      computeImeAlignmentOffset({
        visualX: 100.2,
        visualY: 22.3,
        visualScrollLeft: 0,
        visualScrollTop: 0,
        nativeX: 100,
        nativeY: 22,
        nativeScrollLeft: 0,
        nativeScrollTop: 0,
      }),
    ).toEqual({ dx: 0, dy: 0 })
  })

  it('resolves composition anchor offset across pre-mutation updates and post-mutation inputs', () => {
    const token = '[[quote:557c3025-6669-418a-93d6-2b1e7e2999a8]]'
    // Pre-mutation compositionupdate (value not yet updated with composing text).
    expect(resolveCompositionAnchorOffset(token, token.length, token.length, token.length, 'ni')).toBe(token.length)
    // Post-mutation input (composing text inserted at tracked start).
    const withPinyin = `${token}s'd'sa'da's`
    expect(
      resolveCompositionAnchorOffset(withPinyin, withPinyin.length, withPinyin.length, token.length, "s'd'sa'da's"),
    ).toBe(token.length)
    // Missing tracked start derives from selectionEnd - data.length.
    expect(
      resolveCompositionAnchorOffset(withPinyin, withPinyin.length, withPinyin.length, undefined, "s'd'sa'da's"),
    ).toBe(token.length)
    expect(isImePreAlignKeyDown({ key: 'Process', keyCode: 0, isComposing: false })).toBe(true)
    expect(isImePreAlignKeyDown({ key: 'a', keyCode: 229, isComposing: false })).toBe(true)
    expect(isImePreAlignKeyDown({ key: 'a', keyCode: 65, isComposing: true })).toBe(true)
    expect(isImePreAlignKeyDown({ key: 'a', keyCode: 65, isComposing: false })).toBe(false)
  })

  it('pre-aligns, tracks composition dx/dy across narrow/wide/multiline pills, and resets on end, blur, pointerdown, non-composing keyup, and dispose', () => {
    const dom = new JSDOM('<!doctype html><body><div class="cxr-markdown-editor"></div></body>')
    const win = dom.window
    const doc = win.document
    const wrapper = doc.querySelector<HTMLElement>('.cxr-markdown-editor')!
    const target = doc.createElement('div')
    target.className = 'shikitor shikitor--attached'
    const container = doc.createElement('div')
    container.className = 'shikitor-container'
    const output = doc.createElement('div')
    output.className = 'shikitor-output'
    container.append(output)
    target.append(container)
    const input = doc.createElement('textarea')
    input.className = 'cxr-markdown-editor__input'
    input.style.lineHeight = '22px'
    input.style.whiteSpace = 'pre-wrap'
    input.style.padding = '6px'
    input.style.border = '0'
    wrapper.append(target, input)

    const CHAR_WIDTH = 8
    const LINE_HEIGHT = 22
    const VIEWPORT_WIDTH = 360
    const makeRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left,
      y: top,
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({}),
    })

    Object.defineProperty(input, 'clientWidth', { configurable: true, value: VIEWPORT_WIDTH + 12 })
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: VIEWPORT_WIDTH })

    // Deterministic pre-wrap layout simulator for mirror nodes in JSDOM.
    const layoutMirrorNode = (mirror: HTMLElement) => {
      let x = 0
      let y = 0
      const pillRects = new Map<Element, DOMRect>()
      const textOffsets = new Map<Text, Array<{ readonly x: number; readonly y: number }>>()
      for (const child of mirror.childNodes) {
        if (child.nodeType === 3) {
          const textNode = child as Text
          const positions: Array<{ readonly x: number; readonly y: number }> = []
          for (const ch of textNode.data) {
            if (ch === '\n') {
              positions.push({ x, y })
              x = 0
              y += LINE_HEIGHT
              continue
            }
            if (x + CHAR_WIDTH > VIEWPORT_WIDTH && x > 0) {
              x = 0
              y += LINE_HEIGHT
            }
            positions.push({ x, y })
            x += CHAR_WIDTH
          }
          textOffsets.set(textNode, positions)
        } else if (child instanceof win.HTMLElement) {
          if (child.textContent === '\u200b') {
            pillRects.set(child, makeRect(x, y, 0, LINE_HEIGHT))
            continue
          }
          const pillWidth = Number.parseFloat(child.style.width) || 0
          if (x + pillWidth > VIEWPORT_WIDTH && x > 0) {
            x = 0
            y += LINE_HEIGHT
          }
          pillRects.set(child, makeRect(x, y, pillWidth, LINE_HEIGHT))
          x += pillWidth
        }
      }
      return { pillRects, textOffsets }
    }

    const origGetRect = win.Element.prototype.getBoundingClientRect
    win.Element.prototype.getBoundingClientRect = function(this: Element) {
      if (this === container) return makeRect(26, 46, VIEWPORT_WIDTH, 120)
      if (this === input) {
        const match = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px/.exec(input.style.transform)
        const tx = match ? Number.parseFloat(match[1]!) : 0
        const ty = match ? Number.parseFloat(match[2]!) : 0
        return makeRect(20 + tx, 40 + ty, VIEWPORT_WIDTH + 12, 132)
      }
      const mirror = doc.querySelector<HTMLElement>('[data-cordisx-caret-mirror="true"]')
      if (mirror !== null) {
        if (this === mirror) return makeRect(0, 0, VIEWPORT_WIDTH, 120)
        if (mirror.contains(this)) {
          const { pillRects } = layoutMirrorNode(mirror)
          return pillRects.get(this) ?? makeRect(0, 0, 0, 0)
        }
      }
      return origGetRect.call(this)
    }

    const origRangeClientRects = win.Range.prototype.getClientRects
    win.Range.prototype.getClientRects = function(this: Range) {
      const mirror = doc.querySelector<HTMLElement>('[data-cordisx-caret-mirror="true"]')
      if (mirror !== null && this.startContainer.nodeType === 3 && mirror.contains(this.startContainer)) {
        const { textOffsets } = layoutMirrorNode(mirror)
        const pos = textOffsets.get(this.startContainer as Text)?.[this.startOffset]
        if (pos !== undefined) {
          const rect = makeRect(pos.x, pos.y, CHAR_WIDTH, LINE_HEIGHT)
          return [rect] as unknown as DOMRectList
        }
      }
      return origRangeClientRects ? origRangeClientRects.call(this) : ([] as unknown as DOMRectList)
    }

    let activeSpans: readonly CaretInlineReplacementSpan[] = []
    const mockEditor = {
      element: target,
      inputElement: input,
      cursor: { offset: 0, line: 1, character: 0 },
      optionsRef: { current: { plugins: [], cursor: 0 } },
      _getCursorAbsolutePosition: vi.fn(() => ({ x: 0, y: 0 })),
    } as unknown as Shikitor

    const controller = installAttachedCaretGeometry(input, mockEditor, {
      getInlineReplacements: () => activeSpans,
    })

    // 1. Pill narrower than raw token -> dx < 0 on keydown(229) pre-align, resets on non-composing keyup.
    const longToken = '[[quote:557c3025-6669-418a-93d6-2b1e7e2999a8]]' // 46 chars * 8 = 368px -> wraps! Wait use 40 chars = 320px.
    const singleLineToken = '[[quote:557c3025-6669-418a-93d6-2b1e7e]]' // 40 chars * 8 = 320px native vs 200px pill -> dx = -120
    input.value = singleLineToken
    input.focus()
    input.setSelectionRange(singleLineToken.length, singleLineToken.length)
    activeSpans = [{
      start: 0,
      end: singleLineToken.length,
      inlineSize: '200px',
      blockSize: '22px',
      sourceText: singleLineToken,
    }]

    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Process', keyCode: 229, bubbles: true }))
    expect(input.style.transform).toBe('translate3d(-120px, 0px, 0)')
    expect(wrapper.dataset.cxImeAligned).toBe('true')

    // Safety net: non-composing keyup resets pre-alignment when compositionstart never fired.
    input.dispatchEvent(new win.KeyboardEvent('keyup', { key: 'CapsLock', keyCode: 20, bubbles: true }))
    expect(input.style.transform).toBe('')
    expect(wrapper.dataset.cxImeAligned).toBeUndefined()

    // 2. Full composition lifecycle after narrow pill, then reset on compositionend.
    input.dispatchEvent(new win.CompositionEvent('compositionstart', { data: '', bubbles: true }))
    expect(input.style.transform).toBe('translate3d(-120px, 0px, 0)')
    input.value = `${singleLineToken}ni`
    input.setSelectionRange(input.value.length, input.value.length)
    input.dispatchEvent(new win.CompositionEvent('compositionupdate', { data: 'ni', bubbles: true }))
    input.dispatchEvent(new win.Event('input', { bubbles: true }))
    expect(input.style.transform).toBe('translate3d(-120px, 0px, 0)')
    expect(wrapper.dataset.cxImeAligned).toBe('true')

    input.dispatchEvent(new win.CompositionEvent('compositionend', { data: '你', bubbles: true }))
    expect(input.style.transform).toBe('')
    expect(wrapper.dataset.cxImeAligned).toBeUndefined()

    // 3. Pill WIDER than short token -> dx > 0, reset on pointerdown capture on wrapper.
    const shortToken = '[[q:1]]' // 7 * 8 = 56px native vs 200px pill -> dx = +144
    input.value = shortToken
    input.setSelectionRange(shortToken.length, shortToken.length)
    activeSpans = [{
      start: 0,
      end: shortToken.length,
      inlineSize: '200px',
      blockSize: '22px',
      sourceText: shortToken,
    }]
    input.dispatchEvent(new win.CompositionEvent('compositionstart', { data: '', bubbles: true }))
    expect(input.style.transform).toBe('translate3d(144px, 0px, 0)')
    expect(wrapper.dataset.cxImeAligned).toBe('true')

    wrapper.dispatchEvent(new win.Event('pointerdown', { bubbles: true }))
    expect(input.style.transform).toBe('')
    expect(wrapper.dataset.cxImeAligned).toBeUndefined()

    // 4. Multi-line vertical drift (line 1 wraps in native but fits visually -> dy = -22), reset on blur.
    input.value = `${longToken}\n` // 46 * 8 = 368px > 360px -> native wraps to 2 rows, visual 200px fits on 1 row!
    input.setSelectionRange(input.value.length, input.value.length)
    activeSpans = [{
      start: 0,
      end: longToken.length,
      inlineSize: '200px',
      blockSize: '22px',
      sourceText: longToken,
    }]
    input.dispatchEvent(new win.CompositionEvent('compositionstart', { data: '', bubbles: true }))
    expect(input.style.transform).toBe('translate3d(0px, -22px, 0)')
    expect(wrapper.dataset.cxImeAligned).toBe('true')

    input.dispatchEvent(new win.Event('blur'))
    expect(input.style.transform).toBe('')
    expect(wrapper.dataset.cxImeAligned).toBeUndefined()

    // 5. Resets cleanly when active pills disappear or on dispose().
    input.dispatchEvent(new win.CompositionEvent('compositionstart', { data: '', bubbles: true }))
    expect(input.style.transform).toBe('translate3d(0px, -22px, 0)')
    activeSpans = []
    controller.sync()
    expect(input.style.transform).toBe('')
    expect(wrapper.dataset.cxImeAligned).toBeUndefined()

    activeSpans = [{
      start: 0,
      end: longToken.length,
      inlineSize: '200px',
      blockSize: '22px',
      sourceText: longToken,
    }]
    controller.sync()
    expect(input.style.transform).toBe('translate3d(0px, -22px, 0)')
    controller.dispose()
    expect(input.style.transform).toBe('')
    expect(wrapper.dataset.cxImeAligned).toBeUndefined()

    win.Element.prototype.getBoundingClientRect = origGetRect
    win.Range.prototype.getClientRects = origRangeClientRects
    win.close()
  })
})

describe('cursor keyboard shortcuts and soft-wrap caret affinity', () => {
  it('classifies macOS and non-macOS cursor/deletion shortcuts and detects platforms accurately', () => {
    expect(isApplePlatform('macos')).toBe(true)
    expect(isApplePlatform('ios')).toBe(true)
    expect(isApplePlatform('linux')).toBe(false)
    expect(isApplePlatform('windows')).toBe(false)
    expect(isApplePlatform(undefined, { platform: 'MacIntel' })).toBe(true)
    expect(isApplePlatform(undefined, { platform: 'Linux x86_64' })).toBe(false)
    expect(isModifierOnlyKey('Meta')).toBe(true)
    expect(isModifierOnlyKey('ArrowRight')).toBe(false)

    const key = (
      k: string,
      mods: Partial<{ metaKey: boolean; altKey: boolean; ctrlKey: boolean; shiftKey: boolean; isComposing: boolean }> =
        {},
    ) => ({
      key: k,
      metaKey: mods.metaKey ?? false,
      altKey: mods.altKey ?? false,
      ctrlKey: mods.ctrlKey ?? false,
      shiftKey: mods.shiftKey ?? false,
      isComposing: mods.isComposing ?? false,
    })

    // Apple (macOS) bindings
    expect(isVisualLineEndShortcut(key('ArrowRight', { metaKey: true }), true)).toBe(true)
    expect(isVisualLineEndShortcut(key('ArrowRight', { metaKey: true, shiftKey: true }), true)).toBe(true)
    expect(isVisualLineEndShortcut(key('End'), true)).toBe(true)
    expect(isVisualLineEndShortcut(key('ArrowRight', { metaKey: true }), false)).toBe(false)
    expect(isVisualLineEndShortcut(key('End'), false)).toBe(true)
    expect(isVisualLineEndShortcut(key('ArrowRight', { metaKey: true, isComposing: true }), true)).toBe(false)

    expect(classifyCursorShortcut(key('ArrowLeft', { metaKey: true }), true)).toBe('line-start')
    expect(classifyCursorShortcut(key('ArrowRight', { metaKey: true }), true)).toBe('line-end')
    expect(classifyCursorShortcut(key('ArrowUp', { metaKey: true }), true)).toBe('doc-start')
    expect(classifyCursorShortcut(key('ArrowDown', { metaKey: true }), true)).toBe('doc-end')
    expect(classifyCursorShortcut(key('ArrowLeft', { altKey: true }), true)).toBe('word-left')
    expect(classifyCursorShortcut(key('ArrowRight', { altKey: true }), true)).toBe('word-right')
    expect(classifyCursorShortcut(key('a', { ctrlKey: true }), true)).toBe('paragraph-start')
    expect(classifyCursorShortcut(key('e', { ctrlKey: true }), true)).toBe('paragraph-end')
    expect(classifyCursorShortcut(key('k', { ctrlKey: true }), true)).toBe('delete-line-end')
    expect(classifyCursorShortcut(key('Backspace', { metaKey: true }), true)).toBe('delete-line-start')
    expect(classifyCursorShortcut(key('Backspace', { altKey: true }), true)).toBe('delete-word-left')
    expect(classifyCursorShortcut(key('Delete', { altKey: true }), true)).toBe('delete-word-right')

    // Non-Apple (Windows / Linux) bindings
    expect(classifyCursorShortcut(key('Home'), false)).toBe('line-start')
    expect(classifyCursorShortcut(key('End'), false)).toBe('line-end')
    expect(classifyCursorShortcut(key('Home', { ctrlKey: true }), false)).toBe('doc-start')
    expect(classifyCursorShortcut(key('End', { ctrlKey: true }), false)).toBe('doc-end')
    expect(classifyCursorShortcut(key('ArrowLeft', { ctrlKey: true }), false)).toBe('word-left')
    expect(classifyCursorShortcut(key('ArrowRight', { ctrlKey: true }), false)).toBe('word-right')
    expect(classifyCursorShortcut(key('Backspace', { ctrlKey: true }), false)).toBe('delete-word-left')
    expect(classifyCursorShortcut(key('Delete', { ctrlKey: true }), false)).toBe('delete-word-right')
  })

  it('resolves word navigation treating atomic pills as single indivisible words across ASCII, CJK, and newlines', () => {
    const pill = '[[quote:9f8c7b6a-5432-4109-8765-43210fedcba9]]'
    const text = `prefix ${pill} suffix\nhello world`
    const pillStart = text.indexOf(pill)
    const pillEnd = pillStart + pill.length
    const ranges = [{ start: pillStart, end: pillEnd, interaction: 'atomic' as const }]

    // Jumping left across pill from immediately after pill, after trailing space, or from inside pill.
    expect(resolveVisualWordOffset(text, pillEnd, 'left', ranges)).toBe(pillStart)
    expect(resolveVisualWordOffset(text, pillEnd + 1, 'left', ranges)).toBe(pillStart)
    expect(resolveVisualWordOffset(text, pillStart + 10, 'left', ranges)).toBe(pillStart)
    expect(resolveVisualWordOffset(text, pillEnd + 7, 'left', ranges)).toBe(pillEnd + 1)
    expect(resolveVisualWordOffset(text, pillStart, 'left', ranges)).toBe(0)

    // Jumping right across pill from before space, at pill start, or inside pill.
    expect(resolveVisualWordOffset(text, pillStart, 'right', ranges)).toBe(pillEnd)
    expect(resolveVisualWordOffset(text, pillStart - 1, 'right', ranges)).toBe(pillEnd)
    expect(resolveVisualWordOffset(text, pillStart + 10, 'right', ranges)).toBe(pillEnd)
    expect(resolveVisualWordOffset(text, 0, 'right', ranges)).toBe(6)
    expect(resolveVisualWordOffset(text, pillEnd, 'right', ranges)).toBe(pillEnd + 7)

    // Across newline into English words.
    const line2Start = text.indexOf('hello')
    expect(resolveVisualWordOffset(text, line2Start + 5, 'right', ranges)).toBe(text.length)
    expect(resolveVisualWordOffset(text, text.length, 'left', ranges)).toBe(text.indexOf('world'))
    expect(resolveVisualWordOffset(text, line2Start, 'left', ranges)).toBe(pillEnd + 1)

    // CJK text adjacent to an atomic pill jumps cleanly across the pill without getting trapped.
    const cjk = `前文 ${pill} 测试`
    const cjkStart = cjk.indexOf(pill)
    const cjkEnd = cjkStart + pill.length
    const cjkRanges = [{ start: cjkStart, end: cjkEnd, interaction: 'atomic' as const }]
    expect(resolveVisualWordOffset(cjk, cjkEnd, 'left', cjkRanges)).toBe(cjkStart)
    expect(resolveVisualWordOffset(cjk, cjkStart, 'right', cjkRanges)).toBe(cjkEnd)
    expect(resolveVisualWordOffset(cjk, cjk.length, 'left', cjkRanges)).toBeLessThan(cjk.length)
    expect(resolveVisualWordOffset(cjk, cjk.length, 'left', cjkRanges)).toBeGreaterThanOrEqual(cjkEnd + 1)
  })

  it('disambiguates soft-wrap boundaries by caret affinity and keeps upstream affinity on Cmd+Right without keyup', () => {
    const rows = [
      { startOffset: 0, endOffset: 20, top: 0, bottom: 21, left: 0, right: 320, isSoftWrappedEnd: true },
      { startOffset: 20, endOffset: 35, top: 21, bottom: 42, left: 0, right: 200, isSoftWrappedEnd: false },
    ]
    expect(resolveVisualRowIndexForOffset(rows, 20, 'upstream')).toBe(0)
    expect(resolveVisualRowIndexForOffset(rows, 20, 'downstream')).toBe(1)

    const dom = new JSDOM('<!doctype html><body><div class="cxr-markdown-editor"></div></body>')
    const win = dom.window
    const doc = win.document
    const wrapper = doc.querySelector<HTMLElement>('.cxr-markdown-editor')!
    const target = doc.createElement('div')
    target.className = 'shikitor shikitor--attached'
    const container = doc.createElement('div')
    container.className = 'shikitor-container'
    const output = doc.createElement('div')
    output.className = 'shikitor-output'
    container.append(output)
    target.append(container)
    const input = doc.createElement('textarea')
    input.style.lineHeight = '22px'
    input.style.whiteSpace = 'pre-wrap'
    input.style.padding = '0px'
    input.value = 'abcdefghij0123456789klmno'
    wrapper.append(target, input)

    const CHAR_W = 10
    const LINE_H = 22
    const WIDTH = 100 // 10 chars per visual row -> wraps at offset 10 and 20
    const makeRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      x: left,
      y: top,
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      toJSON: () => ({}),
    })
    Object.defineProperty(input, 'clientWidth', { configurable: true, value: WIDTH })
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: WIDTH })

    const origGetRect = win.Element.prototype.getBoundingClientRect
    win.Element.prototype.getBoundingClientRect = function(this: Element) {
      const mirror = doc.querySelector<HTMLElement>('[data-cordisx-caret-mirror="true"]')
      if (mirror !== null && this === mirror) return makeRect(0, 0, WIDTH, 66)
      return origGetRect.call(this)
    }
    const origRangeClientRects = win.Range.prototype.getClientRects
    win.Range.prototype.getClientRects = function(this: Range) {
      const mirror = doc.querySelector<HTMLElement>('[data-cordisx-caret-mirror="true"]')
      if (mirror !== null && this.startContainer.nodeType === 3 && mirror.contains(this.startContainer)) {
        const idx = this.startOffset
        const row = Math.floor(idx / 10)
        const col = idx % 10
        return [makeRect(col * CHAR_W, row * LINE_H, CHAR_W, LINE_H)] as unknown as DOMRectList
      }
      return origRangeClientRects ? origRangeClientRects.call(this) : ([] as unknown as DOMRectList)
    }

    const mockEditor = {
      element: target,
      inputElement: input,
      input: { platform: 'macos' },
      cursor: { offset: 0, line: 1, character: 0 },
      optionsRef: { current: { plugins: [], cursor: 0 } },
      _getCursorAbsolutePosition: vi.fn(() => ({ x: 0, y: 0 })),
    } as unknown as Shikitor & {
      [ATTACHED_CARET_AFFINITY_SYMBOL]?: { get: () => string; set: (a: 'downstream' | 'upstream', o?: number) => void }
    }

    input.focus()
    input.setSelectionRange(0, 0)
    const controller = installAttachedCaretGeometry(input, mockEditor)

    // Simulate macOS Cmd+Right on row 1 (no keyup event fired while Meta is held):
    // selection lands at wrap boundary offset 10 -> caret must paint at row 1 right edge (y=0, x=98), NOT row 2 (y=22, x=0).
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', metaKey: true, bubbles: true }))
    input.setSelectionRange(10, 10)
    input.dispatchEvent(new win.Event('selectionchange'))
    expect(mockEditor[ATTACHED_CARET_AFFINITY_SYMBOL]?.get()).toBe('upstream')
    expect(target.style.getPropertyValue('--shikitor-cursor-t')).toBe('0px')
    expect(target.style.getPropertyValue('--shikitor-cursor-l')).toBe('98px')

    // Subsequent Cmd+Left from row 2 end landing on offset 10 clears upstream -> paints at row 2 left edge (y=22, x=0).
    input.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowLeft', metaKey: true, bubbles: true }))
    input.setSelectionRange(10, 10)
    input.dispatchEvent(new win.Event('selectionchange'))
    expect(mockEditor[ATTACHED_CARET_AFFINITY_SYMBOL]?.get()).toBe('downstream')
    expect(target.style.getPropertyValue('--shikitor-cursor-t')).toBe('22px')
    expect(target.style.getPropertyValue('--shikitor-cursor-l')).toBe('0px')

    controller.dispose()
    expect(mockEditor[ATTACHED_CARET_AFFINITY_SYMBOL]).toBeUndefined()
    win.Element.prototype.getBoundingClientRect = origGetRect
    win.Range.prototype.getClientRects = origRangeClientRects
    win.close()
  })
})
