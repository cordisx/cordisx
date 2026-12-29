import type { Shikitor } from '@shikitor/core'
import type { AtomicReplacementRange, CollapsedReplacementRange } from '@shikitor/core/plugins/inline-replacements'
import type { MarkdownEditorInlineReplacementRect } from '../../ui.js'
import { sanitizeInlineCssLength } from './markdown-editor-inline-replacements.js'

export const REMOVE_ZONE_WIDTH_PX = 22

const SAFE_CSS_PROPERTY_PATTERN = /^(?:--[a-zA-Z0-9_-]+|[a-zA-Z-]+)$/
const UNSAFE_CSS_VALUE_PATTERN = /(?:url\s*\(|expression\s*\()/i
const INLINE_STYLE_ATTR_HINT_PATTERN = /\bstyle\s*=/i

function isAttrNameChar(code: number): boolean {
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 45
    || code === 95
    || code === 58
}

function isHtmlWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12
}

/**
 * Rewrites HTML `style` attributes on start tags to `data-cx-csp-style` before
 * `DOMParser` parses the markup, so Chromium builds that evaluate CSP inside
 * `DOMParser` never encounter a `style="..."` attribute (`style-src-attr`).
 * Text content outside tags is never modified.
 */
export function rewriteInlineStyleAttributesToData(html: string): string {
  if (!html.includes('<')) return html
  let result = ''
  let cursor = 0
  const length = html.length
  while (cursor < length) {
    const lt = html.indexOf('<', cursor)
    if (lt === -1) {
      result += html.slice(cursor)
      break
    }
    result += html.slice(cursor, lt)
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4)
      const next = endComment === -1 ? length : endComment + 3
      result += html.slice(lt, next)
      cursor = next
      continue
    }
    const nextCode = html.charCodeAt(lt + 1)
    const isStartTag = (nextCode >= 65 && nextCode <= 90) || (nextCode >= 97 && nextCode <= 122)
    if (!isStartTag) {
      result += '<'
      cursor = lt + 1
      continue
    }
    let i = lt + 1
    while (i < length && !isHtmlWhitespace(html.charCodeAt(i)) && html[i] !== '>' && html[i] !== '/') i++
    result += html.slice(lt, i)
    while (i < length) {
      const ch = html[i]!
      if (ch === '>') {
        result += '>'
        i++
        break
      }
      if (isHtmlWhitespace(html.charCodeAt(i)) || ch === '/') {
        result += ch
        i++
        continue
      }
      const attrStart = i
      while (i < length && isAttrNameChar(html.charCodeAt(i))) i++
      const attrName = html.slice(attrStart, i)
      const wsStart = i
      while (i < length && isHtmlWhitespace(html.charCodeAt(i))) i++
      if (html[i] === '=') {
        result += attrName.toLowerCase() === 'style' ? 'data-cx-csp-style' : attrName
        result += html.slice(wsStart, i + 1)
        i++
        while (i < length && isHtmlWhitespace(html.charCodeAt(i))) {
          result += html[i]!
          i++
        }
        const quote = html[i]
        if (quote === '"' || quote === "'") {
          const valStart = i
          i++
          while (i < length && html[i] !== quote) i++
          if (i < length) i++
          result += html.slice(valStart, i)
        } else {
          const valStart = i
          while (i < length && !isHtmlWhitespace(html.charCodeAt(i)) && html[i] !== '>') i++
          result += html.slice(valStart, i)
        }
      } else {
        result += attrName + html.slice(wsStart, i)
        if (attrStart === i) {
          result += html[i]!
          i++
        }
      }
    }
    cursor = i
  }
  return result
}

