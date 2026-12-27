/** @jsxImportSource react */
import {
  type ComponentPropsWithoutRef,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { HostThemeProjection } from '../host-theme.js'
import { HostIcon } from './HostIcon.js'
import markdownTableBlockCss from './markdown-table-block.css?inline'
import { copyTableAsImage } from './markdown-table-image.js'
import { MarkdownTableViewer, TableGlyph } from './MarkdownTableViewer.js'
import { resolveOverlayPortalTarget } from './portal-target.js'

const COPIED_FEEDBACK_MS = 1600
const OUTSIDE_GUTTER_MIN_PX = 48
const MENU_VIEWPORT_EDGE = 8
const MENU_GAP = 6
const SAFE_TABLE_ID_RE = /^t_[a-z0-9_-]+$/iu
const MARKDOWN_TABLE_STYLE_MARKER = 'v1'

function acquireMarkdownTableStyles(doc: Document): () => void {
  let style = doc.querySelector<HTMLStyleElement>(`style[data-cordisx-markdown-table="${MARKDOWN_TABLE_STYLE_MARKER}"]`)
  if (style === null) {
    style = doc.createElement('style')
    style.dataset.cordisxMarkdownTable = MARKDOWN_TABLE_STYLE_MARKER
    style.textContent = markdownTableBlockCss
    ;(doc.head ?? doc.documentElement).append(style)
  }
  const retained = style
  retained.dataset.users = String(Number(retained.dataset.users ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const users = Number(retained.dataset.users ?? 1) - 1
    if (users <= 0) retained.remove()
    else retained.dataset.users = String(users)
  }
}

export const TABLE_DEEP_LINK_HASH_PREFIX = '#cx-table='

export type TableAlignment = 'left' | 'center' | 'right'

export interface ExtractedMarkdownTable {
  readonly headers: readonly string[]
  readonly rows: readonly (readonly string[])[]
  readonly alignments: readonly TableAlignment[]
  readonly columnCount: number
  readonly rowCount: number
}

const ZH_LABELS = {
  toolbar: '表格操作',
  copyMarkdown: '复制 Markdown',
  copiedMarkdown: '已复制 Markdown',
  copyTable: '复制表格（飞书 / Excel）',
  copiedTable: '已复制表格',
  copyImage: '复制为图片',
  copiedImage: '已复制图片',
  downloadCsv: '导出 CSV',
  copyLink: '复制表格链接',
  copiedLink: '已复制表格链接',
  moreActions: '更多表格操作',
  fullscreen: '全屏查看',
  modalTitle: '表格视图',
  close: '关闭',
  zoomIn: '放大',
  zoomOut: '缩小',
  actualSize: '原始尺寸 (1:1)',
  shortMarkdown: 'Markdown',
  shortTable: '表格',
  shortImage: '图片',
  shortCsv: 'CSV',
  shortLink: '复制链接',
  copiedShort: '已复制',
  dimensions: (rows: number, cols: number) => `${rows} 行 × ${cols} 列`,
}

const EN_LABELS: typeof ZH_LABELS = {
  toolbar: 'Table actions',
  copyMarkdown: 'Copy Markdown',
  copiedMarkdown: 'Copied Markdown',
  copyTable: 'Copy table (Feishu / Excel)',
  copiedTable: 'Copied table',
  copyImage: 'Copy as image',
  copiedImage: 'Copied image',
  downloadCsv: 'Export CSV',
  copyLink: 'Copy table link',
  copiedLink: 'Copied table link',
  moreActions: 'More table actions',
  fullscreen: 'View fullscreen',
  modalTitle: 'Table view',
  close: 'Close',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  actualSize: 'Actual size (1:1)',
  shortMarkdown: 'Markdown',
  shortTable: 'Table',
  shortImage: 'Image',
  shortCsv: 'CSV',
  shortLink: 'Copy link',
  copiedShort: 'Copied',
  dimensions: (rows, cols) => `${rows} rows × ${cols} cols`,
}

function resolveLabels(doc: Document | null): typeof ZH_LABELS {
  const lang = doc?.documentElement.lang || (typeof navigator !== 'undefined' ? navigator.language : '')
  return /^zh/iu.test(lang) ? ZH_LABELS : EN_LABELS
}

function normalizeCellText(cell: Element): string {
  return (cell.textContent ?? '').replace(/\r?\n+/gu, ' ').replace(/\s+/gu, ' ').trim()
}

function readCellAlignment(cell: Element | undefined): TableAlignment {
  if (!cell) return 'left'
  const styleAlign = (cell as HTMLElement).style?.textAlign?.trim().toLowerCase()
  const attrAlign = cell.getAttribute('align')?.trim().toLowerCase()
  const raw = styleAlign || attrAlign || ''
  if (raw === 'center') return 'center'
  if (raw === 'right') return 'right'
  return 'left'
}

function rowCells(row: HTMLTableRowElement): HTMLTableCellElement[] {
  return [...row.children].filter(
    (child): child is HTMLTableCellElement => child.tagName === 'TH' || child.tagName === 'TD',
  )
}

function padRow(cells: readonly string[], columnCount: number): string[] {
  if (cells.length >= columnCount) return [...cells]
  return [...cells, ...Array.from({ length: columnCount - cells.length }, () => '')]
}

/** Extract normalized headers, body rows, and column alignments from a rendered table element. */
export function extractTableData(table: HTMLTableElement): ExtractedMarkdownTable {
  const theadRow = table.querySelector('thead tr') as HTMLTableRowElement | null
  const bodyRows: HTMLTableRowElement[] = []
  for (const section of [...table.tBodies, ...(table.tFoot ? [table.tFoot] : [])]) {
    bodyRows.push(...section.rows)
  }

  let headerRow = theadRow
  let dataRows = bodyRows
  if (!headerRow) {
    if (dataRows.length > 0) {
      headerRow = dataRows[0] ?? null
      dataRows = dataRows.slice(1)
    } else if (table.rows.length > 0) {
      headerRow = table.rows[0] ?? null
      dataRows = [...table.rows].slice(1)
    }
  }

  const headerCells = headerRow ? rowCells(headerRow) : []
  const rawHeaders = headerCells.map(normalizeCellText)
  const rawRowCells = dataRows.map(rowCells)
  const rawRows = rawRowCells.map(cells => cells.map(normalizeCellText))

  const columnCount = Math.max(rawHeaders.length, ...rawRows.map(row => row.length), 0)
  const headers = padRow(rawHeaders, columnCount)
  const rows = rawRows.map(row => padRow(row, columnCount))
  const alignments: TableAlignment[] = Array.from({ length: columnCount }, (_, index) => {
    const headerAlign = readCellAlignment(headerCells[index])
    if (headerAlign !== 'left') return headerAlign
    return readCellAlignment(rawRowCells[0]?.[index])
  })

  return {
    headers,
    rows,
    alignments,
    columnCount,
    rowCount: rows.length,
  }
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/gu, '\\|')
}

function markdownAlignmentMarker(alignment: TableAlignment): string {
  if (alignment === 'center') return ':---:'
  if (alignment === 'right') return '---:'
  return '---'
}

/** Serialize extracted table data into GFM Markdown. */
export function serializeTableToMarkdown(data: ExtractedMarkdownTable): string {
  if (data.columnCount === 0) return ''
  const formatRow = (cells: readonly string[]) =>
    `| ${padRow(cells, data.columnCount).map(escapeMarkdownCell).join(' | ')} |`
  const separator = `| ${data.alignments.map(markdownAlignmentMarker).join(' | ')} |`
  return [formatRow(data.headers), separator, ...data.rows.map(formatRow)].join('\n')
}

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** Compute a deterministic URL-safe deep-link ID for a Markdown table. */
export function computeTableDeepLinkId(data: ExtractedMarkdownTable, occurrence = 1): string {
  if (data.columnCount === 0) return ''
  const canonical = serializeTableToMarkdown(data)
  if (!canonical) return ''
  const h1 = fnv1a32(canonical, 0x811c9dc5).toString(36)
  const h2 = fnv1a32(`v1:${canonical}`, 0x9e3779b1).toString(36)
  const baseId = `t_${h1}${h2}`
  return occurrence > 1 ? `${baseId}-${occurrence}` : baseId
}

/** Parse and validate a `#cx-table=<id>` URL hash fragment. */
export function parseTableDeepLinkHash(hash: string): string | null {
  if (!hash.startsWith(TABLE_DEEP_LINK_HASH_PREFIX)) return null
  const raw = hash.slice(TABLE_DEEP_LINK_HASH_PREFIX.length)
  if (!raw) return null
  try {
    const decoded = decodeURIComponent(raw).trim()
    return SAFE_TABLE_ID_RE.test(decoded) ? decoded : null
  } catch {
    return null
  }
}

/** Build a shareable deep-link URL that opens the specified table directly in fullscreen. */
export function buildTableDeepLinkUrl(doc: Document, tableId: string): string {
  const view = doc.defaultView
  const href = view?.location?.href
  if (!href) return `${TABLE_DEEP_LINK_HASH_PREFIX}${encodeURIComponent(tableId)}`
  try {
    const url = new URL(href)
    url.hash = `${TABLE_DEEP_LINK_HASH_PREFIX}${encodeURIComponent(tableId)}`
    return url.toString()
  } catch {
    return `${TABLE_DEEP_LINK_HASH_PREFIX}${encodeURIComponent(tableId)}`
  }
}

function sanitizeTsvCell(value: string): string {
  return value.replace(/[\t\r\n]+/gu, ' ')
}

/** Serialize extracted table data into tab-separated values for spreadsheet paste. */
export function serializeTableToTsv(data: ExtractedMarkdownTable): string {
  if (data.columnCount === 0) return ''
  const lines: string[] = []
  if (data.headers.some(cell => cell.length > 0)) {
    lines.push(padRow(data.headers, data.columnCount).map(sanitizeTsvCell).join('\t'))
  }
  for (const row of data.rows) {
    lines.push(padRow(row, data.columnCount).map(sanitizeTsvCell).join('\t'))
  }
  return lines.join('\n')
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/u.test(value)) {
    return `"${value.replace(/"/gu, '""')}"`
  }
  return value
}

