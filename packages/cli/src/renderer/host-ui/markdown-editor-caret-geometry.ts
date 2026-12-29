import type { Shikitor } from '@shikitor/core'
import {
  computeImeAlignmentOffset,
  type ImeAlignmentOffset,
  type ImeAlignmentOffsetInput,
  installAttachedImeAlignment,
  isImePreAlignKeyDown,
  resolveCompositionAnchorOffset,
} from './markdown-editor-ime-alignment.js'
import { type DomCaretPosition, resolveDomCaretPosition } from './markdown-editor-inline-dom.js'
import {
  type CaretAffinity,
  isApplePlatform,
  isModifierOnlyKey,
  isVisualLineEndShortcut,
} from './markdown-editor-keyboard-nav.js'

export {
  type CaretAffinity,
  computeImeAlignmentOffset,
  type ImeAlignmentOffset,
  type ImeAlignmentOffsetInput,
  isImePreAlignKeyDown,
  resolveCompositionAnchorOffset,
}

export const ATTACHED_CARET_GEOMETRY_SYMBOL = Symbol.for('cordisx.shikitor.attachedCaretGeometry')
export const ATTACHED_CARET_AFFINITY_SYMBOL = Symbol.for('cordisx.shikitor.attachedCaretAffinity')

export interface AttachedCaretAffinityBridge {
  readonly get: () => CaretAffinity
  readonly set: (affinity: CaretAffinity, offset?: number) => void
}

const CARET_WIDTH_PX = 2
const FALLBACK_LINE_HEIGHT_PX = 22

export interface CaretInlineReplacementSpan {
  readonly start: number
  readonly end: number
  readonly inlineSize: string
  readonly blockSize: string
  readonly sourceText?: string
}

export interface AttachedCaretGeometryController {
  readonly sync: () => void
  readonly dispose: () => void
}

export interface AttachedCaretGeometryOptions {
  readonly getInlineReplacements?: (liveValue: string) => readonly CaretInlineReplacementSpan[]
}

export interface LiveLineBounds {
  readonly line: number
  readonly character: number
  readonly lineStart: number
  readonly lineEnd: number
  readonly lineCount: number
}

interface ShikitorCaretInternal extends Shikitor {
  [ATTACHED_CARET_GEOMETRY_SYMBOL]?: boolean
  [ATTACHED_CARET_AFFINITY_SYMBOL]?: AttachedCaretAffinityBridge
  _getCursorAbsolutePosition?: (
    cursor: { readonly line: number; readonly character: number; readonly offset: number },
    lineOffset?: number,
  ) => { readonly x: number; readonly y: number }
}

interface MirrorTextSegment {
  readonly kind: 'text'
  readonly start: number
  readonly end: number
  readonly node: Text
}

interface MirrorPillSegment {
  readonly kind: 'pill'
  readonly start: number
  readonly end: number
  readonly element: HTMLSpanElement
}

type MirrorSegment = MirrorTextSegment | MirrorPillSegment

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function resolveSelectionFocusOffset(input: HTMLTextAreaElement): number {
  const raw = input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd
  return Math.max(0, Math.min(input.value.length, Number.isFinite(raw) ? raw : 0))
}

function isWrappingWhiteSpace(whiteSpace: string): boolean {
  const normalized = whiteSpace.trim().toLowerCase()
  return normalized !== 'pre' && normalized !== 'nowrap'
}

/**
 * Resolves 1-based line, 0-based character, and byte/code-unit line boundaries
 * directly from live text so stale Valtio `rawTextHelper` state can never
 * corrupt line/character coordinates.
 */
export function resolveLiveLineBounds(value: string, rawOffset: number): LiveLineBounds {
  const offset = Math.max(0, Math.min(value.length, Math.trunc(rawOffset)))
  let line = 1
  let lineStart = 0
  for (let index = 0; index < offset; index++) {
    if (value[index] === '\n') {
      line++
      lineStart = index + 1
    }
  }
  let lineEnd = offset
  while (lineEnd < value.length && value[lineEnd] !== '\n') {
    lineEnd++
  }
  let lineCount = line
  for (let index = lineEnd; index < value.length; index++) {
    if (value[index] === '\n') lineCount++
  }
  return {
    line,
    character: offset - lineStart,
    lineStart,
    lineEnd,
    lineCount,
  }
}