function splitCssDeclarations(rawStyle: string): string[] {
  const declarations: string[] = []
  let current = ''
  let quote: '"' | "'" | undefined
  let parenDepth = 0
  for (let index = 0; index < rawStyle.length; index++) {
    const ch = rawStyle[index]!
    if (quote !== undefined) {
      current += ch
      if (ch === '\\' && index + 1 < rawStyle.length) {
        current += rawStyle[++index]!
      } else if (ch === quote) {
        quote = undefined
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '(') {
      parenDepth++
      current += ch
      continue
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
      current += ch
      continue
    }
    if (ch === ';' && parenDepth === 0) {
      if (current.trim().length > 0) declarations.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim().length > 0) declarations.push(current)
  return declarations
}

/**
 * Applies CSS declarations through the CSSOM (`style.setProperty`), which is
 * permitted under strict `style-src 'self'` CSP without `'unsafe-inline'`.
 */
export function applyStyleDeclarationsViaCssom(element: HTMLElement, rawStyle: string): void {
  for (const declaration of splitCssDeclarations(rawStyle)) {
    const colon = declaration.indexOf(':')
    if (colon <= 0) continue
    const property = declaration.slice(0, colon).trim()
    let value = declaration.slice(colon + 1).trim()
    if (!SAFE_CSS_PROPERTY_PATTERN.test(property) || value.length === 0 || UNSAFE_CSS_VALUE_PATTERN.test(value)) {
      continue
    }
    let priority = ''
    if (/\s*!important$/i.test(value)) {
      priority = 'important'
      value = value.replace(/\s*!important$/i, '').trim()
    }
    if (value.length === 0) continue
    element.style.setProperty(property, value, priority)
  }
}

/**
 * Syncs `data-cx-inline-width` and `data-cx-inline-height` attributes onto
 * `--shikitor-inline-replacement-size` and `--shikitor-inline-replacement-block-size`
 * via JS CSSOM so inline replacement pills keep their measured dimensions under
 * strict `style-src 'self'` CSP.
 */
export function syncInlineReplacementStyles(output: HTMLElement): void {
  for (const element of output.querySelectorAll<HTMLElement>('[data-shikitor-inline-replacement]')) {
    const width = sanitizeInlineCssLength(element.dataset.cxInlineWidth)
    if (width !== undefined && element.style.getPropertyValue('--shikitor-inline-replacement-size').trim() !== width) {
      element.style.setProperty('--shikitor-inline-replacement-size', width)
    }
    const height = sanitizeInlineCssLength(element.dataset.cxInlineHeight)
    if (
      height !== undefined
      && element.style.getPropertyValue('--shikitor-inline-replacement-block-size').trim() !== height
    ) {
      element.style.setProperty('--shikitor-inline-replacement-block-size', height)
    }
  }
}

/**
 * Intercepts `output.innerHTML = html` from `@shikitor/core`'s HTML render mode
 * so Shiki/Shikitor `style="..."` attributes are stripped inside an inert
 * `DOMParser` document before insertion and re-applied via CSSOM. This keeps
 * syntax highlighting and inline replacement sizing intact with zero
 * `style-src-attr` CSP violations.
 */
export function installCspSafeOutputInnerHtml(output: HTMLElement, onCommit?: () => void): () => void {
  const doc = output.ownerDocument
  const view = doc.defaultView
  if (view === null || typeof view.DOMParser !== 'function') return () => {}
  const protoDescriptor = Object.getOwnPropertyDescriptor(view.Element.prototype, 'innerHTML')
  if (protoDescriptor?.get === undefined || protoDescriptor.set === undefined) return () => {}
  const nativeGet = protoDescriptor.get
  const nativeSet = protoDescriptor.set
  Object.defineProperty(output, 'innerHTML', {
    configurable: true,
    enumerable: protoDescriptor.enumerable ?? true,
    get() {
      return nativeGet.call(this) as string
    },
    set(value: string) {
      const html = String(value ?? '')
      if (html.length === 0) {
        output.replaceChildren()
        onCommit?.()
        return
      }
      if (!INLINE_STYLE_ATTR_HINT_PATTERN.test(html)) {
        nativeSet.call(this, html)
        syncInlineReplacementStyles(output)
        onCommit?.()
        return
      }
      const sanitizedHtml = rewriteInlineStyleAttributesToData(html)
      const parsed = new view.DOMParser().parseFromString(sanitizedHtml, 'text/html')
      const styled: Array<{ readonly element: HTMLElement; readonly rawStyle: string }> = []
      for (const node of parsed.body.querySelectorAll<HTMLElement>('[data-cx-csp-style], [style]')) {
        const rawStyle = node.getAttribute('data-cx-csp-style') ?? node.getAttribute('style')
        node.removeAttribute('data-cx-csp-style')
        node.removeAttribute('style')
        if (rawStyle !== null && rawStyle.trim().length > 0) {
          styled.push({ element: node, rawStyle })
        }
      }
      const nodes = [...parsed.body.childNodes].map(child => doc.adoptNode(child))
      output.replaceChildren(...nodes)
      for (const { element, rawStyle } of styled) {
        applyStyleDeclarationsViaCssom(element, rawStyle)
      }
      syncInlineReplacementStyles(output)
      onCommit?.()
    },
  })
  return () => {
    delete (output as { innerHTML?: string }).innerHTML
  }
}

export interface InlineReplacementHit {
  readonly element: HTMLElement
  readonly id: string
  readonly rect: MarkdownEditorInlineReplacementRect
  readonly start: number
  readonly end: number
  readonly atomic: boolean
  readonly removable: boolean
  readonly isRemoveZone: boolean
}

export interface DomCaretPosition {
  readonly x: number
  readonly yTop: number
  readonly yBottom: number
}

export interface LineSegment {
  readonly start: number
  readonly end: number
  readonly node: Node
  readonly pill?: HTMLElement
}

function parseSourceRange(element: HTMLElement): { readonly start: number; readonly end: number } | undefined {
  const start = Number(element.dataset.shikitorSourceStart)
  const end = Number(element.dataset.shikitorSourceEnd)
  return Number.isInteger(start) && Number.isInteger(end) && end > start ? { start, end } : undefined
}

export function currentReplacementElements(output: HTMLElement, value: string): HTMLElement[] {
  return [...output.querySelectorAll<HTMLElement>('[data-shikitor-inline-replacement]')].filter(element => {
    const range = parseSourceRange(element)
    return range !== undefined && element.dataset.shikitorSourceText === value.slice(range.start, range.end)
  })
}

export function collectAtomicRanges(elements: readonly HTMLElement[]): AtomicReplacementRange[] {
  return elements.flatMap(element => {
    if (element.dataset.shikitorInlineReplacementInteraction !== 'atomic') return []
    const range = parseSourceRange(element)
    return range === undefined ? [] : [{ ...range, interaction: 'atomic' as const }]
  })
}

export function collectCollapsedRanges(elements: readonly HTMLElement[]): CollapsedReplacementRange[] {
  return elements.flatMap(element => {
    if (element.dataset.shikitorInlineReplacementInteraction === 'atomic') return []
    const width = element.getBoundingClientRect().width
    if (width > 0.5) return []
    const range = parseSourceRange(element)
    return range === undefined ? [] : [range]
  })
}

function toPlainRect(rect: DOMRect): MarkdownEditorInlineReplacementRect {
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
  }
}

export function hitTestInlineReplacement(
  output: HTMLElement,
  value: string,
  clientX: number,
  clientY: number,
): InlineReplacementHit | undefined {
  const outputRect = output.getBoundingClientRect()
  if (
    outputRect.width > 0 && outputRect.height > 0
    && (clientX < outputRect.left || clientX > outputRect.right || clientY < outputRect.top
      || clientY > outputRect.bottom)
  ) {
    return undefined
  }
  const elements = currentReplacementElements(output, value)
  for (const element of elements) {
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) continue
    const range = parseSourceRange(element)
    if (range === undefined) continue
    const id = element.dataset.cxInlineId ?? ''
    const removable = element.dataset.cxInlineRemovable === 'true'
    const isRemoveZone = removable && clientX >= rect.right - REMOVE_ZONE_WIDTH_PX
    return {
      element,
      id,
      rect: toPlainRect(rect),
      start: range.start,
      end: range.end,
      atomic: element.dataset.shikitorInlineReplacementInteraction === 'atomic',
      removable,
      isRemoveZone,
    }
  }
  return undefined
}