/** Serialize extracted table data into RFC 4180 CSV. */
export function serializeTableToCsv(data: ExtractedMarkdownTable): string {
  if (data.columnCount === 0) return ''
  const lines: string[] = []
  if (data.headers.some(cell => cell.length > 0)) {
    lines.push(padRow(data.headers, data.columnCount).map(escapeCsvCell).join(','))
  }
  for (const row of data.rows) {
    lines.push(padRow(row, data.columnCount).map(escapeCsvCell).join(','))
  }
  return lines.join('\r\n')
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;')
}

/** Serialize extracted table data into clean HTML for rich paste into Feishu Docs / Excel / Notion. */
export function serializeTableToHtml(data: ExtractedMarkdownTable): string {
  if (data.columnCount === 0) return ''
  const alignAttr = (index: number): string => {
    const alignment = data.alignments[index]
    return alignment === 'center' || alignment === 'right' ? ` style="text-align:${alignment}"` : ''
  }
  const renderCells = (tag: 'th' | 'td', cells: readonly string[]) =>
    padRow(cells, data.columnCount)
      .map((cell, index) => `<${tag}${alignAttr(index)}>${escapeHtml(cell)}</${tag}>`)
      .join('')
  const hasHeaders = data.headers.some(cell => cell.length > 0)
  const head = hasHeaders ? `<thead><tr>${renderCells('th', data.headers)}</tr></thead>` : ''
  const body = `<tbody>${data.rows.map(row => `<tr>${renderCells('td', row)}</tr>`).join('')}</tbody>`
  return `<table>${head}${body}</table>`
}