/**
 * Rebases the last synced inline replacements onto a synchronous live textarea
 * value before React re-renders updated ranges (e.g. editing before a pill).
 */
export function rebaseInlineReplacementsForLiveValue(
  liveValue: string,
  previousValue: string,
  previousItems: readonly CaretInlineReplacementSpan[],
): readonly CaretInlineReplacementSpan[] {
  if (previousItems.length === 0 || liveValue.length === 0) return []
  const delta = liveValue.length - previousValue.length
  const rebased: CaretInlineReplacementSpan[] = []
  let lastEnd = 0
  for (const item of previousItems) {
    const sourceText = item.sourceText ?? previousValue.slice(item.start, item.end)
    if (sourceText.length === 0) continue
    let start = -1
    let end = -1
    if (
      item.start >= lastEnd
      && item.end <= liveValue.length
      && liveValue.slice(item.start, item.end) === sourceText
    ) {
      start = item.start
      end = item.end
    } else if (
      delta !== 0
      && item.start + delta >= lastEnd
      && item.end + delta <= liveValue.length
      && liveValue.slice(item.start + delta, item.end + delta) === sourceText
    ) {
      start = item.start + delta
      end = item.end + delta
    }
    if (start < 0 || end <= start || liveValue.slice(start, end).includes('\n')) continue
    lastEnd = end
    rebased.push({
      start,
      end,
      inlineSize: item.inlineSize,
      blockSize: item.blockSize,
      sourceText,
    })
  }
  return rebased
}

function doesHtmlOutputMatchLiveValue(
  output: HTMLElement,
  liveValue: string,
  replacements: readonly CaretInlineReplacementSpan[],
): boolean {
  if (output.dataset.renderKind !== 'html') return false
  const lineElements = output.querySelectorAll<HTMLElement>('.shikitor-output-line[data-line]')
  const liveLines = liveValue.split('\n')
  if (lineElements.length !== liveLines.length) return false
  for (let index = 0; index < liveLines.length; index++) {
    const lineElement = lineElements[index]
    const expectedLine = liveLines[index]
    if (lineElement === undefined || expectedLine === undefined) return false
    const expectedText = expectedLine.length === 0 ? ' ' : expectedLine
    if ((lineElement.textContent ?? '') !== expectedText) return false
  }
  const pillElements = output.querySelectorAll<HTMLElement>('[data-shikitor-inline-replacement]')
  if (pillElements.length !== replacements.length) return false
  for (let index = 0; index < replacements.length; index++) {
    const pill = pillElements[index]
    const expected = replacements[index]
    if (pill === undefined || expected === undefined) return false
    const start = Number(pill.dataset.shikitorSourceStart)
    const end = Number(pill.dataset.shikitorSourceEnd)
    if (start !== expected.start || end !== expected.end) return false
    if (pill.dataset.shikitorSourceText !== liveValue.slice(start, end)) return false
  }
  return true
}

function measureRangeCharRect(doc: Document, node: Text, charIndex: number): DOMRect | undefined {
  const length = node.data.length
  if (length === 0 || charIndex < 0 || charIndex >= length) return undefined
  let start = charIndex
  let end = charIndex + 1
  if (isLowSurrogate(node.data.charCodeAt(start)) && start > 0 && isHighSurrogate(node.data.charCodeAt(start - 1))) {
    start--
  } else if (
    isHighSurrogate(node.data.charCodeAt(start))
    && end < length
    && isLowSurrogate(node.data.charCodeAt(end))
  ) {
    end++
  }
  const range = doc.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  const rects = range.getClientRects()
  const rect = rects.length > 0 ? rects[0]! : range.getBoundingClientRect()
  return rect.width > 0 || rect.height > 0 ? rect : undefined
}