export function collectLineSegments(lineElement: HTMLElement, lineStart: number, lineEnd: number): LineSegment[] {
  const segments: LineSegment[] = []
  let offset = lineStart
  const walk = (node: Node) => {
    if (node instanceof HTMLElement && node.hasAttribute('data-shikitor-inline-replacement')) {
      const range = parseSourceRange(node)
      const start = range?.start ?? offset
      const end = range?.end ?? start + (node.textContent?.length ?? 0)
      segments.push({ start, end, node, pill: node })
      offset = end
      return
    }
    if (node.nodeType === 3) {
      const length = node.textContent?.length ?? 0
      if (length > 0 && offset < lineEnd) {
        const clampedLength = Math.min(length, lineEnd - offset)
        segments.push({ start: offset, end: offset + clampedLength, node })
        offset += clampedLength
      }
      return
    }
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      walk(child)
    }
  }
  walk(lineElement)
  return segments
}

export function measureTextCharRect(doc: Document, node: Node, charIndex: number): DOMRect | undefined {
  const text = node.textContent ?? ''
  const length = text.length
  if (length === 0 || charIndex < 0 || charIndex >= length) return undefined
  let start = charIndex
  let end = charIndex + 1
  const code = text.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff && start > 0) {
    const prev = text.charCodeAt(start - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) start--
  } else if (code >= 0xd800 && code <= 0xdbff && end < length) {
    const next = text.charCodeAt(end)
    if (next >= 0xdc00 && next <= 0xdfff) end++
  }
  const range = doc.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  const rects = range.getClientRects()
  const rect = rects.length > 0 ? rects[0]! : range.getBoundingClientRect()
  return rect.width > 0 || rect.height > 0 ? rect : undefined
}

