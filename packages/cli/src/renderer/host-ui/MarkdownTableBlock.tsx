/** @jsxImportSource react */
import { type ComponentPropsWithoutRef, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { HostThemeProjection } from '../host-theme.js'
import { HostIcon } from './HostIcon.js'
import { resolveFullscreenElement } from './portal-target.js'

const COPIED_FEEDBACK_MS = 1600

export type TableAlignment = 'left' | 'center' | 'right'

export interface ExtractedMarkdownTable {
  readonly headers: readonly string[]
  readonly rows: readonly (readonly string[])[]
  readonly alignments: readonly TableAlignment[]
  readonly columnCount: number
  readonly rowCount: number
}

interface TableActionLabels {
  readonly toolbar: string
  readonly copyMarkdown: string
  readonly copiedMarkdown: string
  readonly copyTable: string
  readonly copiedTable: string
  readonly downloadCsv: string
  readonly fullscreen: string
  readonly modalTitle: string
  readonly close: string
  readonly shortMarkdown: string
  readonly shortTable: string
  readonly shortCsv: string
  readonly copiedShort: string
  readonly dimensions: (rows: number, cols: number) => string
}

const ZH_LABELS: TableActionLabels = {
  toolbar: '表格操作',
  copyMarkdown: '复制 Markdown',
  copiedMarkdown: '已复制 Markdown',
  copyTable: '复制表格（可粘贴到飞书 / Excel）',
  copiedTable: '已复制表格',
  downloadCsv: '导出 CSV',
  fullscreen: '全屏查看',
  modalTitle: '表格视图',
  close: '关闭',
  shortMarkdown: 'Markdown',
  shortTable: '表格',
  shortCsv: 'CSV',
  copiedShort: '已复制',
  dimensions: (rows, cols) => `${rows} 行 × ${cols} 列`,
}

const EN_LABELS: TableActionLabels = {
  toolbar: 'Table actions',
  copyMarkdown: 'Copy Markdown',
  copiedMarkdown: 'Copied Markdown',
  copyTable: 'Copy table (Feishu / Excel)',
  copiedTable: 'Copied table',
  downloadCsv: 'Export CSV',
  fullscreen: 'View fullscreen',
  modalTitle: 'Table view',
  close: 'Close',
  shortMarkdown: 'Markdown',
  shortTable: 'Table',
  shortCsv: 'CSV',
  copiedShort: 'Copied',
  dimensions: (rows, cols) => `${rows} rows × ${cols} cols`,
}

function resolveLabels(doc: Document | null): TableActionLabels {
  const lang = doc?.documentElement.lang || (typeof navigator !== 'undefined' ? navigator.language : '')
  return /^zh/iu.test(lang) ? ZH_LABELS : EN_LABELS
}

const bodyLockCounts = new WeakMap<Document, { count: number; previousOverflow: string }>()

function lockBodyScroll(doc: Document): () => void {
  const body = doc.body
  if (!body) return () => {}
  const existing = bodyLockCounts.get(doc)
  if (existing) {
    existing.count += 1
  } else {
    bodyLockCounts.set(doc, { count: 1, previousOverflow: body.style.overflow })
    body.style.overflow = 'hidden'
  }
  return () => {
    const state = bodyLockCounts.get(doc)
    if (!state) return
    state.count -= 1
    if (state.count <= 0) {
      body.style.overflow = state.previousOverflow
      bodyLockCounts.delete(doc)
    }
  }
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

export type MarkdownTableBlockProps = ComponentPropsWithoutRef<'table'>

/** Host-owned Markdown table wrapper with hover quick actions and a fullscreen viewer modal. */
export function MarkdownTableBlock({ children, ...tableProps }: MarkdownTableBlockProps) {
  const tableRef = useRef<HTMLTableElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const fullscreenTriggerRef = useRef<HTMLButtonElement>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [copiedKind, setCopiedKind] = useState<'markdown' | 'table' | null>(null)
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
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

  const markCopied = useCallback((kind: 'markdown' | 'table') => {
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

  const handleDownloadCsv = useCallback(() => {
    const current = readCurrentTable()
    if (!current || current.data.columnCount === 0) return
    downloadTableCsv(current.doc, current.data)
  }, [readCurrentTable])

  const handleOpenFullscreen = useCallback(() => {
    const current = readCurrentTable()
    if (current && current.data.columnCount > 0) {
      setDimensions({ rows: current.data.rowCount, cols: current.data.columnCount })
    } else {
      setDimensions(null)
    }
    setFullscreenOpen(true)
  }, [readCurrentTable])

  const handleCloseFullscreen = useCallback(() => {
    setFullscreenOpen(false)
  }, [])

  useEffect(() => {
    if (!fullscreenOpen) return
    const ownerDoc = tableRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    if (!ownerDoc) return
    const unlockScroll = lockBodyScroll(ownerDoc)
    const theme = new HostThemeProjection(ownerDoc)
    const detachTheme = overlayRef.current ? theme.attach(overlayRef.current) : () => {}
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setFullscreenOpen(false)
    }
    ownerDoc.addEventListener('keydown', onKeyDown, true)
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      ;(closeButtonRef.current ?? panelRef.current)?.focus({ preventScroll: true })
    })
    return () => {
      cancelled = true
      ownerDoc.removeEventListener('keydown', onKeyDown, true)
      detachTheme()
      theme.dispose()
      unlockScroll()
      const trigger = fullscreenTriggerRef.current
      if (trigger?.isConnected) {
        queueMicrotask(() => trigger.focus({ preventScroll: true }))
      }
    }
  }, [fullscreenOpen])

  const portalTarget = fullscreenOpen && doc ? (resolveFullscreenElement(doc) ?? doc.body) : null

  return (
    <>
      <div
        className="cxr-markdown-table-shell"
        data-markdown-table-shell="true"
        data-actions-active={copiedKind !== null ? 'true' : undefined}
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
            type="button"
            className="cxr-markdown-table-action"
            data-table-action="copy-table"
            data-copied={copiedKind === 'table' ? 'true' : undefined}
            aria-label={copiedKind === 'table' ? labels.copiedTable : labels.copyTable}
            title={copiedKind === 'table' ? labels.copiedTable : labels.copyTable}
            onClick={handleCopyTable}
          >
            <HostIcon
              token={copiedKind === 'table' ? 'control.check' : 'table'}
              {...(copiedKind === 'table' ? {} : { surfaceToken: 'host:layout' })}
              size={14}
            />
          </button>
          <button
            type="button"
            className="cxr-markdown-table-action"
            data-table-action="download-csv"
            aria-label={labels.downloadCsv}
            title={labels.downloadCsv}
            onClick={handleDownloadCsv}
          >
            <HostIcon token="action.export" size={14} />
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
            <HostIcon token="fullscreen" surfaceToken="host:fit" size={14} />
          </button>
        </div>
        <div className="cxr-markdown-table-wrap">
          <table ref={tableRef} {...tableProps}>{children}</table>
        </div>
      </div>
      {fullscreenOpen && portalTarget
        ? createPortal(
          <div
            ref={overlayRef}
            className="cxr-markdown-table-modal__backdrop"
            onClick={event => {
              if (event.target === event.currentTarget) handleCloseFullscreen()
            }}
          >
            <div
              ref={panelRef}
              className="cxr-markdown-table-modal__panel"
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              tabIndex={-1}
            >
              <div className="cxr-markdown-table-modal__header">
                <div className="cxr-markdown-table-modal__meta">
                  <span id={titleId} className="cxr-markdown-table-modal__title">{labels.modalTitle}</span>
                  {dimensions && dimensions.cols > 0
                    ? (
                      <span className="cxr-markdown-table-modal__dims">
                        {labels.dimensions(dimensions.rows, dimensions.cols)}
                      </span>
                    )
                    : null}
                </div>
                <div className="cxr-markdown-table-modal__toolbar" role="toolbar" aria-label={labels.toolbar}>
                  <button
                    type="button"
                    className="cxr-markdown-table-modal__btn"
                    data-table-action="copy-markdown"
                    data-copied={copiedKind === 'markdown' ? 'true' : undefined}
                    aria-label={copiedKind === 'markdown' ? labels.copiedMarkdown : labels.copyMarkdown}
                    title={copiedKind === 'markdown' ? labels.copiedMarkdown : labels.copyMarkdown}
                    onClick={handleCopyMarkdown}
                  >
                    <HostIcon token={copiedKind === 'markdown' ? 'control.check' : 'action.copy'} size={14} />
                    <span className="cxr-markdown-table-modal__btn-label">
                      {copiedKind === 'markdown' ? labels.copiedShort : labels.shortMarkdown}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="cxr-markdown-table-modal__btn"
                    data-table-action="copy-table"
                    data-copied={copiedKind === 'table' ? 'true' : undefined}
                    aria-label={copiedKind === 'table' ? labels.copiedTable : labels.copyTable}
                    title={copiedKind === 'table' ? labels.copiedTable : labels.copyTable}
                    onClick={handleCopyTable}
                  >
                    <HostIcon
                      token={copiedKind === 'table' ? 'control.check' : 'table'}
                      {...(copiedKind === 'table' ? {} : { surfaceToken: 'host:layout' })}
                      size={14}
                    />
                    <span className="cxr-markdown-table-modal__btn-label">
                      {copiedKind === 'table' ? labels.copiedShort : labels.shortTable}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="cxr-markdown-table-modal__btn"
                    data-table-action="download-csv"
                    aria-label={labels.downloadCsv}
                    title={labels.downloadCsv}
                    onClick={handleDownloadCsv}
                  >
                    <HostIcon token="action.export" size={14} />
                    <span className="cxr-markdown-table-modal__btn-label">{labels.shortCsv}</span>
                  </button>
                  <span className="cxr-markdown-table-modal__divider" aria-hidden="true" />
                  <button
                    ref={closeButtonRef}
                    type="button"
                    className="cxr-markdown-table-modal__btn cxr-markdown-table-modal__btn--icon"
                    data-table-action="close"
                    aria-label={labels.close}
                    title={labels.close}
                    onClick={handleCloseFullscreen}
                  >
                    <HostIcon token="action.close" size={15} />
                  </button>
                </div>
              </div>
              <div className="cxr-markdown-table-modal__body">
                <div className="cxr-ui-markdown cxr-markdown cxr-markdown-table-modal__content">
                  <div className="cxr-markdown-table-wrap">
                    <table {...tableProps}>{children}</table>
                  </div>
                </div>
              </div>
            </div>
          </div>,
          portalTarget,
        )
        : null}
    </>
  )
}
