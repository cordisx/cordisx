import {
  type AtomicReplacementRange,
  normalizeAtomicReplacementSelection,
  resolveAtomicReplacementBoundary,
} from '@shikitor/core/plugins/inline-replacements'
import { isImeComposingKeyboardEvent } from '../../ime-composition.js'
import {
  collectLineSegments,
  type LineSegment,
  measureTextCharRect,
  resolveDomCaretPosition,
} from './markdown-editor-inline-dom.js'

export type CaretAffinity = 'downstream' | 'upstream'

export type CursorShortcutAction =
  | 'line-start'
  | 'line-end'
  | 'paragraph-start'
  | 'paragraph-end'
  | 'doc-start'
  | 'doc-end'
  | 'word-left'
  | 'word-right'
  | 'visual-up'
  | 'visual-down'
  | 'delete-line-start'
  | 'delete-line-end'
  | 'delete-word-left'
  | 'delete-word-right'

export interface KeyboardShortcutLike {
  readonly key: string
  readonly metaKey: boolean
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly shiftKey: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
}

export interface VisualRow {
  readonly startOffset: number
  readonly endOffset: number
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
  readonly isSoftWrappedEnd: boolean
}

export interface VisualVerticalTarget {
  readonly offset: number
  readonly affinity: CaretAffinity
  readonly goalX: number
  readonly boundary: boolean
}

interface NavigatorPlatformLike {
  readonly platform?: string
  readonly userAgent?: string
  readonly userAgentData?: { readonly platform?: string }
}

const MODIFIER_ONLY_KEYS = new Set([
  'Meta',
  'Shift',
  'Control',
  'Alt',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Fn',
  'FnLock',
  'Dead',
])

const APPLE_PLATFORM_PATTERN = /mac|iphone|ipad|ipod|ios/i
const HORIZONTAL_SPACE_PATTERN = /[ \t]/
const WORD_CHAR_PATTERN = /[\p{L}\p{N}_$]/u

let cachedWordSegmenter: Intl.Segmenter | null | undefined

function getWordSegmenter(): Intl.Segmenter | null {
  if (cachedWordSegmenter !== undefined) return cachedWordSegmenter
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      cachedWordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
      return cachedWordSegmenter
    }
  } catch {
    // Fall back to Unicode regex segmentation below.
  }
  cachedWordSegmenter = null
  return null
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

export function isModifierOnlyKey(key: string): boolean {
  return MODIFIER_ONLY_KEYS.has(key)
}

export function isApplePlatform(platform?: string, nav?: NavigatorPlatformLike): boolean {
  if (platform === 'macos' || platform === 'ios') return true
  if (platform === 'windows' || platform === 'linux' || platform === 'android') return false
  const resolvedNav = nav ?? (typeof navigator !== 'undefined' ? (navigator as NavigatorPlatformLike) : undefined)
  const hint = resolvedNav?.userAgentData?.platform || resolvedNav?.platform || resolvedNav?.userAgent || ''
  return APPLE_PLATFORM_PATTERN.test(hint)
}

/**
 * Identifies shortcuts that land at the visual end of a soft-wrapped row with
 * upstream caret affinity (staying on the right edge of row N rather than
 * jumping to column 0 of row N+1).
 */
export function isVisualLineEndShortcut(event: KeyboardShortcutLike, apple: boolean): boolean {
  if (isImeComposingKeyboardEvent(event)) return false
  if (apple && event.key === 'ArrowRight' && event.metaKey && !event.altKey && !event.ctrlKey) return true
  if (event.key === 'End' && !event.ctrlKey && !event.metaKey && !event.altKey) return true
  return false
}

