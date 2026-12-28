import type { ShikitorOptions } from '@shikitor/core'
import type { MarkdownEditorInlineReplacement } from '../../ui.js'

export type ShikitorInlineReplacement = NonNullable<ShikitorOptions['inlineReplacements']>[number]

export interface InlinePillFontMetrics {
  readonly fontSizePx: number
  readonly fontFamily: string
  readonly fontWeight: string
}

export interface SanitizedInlineReplacement {
  readonly id: string
  readonly start: number
  readonly end: number
  readonly label: string
  readonly prefix: string
  readonly displayText: string
  readonly title: string
  readonly tone: 'neutral' | 'accent' | 'quote'
  readonly interaction: 'atomic' | 'mapped'
  readonly inlineSize: string
  readonly blockSize: string
  readonly removable: boolean
}

const MIN_PILL_WIDTH_PX = 48
const MAX_PILL_WIDTH_PX = 240
const PILL_HORIZONTAL_PADDING_PX = 4
const PILL_BORDER_PX = 0
const PILL_OUTER_INSET_PX = 0
const PILL_REMOVE_SLOT_PX = 0
const PILL_SAFETY_BUFFER_PX = 2
const PILL_FONT_SCALE = 1
const INLINE_ELLIPSIS = '…'
const DEFAULT_BLOCK_SIZE = '1.55em'
const DEFAULT_FONT_SIZE_PX = 14
const DEFAULT_FONT_FAMILY = 'system-ui, -apple-system, sans-serif'
const DEFAULT_FONT_WEIGHT = '400'
const MAX_ID_LENGTH = 128
const MAX_LABEL_LENGTH = 160
const MAX_PREFIX_LENGTH = 16
const MAX_TITLE_LENGTH = 512