async function copyPlainText(doc: Document, text: string): Promise<boolean> {
  const view = doc.defaultView
  const clipboard = view?.navigator?.clipboard
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  try {
    const textarea = doc.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '-9999px'
    textarea.style.left = '-9999px'
    textarea.style.opacity = '0'
    doc.body?.append(textarea)
    textarea.select()
    const ok = typeof doc.execCommand === 'function' ? doc.execCommand('copy') : false
    textarea.remove()
    return ok
  } catch {
    return false
  }
}

async function copyRichTable(doc: Document, data: ExtractedMarkdownTable): Promise<boolean> {
  const tsv = serializeTableToTsv(data)
  const html = serializeTableToHtml(data)
  const view = doc.defaultView
  const clipboard = view?.navigator?.clipboard
  const ClipboardItemCtor = view?.ClipboardItem ?? globalThis.ClipboardItem
  if (
    clipboard
    && typeof clipboard.write === 'function'
    && typeof ClipboardItemCtor === 'function'
    && typeof Blob === 'function'
  ) {
    try {
      await clipboard.write([
        new ClipboardItemCtor({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([tsv], { type: 'text/plain' }),
        }),
      ])
      return true
    } catch {
      // Fall through to plain TSV copy.
    }
  }
  return copyPlainText(doc, tsv)
}