export function classifyCursorShortcut(
  event: KeyboardShortcutLike,
  apple: boolean,
): CursorShortcutAction | undefined {
  if (isImeComposingKeyboardEvent(event)) return undefined
  const { key, metaKey, altKey, ctrlKey, shiftKey } = event

  if (apple) {
    if (metaKey && !altKey && !ctrlKey) {
      if (key === 'ArrowLeft') return 'line-start'
      if (key === 'ArrowRight') return 'line-end'
      if (key === 'ArrowUp') return 'doc-start'
      if (key === 'ArrowDown') return 'doc-end'
      if (key === 'Backspace' && !shiftKey) return 'delete-line-start'
      return undefined
    }
    if (altKey && !metaKey && !ctrlKey) {
      if (key === 'ArrowLeft') return 'word-left'
      if (key === 'ArrowRight') return 'word-right'
      if (key === 'Backspace' && !shiftKey) return 'delete-word-left'
      if (key === 'Delete' && !shiftKey) return 'delete-word-right'
      return undefined
    }
    if (ctrlKey && !metaKey && !altKey) {
      const lower = key.toLowerCase()
      if (lower === 'a') return 'paragraph-start'
      if (lower === 'e') return 'paragraph-end'
      if (lower === 'k' && !shiftKey) return 'delete-line-end'
      return undefined
    }
    if (!metaKey && !altKey && !ctrlKey) {
      if (key === 'Home') return 'line-start'
      if (key === 'End') return 'line-end'
      if (key === 'ArrowUp') return 'visual-up'
      if (key === 'ArrowDown') return 'visual-down'
    }
    return undefined
  }

  if (ctrlKey && !metaKey && !altKey) {
    if (key === 'ArrowLeft') return 'word-left'
    if (key === 'ArrowRight') return 'word-right'
    if (key === 'Home') return 'doc-start'
    if (key === 'End') return 'doc-end'
    if (key === 'Backspace' && !shiftKey) return 'delete-word-left'
    if (key === 'Delete' && !shiftKey) return 'delete-word-right'
    return undefined
  }
  if (!ctrlKey && !metaKey && !altKey) {
    if (key === 'Home') return 'line-start'
    if (key === 'End') return 'line-end'
    if (key === 'ArrowUp') return 'visual-up'
    if (key === 'ArrowDown') return 'visual-down'
  }
  return undefined
}

function findLastWordStartInSlice(slice: string): number {
  const segmenter = getWordSegmenter()
  if (segmenter !== null) {
    const segments = [...segmenter.segment(slice)]
    let index = segments.length - 1
    while (index >= 0 && /^\s+$/.test(segments[index]!.segment)) index--
    if (index < 0) return 0
    const last = segments[index]!
    if (last.isWordLike) return last.index
    while (index > 0 && !segments[index - 1]!.isWordLike && !/^\s+$/.test(segments[index - 1]!.segment)) {
      index--
    }
    return segments[index]!.index
  }
  let pos = slice.length
  while (pos > 0 && HORIZONTAL_SPACE_PATTERN.test(slice[pos - 1]!)) pos--
  if (pos === 0) return 0
  const isWord = WORD_CHAR_PATTERN.test(slice[pos - 1]!)
  while (pos > 0) {
    const ch = slice[pos - 1]!
    if (HORIZONTAL_SPACE_PATTERN.test(ch) || WORD_CHAR_PATTERN.test(ch) !== isWord) break
    pos--
  }
  return pos
}

function findFirstWordEndInSlice(slice: string): number {
  const segmenter = getWordSegmenter()
  if (segmenter !== null) {
    const segments = [...segmenter.segment(slice)]
    let index = 0
    while (index < segments.length && /^\s+$/.test(segments[index]!.segment)) index++
    if (index >= segments.length) return slice.length
    const first = segments[index]!
    if (first.isWordLike) return first.index + first.segment.length
    while (
      index + 1 < segments.length
      && !segments[index + 1]!.isWordLike
      && !/^\s+$/.test(segments[index + 1]!.segment)
    ) {
      index++
    }
    const last = segments[index]!
    return last.index + last.segment.length
  }
  let pos = 0
  while (pos < slice.length && HORIZONTAL_SPACE_PATTERN.test(slice[pos]!)) pos++
  if (pos >= slice.length) return slice.length
  const isWord = WORD_CHAR_PATTERN.test(slice[pos]!)
  while (pos < slice.length) {
    const ch = slice[pos]!
    if (HORIZONTAL_SPACE_PATTERN.test(ch) || WORD_CHAR_PATTERN.test(ch) !== isWord) break
    pos++
  }
  return pos
}

/**
 * Resolves word-jump (`Opt+Left`/`Opt+Right` or `Ctrl+Left`/`Ctrl+Right`)
 * treating every atomic inline replacement pill as a single indivisible word.
 */