function resolveLineBoundsFromText(
  value: string,
  rawOffset: number,
): { readonly line: number; readonly lineStart: number; readonly lineEnd: number } {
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
  while (lineEnd < value.length && value[lineEnd] !== '\n') lineEnd++
  return { line, lineStart, lineEnd }
}

function findDomSegmentRectAt(
  doc: Document,
  segments: readonly LineSegment[],
  offset: number,
  side: 'before' | 'at',
): DOMRect | undefined {
  if (side === 'before') {
    const prevOffset = offset - 1
    for (let index = segments.length - 1; index >= 0; index--) {
      const segment = segments[index]!
      if (segment.pill !== undefined && offset === segment.end) {
        const rect = segment.pill.getBoundingClientRect()
        if (rect.width > 0 || rect.height > 0) return rect
      } else if (segment.pill === undefined && prevOffset >= segment.start && prevOffset < segment.end) {
        const rect = measureTextCharRect(doc, segment.node, prevOffset - segment.start)
        if (rect !== undefined) return rect
      }
    }
    return undefined
  }
  for (const segment of segments) {
    if (segment.pill !== undefined && offset === segment.start) {
      const rect = segment.pill.getBoundingClientRect()
      if (rect.width > 0 || rect.height > 0) return rect
    } else if (segment.pill === undefined && offset >= segment.start && offset < segment.end) {
      const rect = measureTextCharRect(doc, segment.node, offset - segment.start)
      if (rect !== undefined) return rect
    }
  }
  return undefined
}