function applyMirrorStyles(
  mirror: HTMLDivElement,
  style: CSSStyleDeclaration,
  width: number,
): void {
  const target = mirror.style
  target.position = 'fixed'
  target.top = '0'
  target.left = '-100000px'
  target.visibility = 'hidden'
  target.pointerEvents = 'none'
  target.overflow = 'hidden'
  target.margin = '0'
  target.padding = '0'
  target.border = '0'
  target.boxSizing = 'content-box'
  target.width = `${width}px`
  target.fontFamily = style.fontFamily
  target.fontSize = style.fontSize
  target.fontWeight = style.fontWeight
  target.fontStyle = style.fontStyle
  target.fontVariant = style.fontVariant
  target.fontStretch = style.fontStretch
  target.fontKerning = style.fontKerning
  target.fontFeatureSettings = style.fontFeatureSettings
  target.fontVariationSettings = style.fontVariationSettings
  target.lineHeight = style.lineHeight
  target.letterSpacing = style.letterSpacing
  target.wordSpacing = style.wordSpacing
  target.textTransform = style.textTransform
  target.textAlign = style.textAlign
  target.direction = style.direction
  target.tabSize = style.tabSize
  target.whiteSpace = style.whiteSpace || 'pre-wrap'
  target.wordBreak = style.wordBreak
  target.overflowWrap = style.overflowWrap
}

function resolveMirrorWidth(
  input: HTMLTextAreaElement,
  container: HTMLElement | null,
  style: CSSStyleDeclaration,
  hasReplacements: boolean,
): number {
  const padL = Number.parseFloat(style.paddingLeft) || 0
  const padR = Number.parseFloat(style.paddingRight) || 0
  const inputContentWidth = Math.max(0, input.clientWidth - padL - padR)
  const containerWidth = container?.clientWidth ?? 0
  if (hasReplacements) return containerWidth > 0 ? containerWidth : inputContentWidth
  return inputContentWidth > 0 ? inputContentWidth : containerWidth
}

function findMirrorSegmentRectAt(
  doc: Document,
  segments: readonly MirrorSegment[],
  offset: number,
  side: 'before' | 'at',
): DOMRect | undefined {
  if (side === 'before') {
    const prevOffset = offset - 1
    for (let index = segments.length - 1; index >= 0; index--) {
      const segment = segments[index]!
      if (segment.kind === 'pill' && offset === segment.end) {
        const rect = segment.element.getBoundingClientRect()
        if (rect.width > 0 || rect.height > 0) return rect
      } else if (segment.kind === 'text' && prevOffset >= segment.start && prevOffset < segment.end) {
        const rect = measureRangeCharRect(doc, segment.node, prevOffset - segment.start)
        if (rect !== undefined) return rect
      }
    }
    return undefined
  }
  for (const segment of segments) {
    if (segment.kind === 'pill' && offset === segment.start) {
      const rect = segment.element.getBoundingClientRect()
      if (rect.width > 0 || rect.height > 0) return rect
    } else if (segment.kind === 'text' && offset >= segment.start && offset < segment.end) {
      const rect = measureRangeCharRect(doc, segment.node, offset - segment.start)
      if (rect !== undefined) return rect
    }
  }
  return undefined
}

/**
 * Measures exact caret coordinates in an off-screen CSSOM-styled mirror that
 * matches the attached textarea's exact content width, typography, wrapping
 * rules, and any collapsed inline replacement pill dimensions.
 */