export function resolveVisualWordOffset(
  value: string,
  rawOffset: number,
  direction: 'left' | 'right',
  atomicRanges: readonly AtomicReplacementRange[],
): number {
  const length = value.length
  const offset = Math.max(0, Math.min(length, Math.trunc(rawOffset)))
  const inside = atomicRanges.find(range => offset > range.start && offset < range.end)
  if (inside !== undefined) {
    return direction === 'left' ? inside.start : inside.end
  }

  if (direction === 'left') {
    let pos = offset
    if (pos <= 0) return 0
    while (pos > 0 && HORIZONTAL_SPACE_PATTERN.test(value[pos - 1]!)) {
      if (atomicRanges.some(range => range.end === pos)) break
      pos--
    }
    if (pos > 0 && value[pos - 1] === '\n') {
      pos--
      if (pos > 0 && value[pos - 1] === '\n') return pos
      while (pos > 0 && HORIZONTAL_SPACE_PATTERN.test(value[pos - 1]!)) {
        if (atomicRanges.some(range => range.end === pos)) break
        pos--
      }
    }
    if (pos <= 0) return 0
    const adjacentPill = atomicRanges.find(range => range.end === pos)
    if (adjacentPill !== undefined) return adjacentPill.start

    let sliceStart = pos
    while (sliceStart > 0 && value[sliceStart - 1] !== '\n') {
      if (atomicRanges.some(range => range.end === sliceStart)) break
      sliceStart--
    }
    const slice = value.slice(sliceStart, pos)
    return sliceStart + findLastWordStartInSlice(slice)
  }

  let pos = offset
  if (pos >= length) return length
  while (pos < length && HORIZONTAL_SPACE_PATTERN.test(value[pos]!)) {
    if (atomicRanges.some(range => range.start === pos)) break
    pos++
  }
  if (pos < length && value[pos] === '\n') {
    pos++
    if (pos < length && value[pos] === '\n') return pos
    while (pos < length && HORIZONTAL_SPACE_PATTERN.test(value[pos]!)) {
      if (atomicRanges.some(range => range.start === pos)) break
      pos++
    }
  }
  if (pos >= length) return length
  const adjacentPill = atomicRanges.find(range => range.start === pos)
  if (adjacentPill !== undefined) return adjacentPill.end

  let sliceEnd = pos
  while (sliceEnd < length && value[sliceEnd] !== '\n') {
    if (atomicRanges.some(range => range.start === sliceEnd)) break
    sliceEnd++
  }
  const slice = value.slice(pos, sliceEnd)
  return pos + findFirstWordEndInSlice(slice)
}

interface VisualUnit {
  readonly start: number
  readonly end: number
  readonly rect: DOMRect | undefined
}

function collectVisualUnits(doc: Document, segments: readonly LineSegment[]): VisualUnit[] {
  const units: VisualUnit[] = []
  for (const segment of segments) {
    if (segment.pill !== undefined) {
      const rect = segment.pill.getBoundingClientRect()
      units.push({
        start: segment.start,
        end: segment.end,
        rect: rect.width > 0 || rect.height > 0 ? rect : undefined,
      })
      continue
    }
    const segLen = segment.end - segment.start
    if (segLen <= 0) continue
    const fullRange = doc.createRange()
    fullRange.setStart(segment.node, 0)
    fullRange.setEnd(segment.node, segLen)
    const boxRects = fullRange.getClientRects()
    if (boxRects.length === 1) {
      const rect = boxRects[0]!
      units.push({
        start: segment.start,
        end: segment.end,
        rect: rect.width > 0 || rect.height > 0 ? rect : undefined,
      })
      continue
    }
    const text = segment.node.textContent ?? ''
    for (let index = 0; index < segLen; index++) {
      const code = text.charCodeAt(index)
      const step = isHighSurrogate(code) && index + 1 < segLen && isLowSurrogate(text.charCodeAt(index + 1)) ? 2 : 1
      const rect = measureTextCharRect(doc, segment.node, index)
      units.push({
        start: segment.start + index,
        end: segment.start + index + step,
        rect,
      })
      if (step === 2) index++
    }
  }
  return units
}