const CONTROL_AND_BIDI_PATTERN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g
const CSS_LENGTH_PATTERN = /^(\d+(?:\.\d+)?)(px|em|rem|ch|%)$/
const WIDE_CHAR_PATTERN =
  /[\u1100-\u11ff\u275d-\u2760\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/
const WIDE_ASCII_PATTERN = /[MWQG@#%&]/
const NARROW_ASCII_PATTERN = /[il1|!.,;:'"`()[\]{} ]/

let cachedMeasureContext: CanvasRenderingContext2D | null | undefined

function getCanvasMeasureContext(ownerDocument?: Document): CanvasRenderingContext2D | null {
  if (cachedMeasureContext !== undefined) return cachedMeasureContext
  try {
    const doc = ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
    if (doc === undefined) return null
    const userAgent = doc.defaultView?.navigator?.userAgent ?? ''
    if (userAgent.includes('jsdom')) {
      cachedMeasureContext = null
      return null
    }
    const canvas = doc.createElement('canvas')
    const ctx = canvas.getContext('2d')
    cachedMeasureContext = ctx
    return ctx
  } catch {
    cachedMeasureContext = null
    return null
  }
}

export function sanitizeInlineText(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_AND_BIDI_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

export function sanitizeInlineCssLength(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  const match = CSS_LENGTH_PATTERN.exec(trimmed)
  if (match === null) return undefined
  const rawValue = match[1]
  const unit = match[2]
  if (rawValue === undefined || unit === undefined) return undefined
  const value = Number.parseFloat(rawValue)
  if (!Number.isFinite(value) || value <= 0) return undefined
  if (unit === 'px' && value > 2000) return undefined
  if ((unit === 'em' || unit === 'rem' || unit === 'ch') && value > 100) return undefined
  if (unit === '%' && value > 100) return undefined
  return `${value}${unit}`
}

function sanitizeTone(raw: unknown): 'neutral' | 'accent' | 'quote' {
  if (raw === 'accent' || raw === 'quote') return raw
  return 'neutral'
}

function sanitizeInteraction(raw: unknown): 'atomic' | 'mapped' {
  return raw === 'mapped' ? 'mapped' : 'atomic'
}

export function estimateTextWidthPx(text: string, fontSizePx: number): number {
  let width = 0
  for (const ch of text) {
    if (ch.length > 1 || WIDE_CHAR_PATTERN.test(ch)) {
      width += fontSizePx * 0.96
    } else if (WIDE_ASCII_PATTERN.test(ch)) {
      width += fontSizePx * 0.68
    } else if (NARROW_ASCII_PATTERN.test(ch)) {
      width += fontSizePx * 0.34
    } else {
      width += fontSizePx * 0.56
    }
  }
  return width
}

export function resolveEditorFontMetrics(input: HTMLTextAreaElement | null): InlinePillFontMetrics {
  const view = input?.ownerDocument.defaultView
  if (input === null || view === null || view === undefined) {
    return {
      fontSizePx: DEFAULT_FONT_SIZE_PX,
      fontFamily: DEFAULT_FONT_FAMILY,
      fontWeight: DEFAULT_FONT_WEIGHT,
    }
  }
  const computed = view.getComputedStyle(input)
  const parsedSize = Number.parseFloat(computed.fontSize)
  return {
    fontSizePx: Number.isFinite(parsedSize) && parsedSize >= 8 && parsedSize <= 72 ? parsedSize : DEFAULT_FONT_SIZE_PX,
    fontFamily: computed.fontFamily || DEFAULT_FONT_FAMILY,
    fontWeight: computed.fontWeight || DEFAULT_FONT_WEIGHT,
  }
}

export interface FittedInlineDisplayText {
  readonly text: string
  readonly widthPx: number
  readonly truncated: boolean
}

function getPillChromeWidthPx(removable: boolean): number {
  return PILL_HORIZONTAL_PADDING_PX
    + PILL_BORDER_PX
    + PILL_OUTER_INSET_PX
    + (removable ? PILL_REMOVE_SLOT_PX : 0)
    + PILL_SAFETY_BUFFER_PX
}

export function measureDisplayTextWidthPx(
  displayText: string,
  metrics: InlinePillFontMetrics,
  ownerDocument?: Document,
): number {
  if (displayText.length === 0) return 0
  const pillFontSize = Math.max(10, Math.round(metrics.fontSizePx * PILL_FONT_SCALE * 10) / 10)
  const ctx = getCanvasMeasureContext(ownerDocument)
  if (ctx !== null) {
    ctx.font = `${metrics.fontWeight || DEFAULT_FONT_WEIGHT} ${pillFontSize}px ${metrics.fontFamily}`
    const measured = ctx.measureText(displayText).width
    if (Number.isFinite(measured) && measured > 0) return measured
  }
  return estimateTextWidthPx(displayText, pillFontSize)
}

export function fitInlineDisplayText(
  displayText: string,
  maxTextWidthPx: number,
  metrics: InlinePillFontMetrics,
  ownerDocument?: Document,
): FittedInlineDisplayText {
  if (displayText.length === 0) return { text: '', widthPx: 0, truncated: false }
  if (maxTextWidthPx <= 0) return { text: '', widthPx: 0, truncated: true }
  const fullWidth = measureDisplayTextWidthPx(displayText, metrics, ownerDocument)
  if (fullWidth <= maxTextWidthPx) {
    return { text: displayText, widthPx: fullWidth, truncated: false }
  }
  const codePoints = Array.from(displayText)
  let low = 0
  let high = codePoints.length - 1
  let bestText = INLINE_ELLIPSIS
  let bestWidth = measureDisplayTextWidthPx(INLINE_ELLIPSIS, metrics, ownerDocument)
  while (low <= high) {
    const mid = (low + high) >>> 1
    const prefix = codePoints.slice(0, mid).join('').replace(/[\s…]+$/u, '')
    const candidate = `${prefix}${INLINE_ELLIPSIS}`
    const candidateWidth = measureDisplayTextWidthPx(candidate, metrics, ownerDocument)
    if (candidateWidth <= maxTextWidthPx) {
      bestText = candidate
      bestWidth = candidateWidth
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return { text: bestText, widthPx: bestWidth, truncated: true }
}

export function computeInlineReplacementWidthPx(
  displayText: string,
  removable: boolean,
  metrics: InlinePillFontMetrics,
  ownerDocument?: Document,
): number {
  const chromeWidthPx = getPillChromeWidthPx(removable)
  const maxTextWidthPx = Math.max(0, MAX_PILL_WIDTH_PX - chromeWidthPx)
  const fitted = fitInlineDisplayText(displayText, maxTextWidthPx, metrics, ownerDocument)
  const total = fitted.widthPx + chromeWidthPx
  return Math.ceil(Math.max(MIN_PILL_WIDTH_PX, Math.min(MAX_PILL_WIDTH_PX, total)))
}

export function sanitizeInlineReplacements(
  value: string,
  items: readonly MarkdownEditorInlineReplacement[] | undefined,
  metrics: InlinePillFontMetrics = {
    fontSizePx: DEFAULT_FONT_SIZE_PX,
    fontFamily: DEFAULT_FONT_FAMILY,
    fontWeight: DEFAULT_FONT_WEIGHT,
  },
  ownerDocument?: Document,
): readonly SanitizedInlineReplacement[] {
  if (items === undefined || items.length === 0 || value.length === 0) return []
  const candidates: Array<{ readonly item: MarkdownEditorInlineReplacement; readonly index: number }> = []
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (item === null || item === undefined) continue
    if (!Number.isInteger(item.start) || !Number.isInteger(item.end)) continue
    if (item.start < 0 || item.end <= item.start || item.end > value.length) continue
    if (value.slice(item.start, item.end).includes('\n')) continue
    candidates.push({ item, index })
  }
  if (candidates.length === 0) return []
  candidates.sort((a, b) => a.item.start - b.item.start || a.item.end - b.item.end || a.index - b.index)

  const result: SanitizedInlineReplacement[] = []
  let lastEnd = 0
  for (const { item, index } of candidates) {
    if (item.start < lastEnd) continue
    lastEnd = item.end
    const id = sanitizeInlineText(item.id, MAX_ID_LENGTH) || `inline-${index}`
    const label = sanitizeInlineText(item.label, MAX_LABEL_LENGTH)
    const prefix = sanitizeInlineText(item.prefix, MAX_PREFIX_LENGTH)
    const rawDisplayText = prefix.length > 0 ? (label.length > 0 ? `${prefix} ${label}` : prefix) : label
    const title = sanitizeInlineText(item.title, MAX_TITLE_LENGTH)
    const tone = sanitizeTone(item.tone)
    const interaction = sanitizeInteraction(item.interaction)
    const removable = item.removable === true
    const explicitInlineSize = sanitizeInlineCssLength(item.inlineSize)
    let displayText = rawDisplayText
    let inlineSize = explicitInlineSize
    if (inlineSize === undefined) {
      const chromeWidthPx = getPillChromeWidthPx(removable)
      const maxTextWidthPx = Math.max(0, MAX_PILL_WIDTH_PX - chromeWidthPx)
      const fitted = fitInlineDisplayText(rawDisplayText, maxTextWidthPx, metrics, ownerDocument)
      displayText = fitted.text
      const widthPx = Math.ceil(
        Math.max(MIN_PILL_WIDTH_PX, Math.min(MAX_PILL_WIDTH_PX, fitted.widthPx + chromeWidthPx)),
      )
      inlineSize = `${widthPx}px`
    }
    const blockSize = sanitizeInlineCssLength(item.blockSize) ?? DEFAULT_BLOCK_SIZE
    result.push({
      id,
      start: item.start,
      end: item.end,
      label,
      prefix,
      displayText,
      title,
      tone,
      interaction,
      inlineSize,
      blockSize,
      removable,
    })
  }
  return result
}

export function toShikitorInlineReplacements(
  items: readonly SanitizedInlineReplacement[],
): ShikitorInlineReplacement[] | undefined {
  if (items.length === 0) return undefined
  return items.map(item => {
    const classes = ['cxr-md-inline-pill', `cxr-md-inline-pill--${item.tone}`]
    if (item.removable) classes.push('cxr-md-inline-pill--removable')
    const properties: Record<string, string> = {
      class: classes.join(' '),
      'data-cx-inline-id': item.id,
      'data-cx-inline-tone': item.tone,
      'data-cx-inline-label': item.label,
      'data-cx-inline-text': item.displayText,
      'data-cx-inline-width': item.inlineSize,
      'data-cx-inline-height': item.blockSize,
    }
    if (item.prefix.length > 0) properties['data-cx-inline-prefix'] = item.prefix
    if (item.removable) properties['data-cx-inline-removable'] = 'true'
    if (item.title.length > 0) properties.title = item.title
    return {
      start: item.start,
      end: item.end,
      interaction: item.interaction,
      inlineSize: item.inlineSize,
      blockSize: item.blockSize,
      properties,
    }
  })
}

export function inlineReplacementSignature(items: readonly SanitizedInlineReplacement[]): string {
  if (items.length === 0) return ''
  return JSON.stringify(items)
}