export function measureMirrorCaretPosition(
  mirror: HTMLDivElement,
  input: HTMLTextAreaElement,
  container: HTMLElement | null,
  text: string,
  rawOffset: number,
  lineHeight: number,
  replacements: readonly CaretInlineReplacementSpan[] = [],
  affinity: CaretAffinity = 'downstream',
): DomCaretPosition | undefined {
  const doc = input.ownerDocument
  const view = doc.defaultView
  if (view === null) return undefined
  const style = view.getComputedStyle(input)
  const width = resolveMirrorWidth(input, container, style, replacements.length > 0)
  if (width <= 0) return undefined

  const offset = Math.max(0, Math.min(text.length, Math.trunc(rawOffset)))
  applyMirrorStyles(mirror, style, width)

  const segments: MirrorSegment[] = []
  let emptyLineProbe: HTMLSpanElement | undefined
  const needsEmptyLineProbe = offset < text.length
    && text[offset] === '\n'
    && (offset === 0 || text[offset - 1] === '\n')

  const fragment = doc.createDocumentFragment()
  const appendTextRange = (start: number, end: number) => {
    if (end <= start) return
    if (needsEmptyLineProbe && offset >= start && offset < end) {
      if (offset > start) {
        const before = doc.createTextNode(text.slice(start, offset))
        fragment.append(before)
        segments.push({ kind: 'text', start, end: offset, node: before })
      }
      emptyLineProbe = doc.createElement('span')
      emptyLineProbe.textContent = '\u200b'
      fragment.append(emptyLineProbe)
      const after = doc.createTextNode(text.slice(offset, end))
      fragment.append(after)
      segments.push({ kind: 'text', start: offset, end, node: after })
      return
    }
    const node = doc.createTextNode(text.slice(start, end))
    fragment.append(node)
    segments.push({ kind: 'text', start, end, node })
  }

  let cursor = 0
  for (const item of replacements) {
    if (item.start < cursor || item.end <= item.start || item.end > text.length) continue
    appendTextRange(cursor, item.start)
    const spacer = doc.createElement('span')
    spacer.style.display = 'inline-block'
    spacer.style.width = item.inlineSize
    spacer.style.height = item.blockSize
    spacer.style.verticalAlign = '-0.38em'
    spacer.style.boxSizing = 'border-box'
    spacer.style.overflow = 'hidden'
    spacer.style.whiteSpace = 'nowrap'
    fragment.append(spacer)
    segments.push({ kind: 'pill', start: item.start, end: item.end, element: spacer })
    cursor = item.end
  }
  appendTextRange(cursor, text.length)

  const sentinel = doc.createElement('span')
  sentinel.textContent = '\u200b'
  fragment.append(sentinel)
  mirror.replaceChildren(fragment)

  const mirrorRect = mirror.getBoundingClientRect()
  if (mirrorRect.width <= 0) return undefined

  const wraps = isWrappingWhiteSpace(style.whiteSpace || 'pre-wrap')
  const maxX = wraps && width > CARET_WIDTH_PX ? width - CARET_WIDTH_PX : Number.POSITIVE_INFINITY
  const toContent = (clientX: number, clientTop: number, height: number): DomCaretPosition => {
    const alignedTop = height > 0 ? clientTop + (height - lineHeight) / 2 : clientTop
    const yTop = Math.max(0, alignedTop - mirrorRect.top)
    const x = Math.min(maxX, Math.max(0, clientX - mirrorRect.left))
    return { x, yTop, yBottom: yTop + lineHeight }
  }

  // Empty line before '\n' (e.g. "\nabc" at 0 or "abc\n\ndef" at 4).
  if (emptyLineProbe !== undefined) {
    const rect = emptyLineProbe.getBoundingClientRect()
    if (rect.height > 0 || rect.width > 0) return toContent(rect.left, rect.top, rect.height || lineHeight)
  }

  // Soft-wrap boundary with upstream affinity (e.g. Cmd+Right / End on visual row 1):
  // keep the caret at the right edge of the preceding visual row instead of column 0 of the next row.
  if (
    affinity === 'upstream'
    && offset > 0
    && offset < text.length
    && text[offset - 1] !== '\n'
    && text[offset] !== '\n'
  ) {
    const prevRect = findMirrorSegmentRectAt(doc, segments, offset, 'before')
    const currRect = findMirrorSegmentRectAt(doc, segments, offset, 'at')
    if (prevRect !== undefined && currRect !== undefined && currRect.top > prevRect.bottom - 1) {
      return toContent(prevRect.right, prevRect.top, prevRect.height)
    }
  }

  // Exact pill start/end or inside an atomic pill.
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    const segment = segments[segmentIndex]!
    if (segment.kind !== 'pill') continue
    if (offset < segment.start || offset > segment.end) continue
    const pillRect = segment.element.getBoundingClientRect()
    if (pillRect.width <= 0 && pillRect.height <= 0) continue
    if (offset === segment.start) return toContent(pillRect.left, pillRect.top, pillRect.height)
    if (offset === segment.end) {
      // If another pill or text character starts at this exact offset on the next wrapped row, prefer its left edge.
      if (affinity !== 'upstream') {
        const nextSegment = segments[segmentIndex + 1]
        if (nextSegment?.kind === 'pill' && nextSegment.start === offset) {
          const nextRect = nextSegment.element.getBoundingClientRect()
          if (nextRect.top > pillRect.bottom - 1 && (nextRect.width > 0 || nextRect.height > 0)) {
            return toContent(nextRect.left, nextRect.top, nextRect.height)
          }
        } else if (
          nextSegment?.kind === 'text'
          && nextSegment.start === offset
          && nextSegment.end > nextSegment.start
          && text[offset] !== '\n'
        ) {
          const nextCharRect = measureRangeCharRect(doc, nextSegment.node, 0)
          if (nextCharRect !== undefined && nextCharRect.top > pillRect.bottom - 1) {
            return toContent(nextCharRect.left, nextCharRect.top, nextCharRect.height)
          }
        }
      }
      return toContent(pillRect.right, pillRect.top, pillRect.height)
    }
    const midpoint = segment.start + (segment.end - segment.start) / 2
    return toContent(offset < midpoint ? pillRect.left : pillRect.right, pillRect.top, pillRect.height)
  }

  // Caret on empty document or trailing newline ("abc\n|" or "abc\n\n|").
  if (offset === text.length && (text.length === 0 || text[text.length - 1] === '\n')) {
    const rect = sentinel.getBoundingClientRect()
    return toContent(rect.left, rect.top, rect.height || lineHeight)
  }

  // Caret before a non-newline character inside a text segment.
  if (offset < text.length && text[offset] !== '\n') {
    for (const segment of segments) {
      if (segment.kind !== 'text' || offset < segment.start || offset >= segment.end) continue
      const charRect = measureRangeCharRect(doc, segment.node, offset - segment.start)
      if (charRect !== undefined) return toContent(charRect.left, charRect.top, charRect.height)
    }
  }

  // Caret at end of a non-empty line (before '\n' or at end of text): anchor to previous char/pill.
  if (offset > 0) {
    const prevOffset = offset - 1
    for (let index = segments.length - 1; index >= 0; index--) {
      const segment = segments[index]
      if (segment === undefined) continue
      if (segment.kind === 'pill' && offset === segment.end) {
        const pillRect = segment.element.getBoundingClientRect()
        if (pillRect.width > 0 || pillRect.height > 0) return toContent(pillRect.right, pillRect.top, pillRect.height)
      }
      if (segment.kind === 'text' && prevOffset >= segment.start && prevOffset < segment.end) {
        const prevRect = measureRangeCharRect(doc, segment.node, prevOffset - segment.start)
        if (prevRect !== undefined) return toContent(prevRect.right, prevRect.top, prevRect.height)
      }
    }
  }

  const sentinelRect = sentinel.getBoundingClientRect()
  if (sentinelRect.height > 0 || sentinelRect.width > 0) {
    return toContent(sentinelRect.left, sentinelRect.top, sentinelRect.height || lineHeight)
  }
  return undefined
}