export function collectVisualRowsForLine(
  output: HTMLElement,
  line: number,
  lineStart: number,
  lineEnd: number,
  lineHeight: number,
): VisualRow[] | undefined {
  const lineElement = output.querySelector<HTMLElement>(`.shikitor-output-line[data-line="${line}"]`)
  if (lineElement === null) return undefined
  if (lineStart === lineEnd) {
    const rect = lineElement.getBoundingClientRect()
    if (rect.height <= 0 && rect.width <= 0) return undefined
    return [{
      startOffset: lineStart,
      endOffset: lineEnd,
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.left,
      isSoftWrappedEnd: false,
    }]
  }

  const segments = collectLineSegments(lineElement, lineStart, lineEnd)
  if (segments.length === 0) return undefined
  const units = collectVisualUnits(output.ownerDocument, segments)
  if (units.length === 0) return undefined

  interface MutableRow {
    startOffset: number
    endOffset: number
    top: number
    bottom: number
    left: number
    right: number
  }

  const rows: MutableRow[] = []
  for (const unit of units) {
    if (unit.rect === undefined) {
      const last = rows[rows.length - 1]
      if (last !== undefined) last.endOffset = unit.end
      continue
    }
    const current = rows[rows.length - 1]
    if (current === undefined) {
      rows.push({
        startOffset: unit.start,
        endOffset: unit.end,
        top: unit.rect.top,
        bottom: unit.rect.bottom,
        left: unit.rect.left,
        right: unit.rect.right,
      })
      continue
    }
    const currentCenterY = (current.top + current.bottom) / 2
    const unitCenterY = (unit.rect.top + unit.rect.bottom) / 2
    const wrappedToNewRow = unit.rect.top > current.bottom - 1
      || (unitCenterY - currentCenterY > lineHeight * 0.5 && unit.rect.top > current.top + 1)
    if (wrappedToNewRow) {
      rows.push({
        startOffset: unit.start,
        endOffset: unit.end,
        top: unit.rect.top,
        bottom: unit.rect.bottom,
        left: unit.rect.left,
        right: unit.rect.right,
      })
    } else {
      current.endOffset = unit.end
      current.top = Math.min(current.top, unit.rect.top)
      current.bottom = Math.max(current.bottom, unit.rect.bottom)
      current.left = Math.min(current.left, unit.rect.left)
      current.right = Math.max(current.right, unit.rect.right)
    }
  }

  if (rows.length === 0) return undefined
  rows[0]!.startOffset = lineStart
  rows[rows.length - 1]!.endOffset = lineEnd
  return rows.map((row, index) => ({
    ...row,
    isSoftWrappedEnd: index < rows.length - 1,
  }))
}

export function resolveVisualRowIndexForOffset(
  rows: readonly VisualRow[],
  offset: number,
  affinity: CaretAffinity,
): number {
  if (rows.length <= 1) return 0
  for (let index = 0; index < rows.length - 1; index++) {
    const row = rows[index]!
    const next = rows[index + 1]!
    if (offset === row.endOffset && offset === next.startOffset) {
      return affinity === 'upstream' ? index : index + 1
    }
  }
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    if (offset >= row.startOffset && offset <= row.endOffset) return index
  }
  return offset <= rows[0]!.startOffset ? 0 : rows.length - 1
}

function resolveLineRangeByNumber(
  value: string,
  targetLine: number,
): { readonly lineStart: number; readonly lineEnd: number } | undefined {
  if (targetLine < 1) return undefined
  let line = 1
  let start = 0
  if (targetLine > 1) {
    for (let index = 0; index < value.length; index++) {
      if (value[index] === '\n') {
        line++
        start = index + 1
        if (line === targetLine) break
      }
    }
    if (line !== targetLine) return undefined
  }
  let end = start
  while (end < value.length && value[end] !== '\n') end++
  return { lineStart: start, lineEnd: end }
}

