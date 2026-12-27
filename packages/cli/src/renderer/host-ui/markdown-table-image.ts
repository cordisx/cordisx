import type { ExtractedMarkdownTable, TableAlignment } from './MarkdownTableBlock.js'

const HEADER_FONT = '600 12.5px ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif'
const BODY_FONT = '400 13.5px ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif'
const PAD_X = 16
const PAD_Y = 11
const MIN_COL_WIDTH = 52
const MAX_COL_WIDTH = 340
const HEADER_LINE_HEIGHT = 18
const BODY_LINE_HEIGHT = 20
const OUTER_MARGIN = 2
const CARD_RADIUS = 10
const MAX_CANVAS_WIDTH = 4096
const MAX_CANVAS_HEIGHT = 8192

export interface TableImagePalette {
  readonly bg: string
  readonly headerBg: string
  readonly zebraBg: string
  readonly border: string
  readonly rowBorder: string
  readonly headerText: string
  readonly bodyText: string
}

const DARK_PALETTE: TableImagePalette = {
  bg: '#16191f',
  headerBg: '#20242b',
  zebraBg: '#1b1f27',
  border: '#353a42',
  rowBorder: '#2a2f38',
  headerText: '#9ca5b5',
  bodyText: '#edf0f4',
}

const LIGHT_PALETTE: TableImagePalette = {
  bg: '#ffffff',
  headerBg: '#f4f6f9',
  zebraBg: '#f9fafb',
  border: '#d8dee6',
  rowBorder: '#e6ebf1',
  headerText: '#57606a',
  bodyText: '#1f2328',
}

/** Resolve dark or light palette from nearest host theme attribute, document dataset, or media query. */
export function resolveTableImagePalette(doc: Document, anchorEl?: HTMLElement | null): TableImagePalette {
  const hostTheme = anchorEl?.closest?.('[data-cordisx-app-theme]')?.getAttribute('data-cordisx-app-theme')
  if (hostTheme === 'light') return LIGHT_PALETTE
  if (hostTheme === 'dark') return DARK_PALETTE
  const docTheme = doc.documentElement?.dataset?.theme
  if (docTheme === 'light') return LIGHT_PALETTE
  if (docTheme === 'dark') return DARK_PALETTE
  const prefersLight = doc.defaultView?.matchMedia?.('(prefers-color-scheme: light)').matches === true
  return prefersLight ? LIGHT_PALETTE : DARK_PALETTE
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + width, y, x + width, y + height, r)
  ctx.arcTo(x + width, y + height, x, y + height, r)
  ctx.arcTo(x, y + height, x, y, r)
  ctx.arcTo(x, y, x + width, y, r)
  ctx.closePath()
}

/** Wrap text by Unicode code points so CJK characters wrap cleanly and multi-unit emoji never split. */
function wrapCellText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const normalized = text.trim()
  if (!normalized) return ['']
  const limit = Math.max(1, maxWidth)
  if (ctx.measureText(normalized).width <= limit) return [normalized]
  const lines: string[] = []
  let current = ''
  for (const ch of Array.from(normalized)) {
    const candidate = current + ch
    if (current && ctx.measureText(candidate).width > limit) {
      lines.push(current)
      current = ch === ' ' ? '' : ch
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current)
  return lines.length > 0 ? lines : ['']
}

function alignTextX(
  x: number,
  colWidth: number,
  alignment: TableAlignment | undefined,
): { readonly x: number; readonly textAlign: CanvasTextAlign } {
  if (alignment === 'center') return { x: x + colWidth / 2, textAlign: 'center' }
  if (alignment === 'right') return { x: x + colWidth - PAD_X, textAlign: 'right' }
  return { x: x + PAD_X, textAlign: 'left' }
}