export function resolveDomCaretPosition(
  output: HTMLElement,
  container: HTMLElement,
  source: string | Shikitor,
  offset: number,
  lineHeight: number,
  affinity: 'downstream' | 'upstream' = 'downstream',
): DomCaretPosition | undefined {
  const containerRect = container.getBoundingClientRect()
  if (containerRect.width <= 0) return undefined
  const value = typeof source === 'string' ? source : source.value
  const clampedOffset = Math.max(0, Math.min(value.length, Math.trunc(offset)))
  const { line, lineStart, lineEnd } = resolveLineBoundsFromText(value, clampedOffset)
  const lineElement = output.querySelector<HTMLElement>(`.shikitor-output-line[data-line="${line}"]`)
  if (lineElement === null) return undefined
  const doc = output.ownerDocument
  const view = doc.defaultView
  const lineWhiteSpace = view?.getComputedStyle(lineElement).whiteSpace ?? 'pre-wrap'
  const wraps = lineWhiteSpace !== 'pre' && lineWhiteSpace !== 'nowrap'
  const contentWidth = container.clientWidth || containerRect.width
  const maxX = wraps && contentWidth > 2 ? contentWidth - 2 : Number.POSITIVE_INFINITY
  const toContent = (clientX: number, clientTop: number, height: number): DomCaretPosition => {
    const alignedTop = height > 0 ? clientTop + (height - lineHeight) / 2 : clientTop
    const yTop = Math.max(0, alignedTop - containerRect.top + output.scrollTop)
    return {
      x: Math.min(maxX, Math.max(0, clientX - containerRect.left + output.scrollLeft)),
      yTop,
      yBottom: yTop + lineHeight,
    }
  }

  if (lineStart === lineEnd) {
    const lineRect = lineElement.getBoundingClientRect()
    return toContent(lineRect.left, lineRect.top, lineRect.height || lineHeight)
  }

  const segments = collectLineSegments(lineElement, lineStart, lineEnd)

  // At a soft-wrap boundary with upstream affinity (e.g. Cmd+Right / End on row 1),
  // stay on the right edge of the preceding unit instead of jumping to column 0 of row 2.
  if (affinity === 'upstream' && clampedOffset > lineStart && clampedOffset < lineEnd) {
    const prevRect = findDomSegmentRectAt(doc, segments, clampedOffset, 'before')
    const currRect = findDomSegmentRectAt(doc, segments, clampedOffset, 'at')
    if (prevRect !== undefined && currRect !== undefined && currRect.top > prevRect.bottom - 1) {
      return toContent(prevRect.right, prevRect.top, prevRect.height)
    }
  }

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!
    if (segment.pill !== undefined) {
      if (clampedOffset < segment.start || clampedOffset > segment.end) continue
      const pillRect = segment.pill.getBoundingClientRect()
      if (pillRect.width <= 0 && pillRect.height <= 0) continue
      if (clampedOffset === segment.start) return toContent(pillRect.left, pillRect.top, pillRect.height)
      if (clampedOffset === segment.end) {
        if (affinity !== 'upstream') {
          const next = segments[index + 1]
          if (next?.pill !== undefined && next.start === clampedOffset) {
            const nextRect = next.pill.getBoundingClientRect()
            if (nextRect.top > pillRect.bottom - 1 && (nextRect.width > 0 || nextRect.height > 0)) {
              return toContent(nextRect.left, nextRect.top, nextRect.height)
            }
          } else if (
            next !== undefined && next.pill === undefined && next.start === clampedOffset && next.end > next.start
          ) {
            const nextCharRect = measureTextCharRect(doc, next.node, 0)
            if (nextCharRect !== undefined && nextCharRect.top > pillRect.bottom - 1) {
              return toContent(nextCharRect.left, nextCharRect.top, nextCharRect.height)
            }
          }
        }
        return toContent(pillRect.right, pillRect.top, pillRect.height)
      }
      const midpoint = segment.start + (segment.end - segment.start) / 2
      return toContent(clampedOffset < midpoint ? pillRect.left : pillRect.right, pillRect.top, pillRect.height)
    }
    if (clampedOffset >= segment.start && clampedOffset < segment.end) {
      const charRect = measureTextCharRect(doc, segment.node, clampedOffset - segment.start)
      if (charRect !== undefined) return toContent(charRect.left, charRect.top, charRect.height)
    }
  }

  // Offset is at the end of a segment (e.g. end of line or immediately before a pill).
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index]
    if (segment === undefined || clampedOffset !== segment.end) continue
    if (segment.pill !== undefined) {
      const pillRect = segment.pill.getBoundingClientRect()
      if (pillRect.width > 0 || pillRect.height > 0) return toContent(pillRect.right, pillRect.top, pillRect.height)
    } else if (segment.end > segment.start) {
      const prevRect = measureTextCharRect(doc, segment.node, segment.end - segment.start - 1)
      if (prevRect !== undefined) return toContent(prevRect.right, prevRect.top, prevRect.height)
    }
  }
  return undefined
}