function resolveClosestOffsetInVisualRow(
  output: HTMLElement,
  line: number,
  lineStart: number,
  lineEnd: number,
  row: VisualRow,
  targetClientX: number,
): { readonly offset: number; readonly affinity: CaretAffinity } {
  if (row.startOffset === row.endOffset) {
    return { offset: row.startOffset, affinity: 'downstream' }
  }
  const lineElement = output.querySelector<HTMLElement>(`.shikitor-output-line[data-line="${line}"]`)
  if (lineElement === null) {
    return { offset: row.startOffset, affinity: 'downstream' }
  }
  const doc = output.ownerDocument
  const segments = collectLineSegments(lineElement, lineStart, lineEnd)

  let bestOffset = row.startOffset
  let bestAffinity: CaretAffinity = 'downstream'
  let bestDist = Number.POSITIVE_INFINITY

  const consider = (offset: number, x: number, isRowRightEdge: boolean) => {
    const dist = Math.abs(targetClientX - x)
    if (dist < bestDist - 0.1) {
      bestDist = dist
      bestOffset = offset
      bestAffinity = isRowRightEdge && row.isSoftWrappedEnd ? 'upstream' : 'downstream'
    }
  }

  for (const segment of segments) {
    if (segment.end <= row.startOffset || segment.start >= row.endOffset) continue
    if (segment.pill !== undefined) {
      const rect = segment.pill.getBoundingClientRect()
      if (rect.width <= 0 && rect.height <= 0) continue
      consider(segment.start, rect.left, false)
      consider(segment.end, rect.right, segment.end === row.endOffset)
      continue
    }
    const text = segment.node.textContent ?? ''
    const from = Math.max(0, row.startOffset - segment.start)
    const to = Math.min(segment.end - segment.start, row.endOffset - segment.start)
    for (let index = from; index < to; index++) {
      const code = text.charCodeAt(index)
      const step = isHighSurrogate(code) && index + 1 < to && isLowSurrogate(text.charCodeAt(index + 1)) ? 2 : 1
      const rect = measureTextCharRect(doc, segment.node, index)
      if (rect !== undefined) {
        consider(segment.start + index, rect.left, false)
        if (segment.start + index + step === row.endOffset) {
          consider(row.endOffset, rect.right, true)
        }
      }
      if (step === 2) index++
    }
  }
  return { offset: bestOffset, affinity: bestAffinity }
}

/**
 * Resolves `ArrowUp` / `ArrowDown` across visual rows in `.shikitor-output`,
 * handling soft-wrapped lines containing folded inline pills whose visual rows
 * diverge from the hidden `<textarea>`.
 */
export function resolveVisualVerticalTarget(
  output: HTMLElement,
  container: HTMLElement,
  value: string,
  line: number,
  lineStart: number,
  lineEnd: number,
  lineCount: number,
  offset: number,
  affinity: CaretAffinity,
  direction: 'up' | 'down',
  preferredX: number | undefined,
  lineHeight: number,
): VisualVerticalTarget | undefined {
  const containerRect = container.getBoundingClientRect()
  if (containerRect.width <= 0) return undefined
  const currentRows = collectVisualRowsForLine(output, line, lineStart, lineEnd, lineHeight)
  if (currentRows === undefined || currentRows.length === 0) return undefined

  const currentPos = resolveDomCaretPosition(output, container, value, offset, lineHeight, affinity)
  const goalX = preferredX ?? currentPos?.x ?? 0
  const targetClientX = containerRect.left + goalX - output.scrollLeft
  const currentRowIndex = resolveVisualRowIndexForOffset(currentRows, offset, affinity)

  if (direction === 'up') {
    if (currentRowIndex > 0) {
      const targetRow = currentRows[currentRowIndex - 1]!
      const resolved = resolveClosestOffsetInVisualRow(output, line, lineStart, lineEnd, targetRow, targetClientX)
      return { ...resolved, goalX, boundary: false }
    }
    if (line > 1) {
      const prevRange = resolveLineRangeByNumber(value, line - 1)
      if (prevRange === undefined) return undefined
      const prevRows = collectVisualRowsForLine(output, line - 1, prevRange.lineStart, prevRange.lineEnd, lineHeight)
      if (prevRows === undefined || prevRows.length === 0) return undefined
      const targetRow = prevRows[prevRows.length - 1]!
      const resolved = resolveClosestOffsetInVisualRow(
        output,
        line - 1,
        prevRange.lineStart,
        prevRange.lineEnd,
        targetRow,
        targetClientX,
      )
      return { ...resolved, goalX, boundary: false }
    }
    return { offset: 0, affinity: 'downstream', goalX, boundary: true }
  }

  if (currentRowIndex < currentRows.length - 1) {
    const targetRow = currentRows[currentRowIndex + 1]!
    const resolved = resolveClosestOffsetInVisualRow(output, line, lineStart, lineEnd, targetRow, targetClientX)
    return { ...resolved, goalX, boundary: false }
  }
  if (line < lineCount) {
    const nextRange = resolveLineRangeByNumber(value, line + 1)
    if (nextRange === undefined) return undefined
    const nextRows = collectVisualRowsForLine(output, line + 1, nextRange.lineStart, nextRange.lineEnd, lineHeight)
    if (nextRows === undefined || nextRows.length === 0) return undefined
    const targetRow = nextRows[0]!
    const resolved = resolveClosestOffsetInVisualRow(
      output,
      line + 1,
      nextRange.lineStart,
      nextRange.lineEnd,
      targetRow,
      targetClientX,
    )
    return { ...resolved, goalX, boundary: false }
  }
  return { offset: value.length, affinity: 'downstream', goalX, boundary: true }
}