export function syncAttachedScrollTop(
  input: HTMLTextAreaElement,
  target: HTMLElement,
  output: HTMLElement,
  hasReplacements: boolean,
): number {
  const htmlAuthoritative = hasReplacements
    || (output.dataset.renderKind === 'html' && input.dataset.cordisxEditorNativeText !== 'true')
  let scrollTop = Math.max(0, input.scrollTop)
  if (input.style.overflowY === 'hidden') {
    scrollTop = 0
    if (input.scrollTop !== 0) input.scrollTop = 0
  } else if (htmlAuthoritative && output.dataset.renderKind === 'html') {
    const maxOutputScrollTop = Math.max(0, output.scrollHeight - output.clientHeight)
    if (scrollTop > maxOutputScrollTop) {
      scrollTop = maxOutputScrollTop
      input.scrollTop = scrollTop
    }
  }
  if (output.scrollTop !== scrollTop) output.scrollTop = scrollTop
  const effectiveScrollTop = htmlAuthoritative && output.dataset.renderKind === 'html'
    ? output.scrollTop
    : scrollTop
  target.style.setProperty('--shikitor-scroll-t', `${effectiveScrollTop}px`)
  target.style.setProperty('--shikitor-offset-y', 'calc(-1 * var(--shikitor-scroll-t, 0px))')
  return effectiveScrollTop
}