export function resolveDomPointerOffset(
  output: HTMLElement,
  shikitor: Shikitor,
  clientX: number,
  clientY: number,
): number | undefined {
  const lineElements = [...output.querySelectorAll<HTMLElement>('.shikitor-output-line[data-line]')]
  if (lineElements.length === 0) return undefined

  let targetLine: HTMLElement | undefined
  let bestLineDistance = Number.POSITIVE_INFINITY
  for (const lineElement of lineElements) {
    const rect = lineElement.getBoundingClientRect()
    if (rect.height <= 0) continue
    const distance = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0
    if (distance < bestLineDistance) {
      bestLineDistance = distance
      targetLine = lineElement
      if (distance === 0) break
    }
  }
  if (targetLine === undefined) return undefined

  const lineNumber = Number(targetLine.dataset.line)
  if (!Number.isInteger(lineNumber) || lineNumber < 1) return undefined
  const lineStart = shikitor.rawTextHelper.lineStart({ line: lineNumber, character: 0 })
  const lineEnd = shikitor.rawTextHelper.lineEnd({ line: lineNumber, character: 0 })
  if (lineStart === lineEnd) return lineStart

  const segments = collectLineSegments(targetLine, lineStart, lineEnd)
  const doc = output.ownerDocument
  let bestOffset = lineStart
  let bestYDist = Number.POSITIVE_INFINITY
  let bestXDist = Number.POSITIVE_INFINITY

  const consider = (offset: number, x: number, top: number, bottom: number) => {
    const yDist = clientY < top ? top - clientY : clientY > bottom ? clientY - bottom : 0
    const xDist = Math.abs(clientX - x)
    if (yDist < bestYDist - 0.5 || (Math.abs(yDist - bestYDist) <= 0.5 && xDist < bestXDist)) {
      bestYDist = yDist
      bestXDist = xDist
      bestOffset = offset
    }
  }

  for (const segment of segments) {
    if (segment.pill !== undefined) {
      const rect = segment.pill.getBoundingClientRect()
      if (rect.width <= 0 && rect.height <= 0) continue
      consider(segment.start, rect.left, rect.top, rect.bottom)
      consider(segment.end, rect.right, rect.top, rect.bottom)
      continue
    }
    const segLen = segment.end - segment.start
    if (segLen <= 0) continue
    const fullRange = doc.createRange()
    fullRange.setStart(segment.node, 0)
    fullRange.setEnd(segment.node, segLen)
    const boxRects = [...fullRange.getClientRects()]
    if (boxRects.length === 0) continue
    // Check if any visual row of this text node is close enough to beat bestYDist.
    let minNodeYDist = Number.POSITIVE_INFINITY
    for (const r of boxRects) {
      const d = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0
      if (d < minNodeYDist) minNodeYDist = d
    }
    if (minNodeYDist > bestYDist + 2) continue
    for (let index = 0; index < segLen; index++) {
      const rect = measureTextCharRect(doc, segment.node, index)
      if (rect === undefined) continue
      consider(segment.start + index, rect.left, rect.top, rect.bottom)
      if (index === segLen - 1) consider(segment.start + index + 1, rect.right, rect.top, rect.bottom)
    }
  }
  return bestOffset
}

export interface DomSelectionRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

interface SelectionRowBand {
  left: number
  right: number
  top: number
  bottom: number
  maxHeight: number
}