export interface InlineShortcutExecutionContext {
  readonly event: KeyboardEvent
  readonly input: HTMLTextAreaElement
  readonly output: HTMLElement
  readonly container: HTMLElement
  readonly apple: boolean
  readonly editable: boolean
  readonly atomicRanges: readonly AtomicReplacementRange[]
  readonly lineHeight: number
  readonly anchor: number
  readonly focus: number
  readonly affinity: CaretAffinity
  readonly preferredVerticalX: number | undefined
  readonly resolveLineBounds: (
    value: string,
    offset: number,
  ) => { readonly line: number; readonly lineStart: number; readonly lineEnd: number; readonly lineCount: number }
  readonly applySelection: (anchor: number, focus: number, affinity?: CaretAffinity) => void
  readonly deleteRange: (start: number, end: number, key: 'Backspace' | 'Delete') => void
  readonly setPreferredVerticalX: (x: number | undefined) => void
}

/**
 * Executes visual-DOM cursor navigation and atomic-safe range deletion shortcuts
 * when inline replacements are active. Returns `true` when the shortcut was handled.
 */
export function executeInlineReplacementShortcut(ctx: InlineShortcutExecutionContext): boolean {
  const { event, input, output, container, apple, editable, atomicRanges, lineHeight, anchor, focus, affinity } = ctx
  const shortcut = classifyCursorShortcut(event, apple)
  if (shortcut === undefined) return false
  const liveValue = input.value

  const deleteNormalizedSelection = (key: 'Backspace' | 'Delete') => {
    const normalized = normalizeAtomicReplacementSelection(anchor, focus, atomicRanges)
    const start = Math.min(normalized.anchor, normalized.focus)
    const end = Math.max(normalized.anchor, normalized.focus)
    if (end > start) ctx.deleteRange(start, end, key)
  }

  if (shortcut === 'delete-line-start' && editable) {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (input.selectionStart !== input.selectionEnd) {
      deleteNormalizedSelection('Backspace')
      return true
    }
    const bounds = ctx.resolveLineBounds(liveValue, focus)
    const rows = collectVisualRowsForLine(output, bounds.line, bounds.lineStart, bounds.lineEnd, lineHeight)
    const row = rows?.[resolveVisualRowIndexForOffset(rows, focus, affinity)]
    const rowStart = resolveAtomicReplacementBoundary(row?.startOffset ?? bounds.lineStart, 'left', atomicRanges)
    const deleteStart = focus > rowStart
      ? rowStart
      : focus > 0 && liveValue[focus - 1] === '\n'
      ? focus - 1
      : focus
    if (deleteStart < focus) ctx.deleteRange(deleteStart, focus, 'Backspace')
    return true
  }

  if (shortcut === 'delete-line-end' && editable) {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (input.selectionStart !== input.selectionEnd) {
      deleteNormalizedSelection('Delete')
      return true
    }
    const bounds = ctx.resolveLineBounds(liveValue, focus)
    const lineEnd = resolveAtomicReplacementBoundary(bounds.lineEnd, 'right', atomicRanges)
    const deleteEnd = focus < lineEnd
      ? lineEnd
      : focus < liveValue.length && liveValue[focus] === '\n'
      ? focus + 1
      : focus
    if (deleteEnd > focus) ctx.deleteRange(focus, deleteEnd, 'Delete')
    return true
  }

  if ((shortcut === 'delete-word-left' || shortcut === 'delete-word-right') && editable) {
    const deleteKey = shortcut === 'delete-word-left' ? 'Backspace' : 'Delete'
    event.preventDefault()
    event.stopImmediatePropagation()
    if (input.selectionStart !== input.selectionEnd) {
      deleteNormalizedSelection(deleteKey)
      return true
    }
    const target = resolveVisualWordOffset(
      liveValue,
      focus,
      shortcut === 'delete-word-left' ? 'left' : 'right',
      atomicRanges,
    )
    const start = Math.min(focus, target)
    const end = Math.max(focus, target)
    if (end > start) ctx.deleteRange(start, end, deleteKey)
    return true
  }

  if (shortcut === 'line-start' || shortcut === 'line-end') {
    const direction = shortcut === 'line-start' ? 'left' : 'right'
    const baseOffset = !event.shiftKey && input.selectionStart !== input.selectionEnd
      ? (direction === 'left' ? input.selectionStart : input.selectionEnd)
      : focus
    const bounds = ctx.resolveLineBounds(liveValue, baseOffset)
    const rows = collectVisualRowsForLine(output, bounds.line, bounds.lineStart, bounds.lineEnd, lineHeight)
    const row = rows?.[resolveVisualRowIndexForOffset(rows, baseOffset, affinity)]
    const rawTarget = direction === 'left' ? (row?.startOffset ?? bounds.lineStart) : (row?.endOffset ?? bounds.lineEnd)
    const targetOffset = resolveAtomicReplacementBoundary(rawTarget, direction, atomicRanges)
    const nextAffinity: CaretAffinity = direction === 'right' && row?.isSoftWrappedEnd === true
      ? 'upstream'
      : 'downstream'
    event.preventDefault()
    event.stopImmediatePropagation()
    ctx.applySelection(event.shiftKey ? anchor : targetOffset, targetOffset, nextAffinity)
    return true
  }

  if (shortcut === 'paragraph-start' || shortcut === 'paragraph-end') {
    const direction = shortcut === 'paragraph-start' ? 'left' : 'right'
    const bounds = ctx.resolveLineBounds(liveValue, focus)
    const targetOffset = resolveAtomicReplacementBoundary(
      direction === 'left' ? bounds.lineStart : bounds.lineEnd,
      direction,
      atomicRanges,
    )
    event.preventDefault()
    event.stopImmediatePropagation()
    ctx.applySelection(event.shiftKey ? anchor : targetOffset, targetOffset, 'downstream')
    return true
  }

  if (shortcut === 'doc-start' || shortcut === 'doc-end') {
    const targetOffset = shortcut === 'doc-start' ? 0 : liveValue.length
    event.preventDefault()
    event.stopImmediatePropagation()
    ctx.applySelection(event.shiftKey ? anchor : targetOffset, targetOffset, 'downstream')
    return true
  }

  if (shortcut === 'word-left' || shortcut === 'word-right') {
    const direction = shortcut === 'word-left' ? 'left' : 'right'
    const baseOffset = !event.shiftKey && input.selectionStart !== input.selectionEnd
      ? (direction === 'left' ? input.selectionStart : input.selectionEnd)
      : focus
    const targetOffset = resolveVisualWordOffset(liveValue, baseOffset, direction, atomicRanges)
    event.preventDefault()
    event.stopImmediatePropagation()
    ctx.applySelection(event.shiftKey ? anchor : targetOffset, targetOffset, 'downstream')
    return true
  }

  if (shortcut === 'visual-up' || shortcut === 'visual-down') {
    const direction = shortcut === 'visual-up' ? 'up' : 'down'
    const baseOffset = !event.shiftKey && input.selectionStart !== input.selectionEnd
      ? (direction === 'up' ? input.selectionStart : input.selectionEnd)
      : focus
    const bounds = ctx.resolveLineBounds(liveValue, baseOffset)
    const verticalTarget = resolveVisualVerticalTarget(
      output,
      container,
      liveValue,
      bounds.line,
      bounds.lineStart,
      bounds.lineEnd,
      bounds.lineCount,
      baseOffset,
      affinity,
      direction,
      ctx.preferredVerticalX,
      lineHeight,
    )
    if (verticalTarget === undefined) return false
    if (verticalTarget.boundary && !apple && !event.shiftKey) return true
    ctx.setPreferredVerticalX(verticalTarget.goalX)
    event.preventDefault()
    event.stopImmediatePropagation()
    ctx.applySelection(
      event.shiftKey ? anchor : verticalTarget.offset,
      verticalTarget.offset,
      verticalTarget.affinity,
    )
    return true
  }

  return false
}