function downloadTableCsv(doc: Document, data: ExtractedMarkdownTable): void {
  const csv = serializeTableToCsv(data)
  if (!csv) return
  const view = doc.defaultView
  const urlApi = view?.URL ?? globalThis.URL
  if (typeof urlApi?.createObjectURL !== 'function' || typeof Blob !== 'function') return
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' })
  const objectUrl = urlApi.createObjectURL(blob)
  const anchor = doc.createElement('a')
  anchor.href = objectUrl
  anchor.download = 'table.csv'
  anchor.style.display = 'none'
  doc.body?.append(anchor)
  anchor.click()
  anchor.remove()
  const scheduleRevoke = view?.setTimeout ?? globalThis.setTimeout
  scheduleRevoke(() => urlApi.revokeObjectURL(objectUrl), 0)
}

function findClippingAncestor(shell: HTMLElement): HTMLElement | null {
  const doc = shell.ownerDocument
  const view = doc.defaultView
  if (!view) return null
  for (let current = shell.parentElement; current !== null && current !== doc.body; current = current.parentElement) {
    const overflowX = view.getComputedStyle(current).overflowX
    if (overflowX === 'hidden' || overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'clip') {
      return current
    }
  }
  return null
}

function measureActionsPlacement(shell: HTMLElement): 'outside' | 'inside' {
  const doc = shell.ownerDocument
  const view = doc.defaultView
  if (!view) return 'inside'
  const shellRect = shell.getBoundingClientRect()
  if (shellRect.width <= 0) return 'inside'
  let clipRight = view.innerWidth || doc.documentElement.clientWidth
  for (let current = shell.parentElement; current !== null && current !== doc.body; current = current.parentElement) {
    const overflowX = view.getComputedStyle(current).overflowX
    if (overflowX === 'hidden' || overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'clip') {
      clipRight = Math.min(clipRight, current.getBoundingClientRect().right)
    }
  }
  return clipRight - shellRect.right >= OUTSIDE_GUTTER_MIN_PX ? 'outside' : 'inside'
}

export type MarkdownTableBlockProps = ComponentPropsWithoutRef<'table'>