/** Render an extracted Markdown table into a crisp 2x Retina PNG blob matching the active host theme. */
export async function renderTableToPngBlob(
  doc: Document,
  data: ExtractedMarkdownTable,
  anchorEl?: HTMLElement | null,
): Promise<Blob | null> {
  if (data.columnCount === 0) return null
  const canvas = doc.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  const colCount = data.columnCount
  const palette = resolveTableImagePalette(doc, anchorEl)
  const colWidths = new Array<number>(colCount).fill(MIN_COL_WIDTH)

  ctx.font = HEADER_FONT
  for (let col = 0; col < colCount; col += 1) {
    const header = data.headers[col] ?? ''
    const measured = Math.ceil(ctx.measureText(header).width) + PAD_X * 2
    colWidths[col] = Math.min(MAX_COL_WIDTH, Math.max(colWidths[col]!, measured))
  }

  ctx.font = BODY_FONT
  for (const row of data.rows) {
    for (let col = 0; col < colCount; col += 1) {
      const value = row[col] ?? ''
      const measured = Math.ceil(ctx.measureText(value).width) + PAD_X * 2
      colWidths[col] = Math.min(MAX_COL_WIDTH, Math.max(colWidths[col]!, measured))
    }
  }

  ctx.font = HEADER_FONT
  const headerLines = Array.from(
    { length: colCount },
    (_, col) => wrapCellText(ctx, data.headers[col] ?? '', colWidths[col]! - PAD_X * 2),
  )
  const headerMaxLines = Math.max(1, ...headerLines.map(lines => lines.length))
  const headerHeight = headerMaxLines * HEADER_LINE_HEIGHT + PAD_Y * 2

  ctx.font = BODY_FONT
  const bodyLines = data.rows.map(row =>
    Array.from({ length: colCount }, (_, col) => wrapCellText(ctx, row[col] ?? '', colWidths[col]! - PAD_X * 2))
  )
  const rowHeights = bodyLines.map(row => {
    const maxLines = Math.max(1, ...row.map(lines => lines.length))
    return maxLines * BODY_LINE_HEIGHT + PAD_Y * 2
  })

  const tableWidth = colWidths.reduce((sum, width) => sum + width, 0)
  const tableHeight = headerHeight + rowHeights.reduce((sum, height) => sum + height, 0)
  const totalWidth = tableWidth + OUTER_MARGIN * 2
  const totalHeight = tableHeight + OUTER_MARGIN * 2
  const scale = Math.max(1, Math.min(2, MAX_CANVAS_WIDTH / totalWidth, MAX_CANVAS_HEIGHT / totalHeight))

  canvas.width = Math.ceil(totalWidth * scale)
  canvas.height = Math.ceil(totalHeight * scale)
  ctx.scale(scale, scale)

  const cardX = OUTER_MARGIN
  const cardY = OUTER_MARGIN

  ctx.save()
  drawRoundedRectPath(ctx, cardX, cardY, tableWidth, tableHeight, CARD_RADIUS)
  ctx.clip()

  ctx.fillStyle = palette.bg
  ctx.fillRect(cardX, cardY, tableWidth, tableHeight)

  ctx.fillStyle = palette.headerBg
  ctx.fillRect(cardX, cardY, tableWidth, headerHeight)

  let rowY = cardY + headerHeight
  for (let rowIdx = 0; rowIdx < rowHeights.length; rowIdx += 1) {
    const rowHeight = rowHeights[rowIdx]!
    if (rowIdx % 2 === 1) {
      ctx.fillStyle = palette.zebraBg
      ctx.fillRect(cardX, rowY, tableWidth, rowHeight)
    }
    rowY += rowHeight
  }

  ctx.strokeStyle = palette.border
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(cardX, cardY + headerHeight - 0.5)
  ctx.lineTo(cardX + tableWidth, cardY + headerHeight - 0.5)
  ctx.stroke()

  ctx.strokeStyle = palette.rowBorder
  ctx.lineWidth = 1
  rowY = cardY + headerHeight
  for (let rowIdx = 0; rowIdx < rowHeights.length - 1; rowIdx += 1) {
    rowY += rowHeights[rowIdx]!
    ctx.beginPath()
    ctx.moveTo(cardX, rowY - 0.5)
    ctx.lineTo(cardX + tableWidth, rowY - 0.5)
    ctx.stroke()
  }

  ctx.textBaseline = 'middle'
  ctx.font = HEADER_FONT
  ctx.fillStyle = palette.headerText
  let colX = cardX
  for (let col = 0; col < colCount; col += 1) {
    const colWidth = colWidths[col]!
    const lines = headerLines[col]!
    const align = alignTextX(colX, colWidth, data.alignments[col])
    ctx.textAlign = align.textAlign
    const startY = cardY + (headerHeight - lines.length * HEADER_LINE_HEIGHT) / 2 + HEADER_LINE_HEIGHT / 2
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      ctx.fillText(lines[lineIdx]!, align.x, startY + lineIdx * HEADER_LINE_HEIGHT)
    }
    colX += colWidth
  }

  ctx.font = BODY_FONT
  ctx.fillStyle = palette.bodyText
  rowY = cardY + headerHeight
  for (let rowIdx = 0; rowIdx < bodyLines.length; rowIdx += 1) {
    const row = bodyLines[rowIdx]!
    const rowHeight = rowHeights[rowIdx]!
    colX = cardX
    for (let col = 0; col < colCount; col += 1) {
      const colWidth = colWidths[col]!
      const lines = row[col]!
      const align = alignTextX(colX, colWidth, data.alignments[col])
      ctx.textAlign = align.textAlign
      const startY = rowY + PAD_Y + BODY_LINE_HEIGHT / 2
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
        ctx.fillText(lines[lineIdx]!, align.x, startY + lineIdx * BODY_LINE_HEIGHT)
      }
      colX += colWidth
    }
    rowY += rowHeight
  }

  ctx.restore()

  drawRoundedRectPath(ctx, cardX + 0.5, cardY + 0.5, tableWidth - 1, tableHeight - 1, CARD_RADIUS)
  ctx.strokeStyle = palette.border
  ctx.lineWidth = 1
  ctx.stroke()

  return await new Promise<Blob | null>(resolve => {
    try {
      canvas.toBlob(blob => resolve(blob), 'image/png')
    } catch {
      resolve(null)
    }
  })
}

/** Render an extracted Markdown table as PNG and write it to the clipboard as `image/png`. */
export async function copyTableAsImage(
  doc: Document,
  data: ExtractedMarkdownTable,
  anchorEl?: HTMLElement | null,
): Promise<boolean> {
  const clipboard = doc.defaultView?.navigator?.clipboard
  const ClipboardItemCtor = doc.defaultView?.ClipboardItem ?? globalThis.ClipboardItem
  if (!clipboard || typeof clipboard.write !== 'function' || typeof ClipboardItemCtor !== 'function') {
    return false
  }
  try {
    const pngBlob = await renderTableToPngBlob(doc, data, anchorEl)
    if (!pngBlob) return false
    await clipboard.write([new ClipboardItemCtor({ 'image/png': pngBlob })])
    return true
  } catch {
    return false
  }
}