/**
 * Installs an attached-mode caret geometry controller directly on a `Shikitor`
 * instance without adding a plugin to `options.plugins`, so `less-dom` mode
 * stays active when no `inlineReplacements` are present.
 */
export function installAttachedCaretGeometry(
  input: HTMLTextAreaElement,
  editor: Shikitor,
  options: AttachedCaretGeometryOptions = {},
): AttachedCaretGeometryController {
  const shikitor = editor as ShikitorCaretInternal
  const target = shikitor.element
  const container = target?.querySelector<HTMLElement>('.shikitor-container') ?? null
  const output = target?.querySelector<HTMLElement>('.shikitor-output') ?? null
  if (
    target === undefined
    || container === null
    || output === null
    || typeof shikitor._getCursorAbsolutePosition !== 'function'
  ) {
    return { sync() {}, dispose() {} }
  }

  const doc = input.ownerDocument
  const view = doc.defaultView
  const previousCursorPosition = shikitor._getCursorAbsolutePosition.bind(shikitor)
  let mirror: HTMLDivElement | undefined
  let active = true
  let syncFrame: number | undefined
  let keydownSyncFrame: number | undefined
  let caretAffinity: CaretAffinity = 'downstream'
  let affinityOffset: number | undefined
  let affinityValue: string | undefined
  let pendingLineEndAffinity = false

  const detectApple = (): boolean => {
    let platform: string | undefined
    try {
      platform = (shikitor as { readonly input?: { readonly platform?: string } }).input?.platform
    } catch {
      platform = undefined
    }
    return isApplePlatform(platform, view?.navigator)
  }

  const clearAffinity = () => {
    pendingLineEndAffinity = false
    caretAffinity = 'downstream'
    affinityOffset = undefined
    affinityValue = undefined
  }

  const setCaretAffinity = (next: CaretAffinity, offset?: number) => {
    pendingLineEndAffinity = false
    caretAffinity = next
    if (next === 'upstream') {
      affinityOffset = offset ?? resolveSelectionFocusOffset(input)
      affinityValue = input.value
    } else {
      affinityOffset = undefined
      affinityValue = undefined
    }
  }

  const resolveEffectiveAffinity = (liveValue: string, clampedOffset: number): CaretAffinity =>
    caretAffinity === 'upstream' && affinityOffset === clampedOffset && affinityValue === liveValue
      ? 'upstream'
      : 'downstream'

  const commitPendingAffinity = () => {
    if (!pendingLineEndAffinity) return
    pendingLineEndAffinity = false
    caretAffinity = 'upstream'
    affinityOffset = resolveSelectionFocusOffset(input)
    affinityValue = input.value
  }

  const getMirror = (): HTMLDivElement => {
    if (mirror === undefined) {
      mirror = doc.createElement('div')
      mirror.setAttribute('aria-hidden', 'true')
      mirror.dataset.cordisxCaretMirror = 'true'
      ;(doc.body ?? doc.documentElement).append(mirror)
    }
    return mirror
  }

  const lineHeightPx = (): number => {
    const parsed = Number.parseFloat(view?.getComputedStyle(input).lineHeight ?? '')
    return Number.isFinite(parsed) && parsed > 0 ? parsed : FALLBACK_LINE_HEIGHT_PX
  }

  const syncScrollVars = (hasReplacements = false) => {
    syncAttachedScrollTop(input, target, output, hasReplacements)
    if (!target.style.getPropertyValue('--shikitor-visual-scroll-l')) {
      const scrollLeft = input.scrollLeft
      target.style.setProperty('--shikitor-scroll-l', `${scrollLeft}px`)
      target.style.setProperty('--shikitor-offset-x', 'calc(-1 * var(--shikitor-scroll-l, 0px))')
      if (output.scrollLeft !== scrollLeft) output.scrollLeft = scrollLeft
    }
  }

  const resolveVisualPosition = (
    liveValue: string,
    clampedOffset: number,
    lh: number,
    replacements: readonly CaretInlineReplacementSpan[],
    affinity: CaretAffinity = 'downstream',
  ): DomCaretPosition | undefined => {
    if (replacements.length > 0 && doesHtmlOutputMatchLiveValue(output, liveValue, replacements)) {
      const domPos = resolveDomCaretPosition(output, container, liveValue, clampedOffset, lh, affinity)
      if (domPos !== undefined) return domPos
    }
    return measureMirrorCaretPosition(
      getMirror(),
      input,
      container,
      liveValue,
      clampedOffset,
      lh,
      replacements,
      affinity,
    )
  }

  const computeCaretPosition = (
    cursor: { readonly line: number; readonly character: number; readonly offset: number },
    lineOffset = 0,
  ): { readonly x: number; readonly y: number } => {
    if (!active) return previousCursorPosition(cursor, lineOffset)
    const liveValue = input.value
    const rawOffset = typeof cursor.offset === 'number' && Number.isFinite(cursor.offset)
      ? cursor.offset
      : resolveSelectionFocusOffset(input)
    const clampedOffset = Math.max(0, Math.min(liveValue.length, Math.trunc(rawOffset)))
    const lh = lineHeightPx()
    const replacements = options.getInlineReplacements?.(liveValue) ?? []
    const affinity = resolveEffectiveAffinity(liveValue, clampedOffset)
    const resolved = resolveVisualPosition(liveValue, clampedOffset, lh, replacements, affinity)
    if (resolved !== undefined) {
      const y = lineOffset < 0
        ? resolved.yTop + (lineOffset + 1) * lh
        : resolved.yBottom + lineOffset * lh
      return { x: resolved.x, y }
    }
    return previousCursorPosition(cursor, lineOffset)
  }

  const sync = () => {
    if (!active) return
    const replacements = options.getInlineReplacements?.(input.value) ?? []
    syncScrollVars(replacements.length > 0)
    const focused = doc.activeElement === input
    const offset = focused
      ? resolveSelectionFocusOffset(input)
      : (typeof shikitor.cursor?.offset === 'number' ? shikitor.cursor.offset : resolveSelectionFocusOffset(input))
    if (focused && shikitor.optionsRef?.current !== undefined) {
      const currentCursor = shikitor.optionsRef.current.cursor
      if (typeof currentCursor !== 'number' || currentCursor !== offset) {
        shikitor.optionsRef.current.cursor = offset
      }
    }
    const bounds = resolveLiveLineBounds(input.value, offset)
    const pos = computeCaretPosition({ line: bounds.line, character: bounds.character, offset }, -1)
    target.style.setProperty('--shikitor-cursor-t', `${pos.y}px`)
    target.style.setProperty('--shikitor-cursor-l', `${pos.x}px`)
    imeAlignment.sync(replacements)
  }

  const imeAlignment = installAttachedImeAlignment({
    input,
    container,
    output,
    getInlineReplacements: liveValue => options.getInlineReplacements?.(liveValue) ?? [],
    lineHeightPx,
    resolveVisualPosition,
    measureNativePosition: (liveValue, offset, lh) =>
      measureMirrorCaretPosition(getMirror(), input, container, liveValue, offset, lh, []),
    onSyncCaret: sync,
  })

  const scheduleSync = () => {
    if (!active) return
    if (view === null || typeof view.requestAnimationFrame !== 'function') {
      sync()
      return
    }
    if (syncFrame !== undefined && typeof view.cancelAnimationFrame === 'function') {
      view.cancelAnimationFrame(syncFrame)
    }
    syncFrame = view.requestAnimationFrame(() => {
      syncFrame = undefined
      sync()
    })
  }

  const scheduleKeydownSync = () => {
    if (!active) return
    if (view === null || typeof view.requestAnimationFrame !== 'function') {
      return
    }
    if (keydownSyncFrame !== undefined && typeof view.cancelAnimationFrame === 'function') {
      view.cancelAnimationFrame(keydownSyncFrame)
    }
    keydownSyncFrame = view.requestAnimationFrame(() => {
      keydownSyncFrame = undefined
      commitPendingAffinity()
      sync()
    })
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isModifierOnlyKey(event.key)) return
    const apple = detectApple()
    if (isVisualLineEndShortcut(event, apple)) {
      pendingLineEndAffinity = true
      scheduleKeydownSync()
      return
    }
    clearAffinity()
    // On macOS, holding Cmd (Meta) suppresses keyup for non-modifier keys such as
    // ArrowLeft/ArrowUp/ArrowDown, so always queue a post-navigation frame sync.
    if (
      event.metaKey || event.ctrlKey || event.altKey
      || event.key === 'ArrowLeft' || event.key === 'ArrowRight'
      || event.key === 'ArrowUp' || event.key === 'ArrowDown'
      || event.key === 'Home' || event.key === 'End'
    ) {
      scheduleKeydownSync()
    }
  }

  const onInput = () => {
    clearAffinity()
    sync()
    queueMicrotask(() => {
      if (active) sync()
    })
  }

  const onSelectionSync = () => {
    commitPendingAffinity()
    sync()
  }

  const onDocumentSelectionChange = () => {
    if (doc.activeElement === input) {
      commitPendingAffinity()
      sync()
    }
  }

  const onScroll = () => {
    sync()
  }

  const affinityBridge: AttachedCaretAffinityBridge = {
    get: () => resolveEffectiveAffinity(input.value, resolveSelectionFocusOffset(input)),
    set: setCaretAffinity,
  }

  shikitor[ATTACHED_CARET_GEOMETRY_SYMBOL] = true
  shikitor[ATTACHED_CARET_AFFINITY_SYMBOL] = affinityBridge
  shikitor._getCursorAbsolutePosition = computeCaretPosition

  input.addEventListener('keydown', onKeyDown)
  input.addEventListener('input', onInput)
  input.addEventListener('select', onSelectionSync)
  input.addEventListener('selectionchange', onSelectionSync)
  input.addEventListener('keyup', onSelectionSync)
  input.addEventListener('pointerdown', clearAffinity)
  input.addEventListener('mouseup', onSelectionSync)
  input.addEventListener('focus', sync)
  input.addEventListener('blur', clearAffinity)
  input.addEventListener('scroll', onScroll)
  doc.addEventListener('selectionchange', onDocumentSelectionChange)

  const Resize = view?.ResizeObserver
  const resizeObserver = Resize === undefined ? undefined : new Resize(scheduleSync)
  resizeObserver?.observe(input)
  resizeObserver?.observe(container)

  const Observer = view?.MutationObserver
  const outputObserver = Observer === undefined ? undefined : new Observer(scheduleSync)
  outputObserver?.observe(output, {
    childList: true,
    attributes: true,
    attributeFilter: ['data-render-kind', 'data-render-version'],
  })

  sync()

  return {
    sync,
    dispose() {
      active = false
      imeAlignment.dispose()
      if (syncFrame !== undefined && typeof view?.cancelAnimationFrame === 'function') {
        view.cancelAnimationFrame(syncFrame)
      }
      syncFrame = undefined
      if (keydownSyncFrame !== undefined && typeof view?.cancelAnimationFrame === 'function') {
        view.cancelAnimationFrame(keydownSyncFrame)
      }
      keydownSyncFrame = undefined
      resizeObserver?.disconnect()
      outputObserver?.disconnect()
      input.removeEventListener('keydown', onKeyDown)
      input.removeEventListener('input', onInput)
      input.removeEventListener('select', onSelectionSync)
      input.removeEventListener('selectionchange', onSelectionSync)
      input.removeEventListener('keyup', onSelectionSync)
      input.removeEventListener('pointerdown', clearAffinity)
      input.removeEventListener('mouseup', onSelectionSync)
      input.removeEventListener('focus', sync)
      input.removeEventListener('blur', clearAffinity)
      input.removeEventListener('scroll', onScroll)
      doc.removeEventListener('selectionchange', onDocumentSelectionChange)
      if (shikitor._getCursorAbsolutePosition === computeCaretPosition) {
        shikitor._getCursorAbsolutePosition = previousCursorPosition
      }
      delete shikitor[ATTACHED_CARET_GEOMETRY_SYMBOL]
      delete shikitor[ATTACHED_CARET_AFFINITY_SYMBOL]
      mirror?.remove()
      mirror = undefined
    },
  }
}
