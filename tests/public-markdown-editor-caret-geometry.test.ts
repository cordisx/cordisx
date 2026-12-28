import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'
import type { Shikitor } from '@shikitor/core'
import {
  ATTACHED_CARET_GEOMETRY_SYMBOL,
  type CaretInlineReplacementSpan,
  installAttachedCaretGeometry,
  rebaseInlineReplacementsForLiveValue,
  resolveLiveLineBounds,
  syncAttachedScrollTop,
} from '../packages/cli/src/renderer/host-ui/markdown-editor-caret-geometry.js'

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