function mergeSelectionRectsByRow(
  rawRects: readonly DomSelectionRect[],
  lineHeight?: number,
): DomSelectionRect[] {
  if (rawRects.length === 0) return []
  const resolvedLineHeight = lineHeight !== undefined && Number.isFinite(lineHeight) && lineHeight > 0
    ? lineHeight
    : undefined
  const rows: SelectionRowBand[] = []
  for (const rect of rawRects) {
    const rectRight = rect.left + rect.width
    const rectBottom = rect.top + rect.height
    const rectCenterY = rect.top + rect.height / 2
    let matched: SelectionRowBand | undefined
    for (const row of rows) {
      const rowCenterY = (row.top + row.bottom) / 2
      const rowHeight = resolvedLineHeight ?? Math.max(row.maxHeight, rect.height)
      if (Math.abs(rectCenterY - rowCenterY) <= rowHeight * 0.6) {
        matched = row
        break
      }
    }
    if (matched !== undefined) {
      matched.left = Math.min(matched.left, rect.left)
      matched.right = Math.max(matched.right, rectRight)
      matched.top = Math.min(matched.top, rect.top)
      matched.bottom = Math.max(matched.bottom, rectBottom)
      matched.maxHeight = Math.max(matched.maxHeight, rect.height)
    } else {
      rows.push({
        left: rect.left,
        right: rectRight,
        top: rect.top,
        bottom: rectBottom,
        maxHeight: rect.height,
      })
    }
  }
  rows.sort((a, b) => a.top - b.top)
  return rows.map(row => {
    const rowHeight = resolvedLineHeight ?? row.maxHeight
    const rowCenterY = (row.top + row.bottom) / 2
    return {
      left: row.left,
      top: rowCenterY - rowHeight / 2,
      width: Math.max(0, row.right - row.left),
      height: rowHeight,
    }
  })
}

export function collectDomSelectionRects(
  output: HTMLElement,
  container: HTMLElement,
  shikitor: Shikitor,
  start: number,
  end: number,
  lineHeight?: number,
): DomSelectionRect[] | undefined {
  const containerRect = container.getBoundingClientRect()
  if (containerRect.width <= 0) return undefined
  const startPos = shikitor.rawTextHelper.resolvePosition(start)
  const endPos = shikitor.rawTextHelper.resolvePosition(end)
  const doc = output.ownerDocument
  const rects: DomSelectionRect[] = []

  for (let line = startPos.line; line <= endPos.line; line++) {
    const lineElement = output.querySelector<HTMLElement>(`.shikitor-output-line[data-line="${line}"]`)
    if (lineElement === null) continue
    const lineStart = shikitor.rawTextHelper.lineStart({ line, character: 0 })
    const lineEnd = shikitor.rawTextHelper.lineEnd({ line, character: 0 })
    const segStart = line === startPos.line ? start : lineStart
    const segEnd = line === endPos.line ? end : lineEnd
    const segments = collectLineSegments(lineElement, lineStart, lineEnd)
    for (const segment of segments) {
      if (segment.end <= segStart || segment.start >= segEnd) continue
      if (segment.pill !== undefined) {
        const pillRect = segment.pill.getBoundingClientRect()
        if (pillRect.width > 0 && pillRect.height > 0) {
          rects.push({
            left: pillRect.left - containerRect.left,
            top: pillRect.top - containerRect.top,
            width: pillRect.width,
            height: pillRect.height,
          })
        }
        continue
      }
      const from = Math.max(0, segStart - segment.start)
      const to = Math.min(segment.end - segment.start, segEnd - segment.start)
      if (to <= from) continue
      const range = doc.createRange()
      range.setStart(segment.node, from)
      range.setEnd(segment.node, to)
      for (const clientRect of range.getClientRects()) {
        if (clientRect.width <= 0 || clientRect.height <= 0) continue
        rects.push({
          left: clientRect.left - containerRect.left,
          top: clientRect.top - containerRect.top,
          width: clientRect.width,
          height: clientRect.height,
        })
      }
    }
  }
  return mergeSelectionRectsByRow(rects, lineHeight)
}