/** Host-owned Markdown table wrapper with right-gutter quick actions, More menu, and deep-linked fullscreen viewer. */
export function MarkdownTableBlock({ children, ...tableProps }: MarkdownTableBlockProps) {
  const shellRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const moreTriggerRef = useRef<HTMLButtonElement>(null)
  const menuPanelRef = useRef<HTMLDivElement>(null)
  const fullscreenTriggerRef = useRef<HTMLButtonElement>(null)
  const tableIdRef = useRef('')
  const dismissedHashRef = useRef<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [copiedKind, setCopiedKind] = useState<'markdown' | 'table' | 'image' | 'link' | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [placement, setPlacement] = useState<'outside' | 'inside'>('inside')
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const [isWideTable, setIsWideTable] = useState(false)
  const [dimensions, setDimensions] = useState<{ readonly rows: number; readonly cols: number } | null>(null)
  const titleId = `cxr-md-table-title-${useId().replace(/:/gu, '')}`

  const doc = tableRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const labels = useMemo(() => resolveLabels(doc), [doc])

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [])

  useEffect(() => clearCopyTimer, [clearCopyTimer])

  const markCopied = useCallback((kind: 'markdown' | 'table' | 'image' | 'link') => {
    clearCopyTimer()
    setCopiedKind(kind)
    copyTimerRef.current = setTimeout(() => {
      setCopiedKind(null)
      copyTimerRef.current = null
    }, COPIED_FEEDBACK_MS)
  }, [clearCopyTimer])

  const readCurrentTable = useCallback((): { doc: Document; data: ExtractedMarkdownTable } | null => {
    const table = tableRef.current
    if (!table) return null
    return {
      doc: table.ownerDocument,
      data: extractTableData(table),
    }
  }, [])

  const resolveCurrentTableId = useCallback(
    (): { doc: Document; data: ExtractedMarkdownTable; tableId: string } | null => {
      const shell = shellRef.current
      const current = readCurrentTable()
      if (!shell || !current) return null
      const baseId = computeTableDeepLinkId(current.data)
      if (!baseId) return null
      shell.dataset.tableBaseId = baseId
      const matches = [
        ...current.doc.querySelectorAll<HTMLElement>(`.cxr-markdown-table-shell[data-table-base-id="${baseId}"]`),
      ]
      const idx = matches.indexOf(shell)
      const occurrence = idx >= 0 ? idx + 1 : 1
      const tableId = computeTableDeepLinkId(current.data, occurrence)
      shell.dataset.tableId = tableId
      tableIdRef.current = tableId
      return { ...current, tableId }
    },
    [readCurrentTable],
  )

  useLayoutEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    return acquireMarkdownTableStyles(shell.ownerDocument)
  }, [])

  useLayoutEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    const ownerDoc = shell.ownerDocument
    const view = ownerDoc.defaultView
    const update = () => {
      const next = measureActionsPlacement(shell)
      setPlacement(current => current === next ? current : next)
    }
    update()
    const clipAncestor = findClippingAncestor(shell)
    const Observer = view?.ResizeObserver
    const observer = Observer ? new Observer(update) : null
    observer?.observe(shell)
    if (clipAncestor) observer?.observe(clipAncestor)
    view?.addEventListener('resize', update)
    return () => {
      observer?.disconnect()
      view?.removeEventListener('resize', update)
    }
  }, [children])

  useLayoutEffect(() => {
    const resolved = resolveCurrentTableId()
    if (!resolved) return
    const nextWide = resolved.data.columnCount >= 5
    setIsWideTable(current => current === nextWide ? current : nextWide)
    const view = resolved.doc.defaultView
    if (!view) return
    const syncHash = (resetDismissed: boolean) => {
      const currentHash = view.location.hash
      if (resetDismissed) dismissedHashRef.current = null
      const targetId = parseTableDeepLinkHash(currentHash)
      if (!targetId || targetId !== tableIdRef.current) return
      if (dismissedHashRef.current === currentHash) return
      const current = readCurrentTable()
      if (current && current.data.columnCount > 0) {
        setDimensions({ rows: current.data.rowCount, cols: current.data.columnCount })
      }
      setMenuOpen(false)
      setFullscreenOpen(true)
      shellRef.current?.scrollIntoView?.({ block: 'center', behavior: 'instant' as ScrollBehavior })
    }
    syncHash(false)
    const onHashChange = () => syncHash(true)
    view.addEventListener('hashchange', onHashChange)
    return () => {
      view.removeEventListener('hashchange', onHashChange)
    }
  }, [children, readCurrentTable, resolveCurrentTableId])

  const handleCopyMarkdown = useCallback(() => {
    const current = readCurrentTable()
    if (!current) return
    const markdown = serializeTableToMarkdown(current.data)
    if (!markdown) return
    void copyPlainText(current.doc, markdown).then(ok => {
      if (ok) markCopied('markdown')
    })
  }, [markCopied, readCurrentTable])

  const handleCopyTable = useCallback(() => {
    const current = readCurrentTable()
    if (!current || current.data.columnCount === 0) return
    void copyRichTable(current.doc, current.data).then(ok => {
      if (ok) markCopied('table')
    })
  }, [markCopied, readCurrentTable])

  const handleCopyImage = useCallback(() => {
    const current = readCurrentTable()
    if (!current || current.data.columnCount === 0) return
    void copyTableAsImage(current.doc, current.data, shellRef.current).then(ok => {
      if (ok) markCopied('image')
    })
  }, [markCopied, readCurrentTable])

  const handleDownloadCsv = useCallback(() => {
    const current = readCurrentTable()
    if (!current || current.data.columnCount === 0) return
    downloadTableCsv(current.doc, current.data)
  }, [readCurrentTable])

  const handleCopyLink = useCallback(() => {
    const resolved = resolveCurrentTableId()
    if (!resolved) return
    const link = buildTableDeepLinkUrl(resolved.doc, resolved.tableId)
    void copyPlainText(resolved.doc, link).then(ok => {
      if (ok) markCopied('link')
    })
  }, [markCopied, resolveCurrentTableId])

  const handleOpenFullscreen = useCallback(() => {
    const resolved = resolveCurrentTableId()
    if (resolved && resolved.data.columnCount > 0) {
      setDimensions({ rows: resolved.data.rowCount, cols: resolved.data.columnCount })
    } else {
      setDimensions(null)
    }
    setMenuOpen(false)
    setFullscreenOpen(true)
  }, [resolveCurrentTableId])

  const handleCloseFullscreen = useCallback(() => {
    setFullscreenOpen(false)
    const ownerDoc = tableRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    const view = ownerDoc?.defaultView
    if (!view) return
    const currentHash = view.location.hash
    if (parseTableDeepLinkHash(currentHash) === tableIdRef.current) {
      dismissedHashRef.current = currentHash
      view.history.replaceState(view.history.state, '', `${view.location.pathname}${view.location.search}`)
    }
  }, [])

  useLayoutEffect(() => {
    if (!menuOpen) return
    const trigger = moreTriggerRef.current
    const panel = menuPanelRef.current
    if (!trigger || !panel) return
    const ownerDoc = trigger.ownerDocument
    const view = ownerDoc.defaultView
    if (!view) return
    const theme = new HostThemeProjection(ownerDoc)
    const detachTheme = theme.attach(panel)
    const position = () => {
      const triggerRect = trigger.getBoundingClientRect()
      const panelRect = panel.getBoundingClientRect()
      const viewportWidth = view.innerWidth || ownerDoc.documentElement.clientWidth
      const viewportHeight = view.innerHeight || ownerDoc.documentElement.clientHeight
      const bottomFits = triggerRect.bottom + panelRect.height + MENU_GAP <= viewportHeight - MENU_VIEWPORT_EDGE
      const topFits = triggerRect.top - panelRect.height - MENU_GAP >= MENU_VIEWPORT_EDGE
      const desiredTop = bottomFits || !topFits
        ? triggerRect.bottom + MENU_GAP
        : triggerRect.top - panelRect.height - MENU_GAP
      const desiredLeft = triggerRect.right - panelRect.width
      const maxLeft = Math.max(MENU_VIEWPORT_EDGE, viewportWidth - panelRect.width - MENU_VIEWPORT_EDGE)
      const maxTop = Math.max(MENU_VIEWPORT_EDGE, viewportHeight - panelRect.height - MENU_VIEWPORT_EDGE)
      panel.style.left = `${Math.round(Math.min(Math.max(MENU_VIEWPORT_EDGE, desiredLeft), maxLeft) * 2) / 2}px`
      panel.style.top = `${Math.round(Math.min(Math.max(MENU_VIEWPORT_EDGE, desiredTop), maxTop) * 2) / 2}px`
      panel.style.visibility = 'visible'
    }
    position()
    view.addEventListener('resize', position)
    ownerDoc.addEventListener('scroll', position, true)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      queueMicrotask(() => trigger.focus({ preventScroll: true }))
    }
    const onPointerDown = (event: PointerEvent) => {
      const NodeCtor = view.Node
      const target = event.target
      if (NodeCtor && target instanceof NodeCtor && (trigger.contains(target) || panel.contains(target))) return
      setMenuOpen(false)
    }
    ownerDoc.addEventListener('keydown', onKeyDown, true)
    ownerDoc.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      view.removeEventListener('resize', position)
      ownerDoc.removeEventListener('scroll', position, true)
      ownerDoc.removeEventListener('keydown', onKeyDown, true)
      ownerDoc.removeEventListener('pointerdown', onPointerDown, true)
      detachTheme()
      theme.dispose()
    }
  }, [menuOpen])

  const menuPortalTarget = menuOpen && moreTriggerRef.current
    ? resolveOverlayPortalTarget(moreTriggerRef.current, { preferCxrRoot: true })
    : null

  return (
    <>
      <div
        ref={shellRef}
        className="cxr-markdown-table-shell"
        data-markdown-table-shell="true"
        data-wide-table={isWideTable ? 'true' : undefined}
        data-actions-placement={placement}
        data-actions-active={copiedKind !== null || menuOpen ? 'true' : undefined}
      >
        <div className="cxr-markdown-table-actions" role="toolbar" aria-label={labels.toolbar}>
          <button
            type="button"
            className="cxr-markdown-table-action"
            data-table-action="copy-markdown"
            data-copied={copiedKind === 'markdown' ? 'true' : undefined}
            aria-label={copiedKind === 'markdown' ? labels.copiedMarkdown : labels.copyMarkdown}
            title={copiedKind === 'markdown' ? labels.copiedMarkdown : labels.copyMarkdown}
            onClick={handleCopyMarkdown}
          >
            <HostIcon token={copiedKind === 'markdown' ? 'control.check' : 'action.copy'} size={14} />
          </button>
          <button
            ref={fullscreenTriggerRef}
            type="button"
            className="cxr-markdown-table-action"
            data-table-action="fullscreen"
            aria-label={labels.fullscreen}
            title={labels.fullscreen}
            onClick={handleOpenFullscreen}
          >
            <TableGlyph kind="fullscreen" size={14} />
          </button>
          <button
            ref={moreTriggerRef}
            type="button"
            className="cxr-markdown-table-action"
            data-table-action="more"
            aria-label={labels.moreActions}
            title={labels.moreActions}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(open => !open)}
          >
            <HostIcon token="action.more" size={14} />
          </button>
        </div>
        <div className="cxr-markdown-table-wrap">
          <table ref={tableRef} {...tableProps}>{children}</table>
        </div>
      </div>
      {menuOpen && menuPortalTarget
        ? createPortal(
          <div
            ref={menuPanelRef}
            className="cxr-markdown-table-menu"
            role="menu"
            aria-label={labels.moreActions}
          >
            <div className="cxr-markdown-table-menu__list">
              <button
                type="button"
                role="menuitem"
                className="cxr-markdown-table-menu__item"
                data-table-action="copy-table"
                data-copied={copiedKind === 'table' ? 'true' : undefined}
                onClick={() => {
                  handleCopyTable()
                  setMenuOpen(false)
                }}
              >
                {copiedKind === 'table'
                  ? <HostIcon token="control.check" size={14} />
                  : <TableGlyph kind="table" size={14} />}
                <span>{copiedKind === 'table' ? labels.copiedTable : labels.copyTable}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="cxr-markdown-table-menu__item"
                data-table-action="copy-markdown"
                data-copied={copiedKind === 'markdown' ? 'true' : undefined}
                onClick={() => {
                  handleCopyMarkdown()
                  setMenuOpen(false)
                }}
              >
                <HostIcon token={copiedKind === 'markdown' ? 'control.check' : 'action.copy'} size={14} />
                <span>{copiedKind === 'markdown' ? labels.copiedMarkdown : labels.copyMarkdown}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="cxr-markdown-table-menu__item"
                data-table-action="copy-image"
                data-copied={copiedKind === 'image' ? 'true' : undefined}
                onClick={() => {
                  handleCopyImage()
                  setMenuOpen(false)
                }}
              >
                {copiedKind === 'image'
                  ? <HostIcon token="control.check" size={14} />
                  : <TableGlyph kind="image" size={14} />}
                <span>{copiedKind === 'image' ? labels.copiedImage : labels.copyImage}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="cxr-markdown-table-menu__item"
                data-table-action="download-csv"
                onClick={() => {
                  handleDownloadCsv()
                  setMenuOpen(false)
                }}
              >
                <TableGlyph kind="download" size={14} />
                <span>{labels.downloadCsv}</span>
              </button>
              <span className="cxr-markdown-table-menu__divider" aria-hidden="true" />
              <button
                type="button"
                role="menuitem"
                className="cxr-markdown-table-menu__item"
                data-table-action="copy-link"
                data-copied={copiedKind === 'link' ? 'true' : undefined}
                onClick={() => {
                  handleCopyLink()
                  setMenuOpen(false)
                }}
              >
                <HostIcon
                  token={copiedKind === 'link' ? 'control.check' : 'link'}
                  {...(copiedKind === 'link' ? {} : { surfaceToken: 'host:link' })}
                  size={14}
                />
                <span>{copiedKind === 'link' ? labels.copiedLink : labels.copyLink}</span>
              </button>
            </div>
          </div>,
          menuPortalTarget,
        )
        : null}
      <MarkdownTableViewer
        open={fullscreenOpen}
        doc={doc}
        titleId={titleId}
        labels={labels}
        dimensions={dimensions}
        copiedKind={copiedKind}
        returnFocusRef={fullscreenTriggerRef}
        tableProps={tableProps}
        onCopyTable={handleCopyTable}
        onCopyMarkdown={handleCopyMarkdown}
        onCopyImage={handleCopyImage}
        onDownloadCsv={handleDownloadCsv}
        onCopyLink={handleCopyLink}
        onClose={handleCloseFullscreen}
      >
        {children}
      </MarkdownTableViewer>
    </>
  )
}
