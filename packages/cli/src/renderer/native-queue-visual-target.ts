export type VisualKind = 'element' | 'region' | 'text' | 'virtual'
type Row = Record<string, unknown>
export const object = (value: unknown): value is Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
export const fields = (value: Row, allowed: readonly string[]) =>
  Object.keys(value).every(key => value[key] === undefined || allowed.includes(key))
export const str = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max
const optional = (value: unknown, max: number) => value == null || str(value, max)
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
export const point = (value: unknown): value is { x: number; y: number } =>
  object(value) && fields(value, ['x', 'y']) && finite(value.x) && finite(value.y)
export const size = (value: unknown): value is { width: number; height: number } =>
  object(value) && fields(value, ['width', 'height']) && finite(value.width) && value.width > 0
  && finite(value.height) && value.height > 0
export const rect = (value: unknown): value is { x: number; y: number; width: number; height: number } =>
  object(value) && fields(value, ['x', 'y', 'width', 'height']) && finite(value.x) && finite(value.y)
  && finite(value.width) && value.width >= 0 && finite(value.height) && value.height >= 0

const pageKeys = ['pageUrl', 'frameUrl', 'framePath', 'documentContext']
const targetKeys = [
  'targetDescription',
  'targetName',
  'targetImmediateText',
  'targetRole',
  'targetSelector',
  'targetPath',
  'nearbyText',
]
const metadataKeys = ['elementName', 'elementMetadata']
const clean = (value: unknown, max: number): value is string =>
  str(value, max) && value.trim() !== '' && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value)
const line = (key: string, value: unknown, quote = false) =>
  value == null ? '' : `${key}: ${quote ? JSON.stringify(value) : value}\n`

function pageHeader(row: Row) {
  if (
    !str(row.pageUrl, 4096) || !Array.isArray(row.framePath) || row.framePath.length > 16
    || !row.framePath.every(entry => str(entry, 4096)) || !optional(row.frameUrl, 4096)
  ) return null
  return line('Page URL', row.pageUrl)
    + line('Frame', row.framePath.length ? row.framePath.join(' > ') : 'top document')
    + line('Frame URL', row.frameUrl)
}

function documentHeader(value: unknown, selection?: string) {
  if (value == null) return ''
  if (
    !object(value)
    || !fields(value, ['kind', 'provider', 'documentId', 'tabId', 'documentTitle', 'selectedText', 'visibleText'])
    || value.kind !== 'google-docs' || value.provider !== 'google-docs' || !clean(value.documentId, 512)
    || !optional(value.tabId, 512) || !optional(value.documentTitle, 4096)
    || !optional(value.selectedText, 20_000) || !optional(value.visibleText, 20_000)
    || selection !== undefined && value.selectedText != null && value.selectedText !== selection
  ) return null
  return 'Google Docs context:\n' + line('Provider', value.provider) + line('Kind', value.kind)
    + line('Document ID', value.documentId) + line('Tab ID', value.tabId)
    + line('Document title', value.documentTitle, true)
    + (selection === undefined ? line('Selected text', value.selectedText, true) : '')
    + line('Visible text', value.visibleText, true)
}

function elementMetadata(row: Row, kind: VisualKind) {
  const { elementName: name, elementMetadata: metadata, virtualTarget } = row
  if (
    kind === 'virtual' && (!object(virtualTarget) || !fields(virtualTarget, ['surfaceId', 'targetId'])
      || !clean(virtualTarget.surfaceId, 128) || !clean(virtualTarget.targetId, 128))
  ) return null
  if (name == null && metadata == null && virtualTarget == null) return ''
  if (
    !Array.isArray(row.framePath) || row.framePath.length !== 0 || row.frameUrl != null
    || (name != null && !clean(name, 128))
  ) return null
  if (metadata != null) {
    if (!object(metadata) || Object.keys(metadata).length > 6) return null
    for (const [key, value] of Object.entries(metadata)) {
      if (
        !/^[A-Za-z][A-Za-z0-9_-]*(?: [A-Za-z0-9_-]+)*$/u.test(key) || key.length > 64
        || ['constructor', 'prototype'].includes(key)
        || !(value === null || typeof value === 'boolean' || finite(value)
          || str(value, 256) && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value))
      ) return null
    }
    if (new TextEncoder().encode(JSON.stringify(metadata)).length > 2048) return null
  }
  const json = JSON.stringify({
    name: name ?? undefined,
    metadata: metadata ?? undefined,
    virtualTarget: object(virtualTarget)
      ? { surfaceId: virtualTarget.surfaceId, targetId: virtualTarget.targetId }
      : undefined,
  })
    .replaceAll('#', '\\u0023').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
  return line(kind === 'virtual' ? 'Graphics snapshot metadata' : 'Element metadata', json)
}

function rectangleLine(value: unknown) {
  return rect(value)
    ? `Area rectangle: x=${value.x}, y=${value.y}, width=${value.width}, height=${value.height}\n`
    : null
}

function targetLines(row: Row, target?: string) {
  return (target ? line('Target', target, true) : '') + line('Target role', row.targetRole, true)
    + line('Target selector', row.targetSelector) + line('Target path', row.targetPath)
}

function extraSelection(row: unknown, index: number, area: number) {
  if (!object(row) || (row.kind !== 'region' && row.kind !== 'element')) return null
  const region = row.kind === 'region'
  if (
    !fields(row, [
      ...pageKeys,
      'kind',
      ...(region ? ['rect', 'targetPath', 'targetDescription'] : [...targetKeys, ...metadataKeys]),
    ])
    || !targetKeys.every(key => optional(row[key], 4096))
  ) return null
  const page = pageHeader(row), doc = documentHeader(row.documentContext)
  if (page === null || doc === null) return null
  if (region) {
    const bounds = rectangleLine(row.rect)
    return bounds === null
      ? null
      : `Selected area ${area}:\n` + page + doc + bounds + line('Target path', row.targetPath)
  }
  const metadata = elementMetadata(row, 'element')
  if (metadata === null) return null
  const target = (row.targetDescription as string | undefined)?.trim() || (row.targetName as string | undefined)?.trim()
  return `Selected element ${index}:\n` + page + doc + metadata + targetLines(row, target)
    + line('Target text', row.targetImmediateText, true) + line('Nearby text', row.nearbyText, true)
}

export function visualTarget(row: unknown, kind: VisualKind, path: string) {
  if (!object(row)) return null
  const kindFields = kind === 'text'
    ? ['selectedText']
    : [
      ...targetKeys,
      ...(kind === 'region' ? ['targetRect'] : metadataKeys),
      ...(kind === 'virtual' ? ['targetRect', 'virtualTarget'] : []),
      ...(kind === 'element' || kind === 'region' ? ['additionalSelections'] : []),
    ]
  if (!fields(row, [...pageKeys, ...kindFields]) || !targetKeys.every(key => optional(row[key], 4096))) return null
  const selection = row.selectedText
  if (kind === 'text' && (!str(selection, 20_000) || !selection.trim())) return null
  const page = pageHeader(row),
    doc = documentHeader(row.documentContext, typeof selection === 'string' ? selection : undefined)
  const metadata = elementMetadata(row, kind)
  if (page === null || doc === null || metadata === null) return null
  const target = (row.targetDescription as string | undefined)?.trim() || (row.targetName as string | undefined)?.trim()
    || path.slice(8)
  let evidence = page + metadata
  if (typeof row.frameUrl === 'string') {
    try {
      const url = new URL(row.frameUrl)
      if (url.pathname.endsWith('/iframe.html')) evidence += line('Storybook story', url.searchParams.get('id'))
    } catch { /* Desktop has no Storybook hint for this frame. */ }
  }
  evidence += doc
  if (kind === 'text') evidence += line('Selected text', selection, true)
  else {
    evidence += targetLines(row, target)
    if (kind === 'region' || kind === 'virtual') {
      const bounds = rectangleLine(row.targetRect)
      if (bounds === null) return null
      evidence += bounds
    }
    const nearby = (row.nearbyText as string | undefined)?.trim()
    if (nearby && nearby !== target) evidence += line('Nearby text', nearby, true)
  }
  const extra = row.additionalSelections ?? []
  if (!Array.isArray(extra) || extra.length > 15) return null
  let area = Number(kind === 'region')
  let hasFeatures = kind === 'virtual' || object(row.elementMetadata) && Object.keys(row.elementMetadata).length > 0
  for (const [index, item] of extra.entries()) {
    if (item?.kind === 'region') area++
    const part = extraSelection(item, index + 2, area)
    if (part === null) return null
    hasFeatures ||= object(item.elementMetadata) && Object.keys(item.elementMetadata).length > 0
    evidence += part
  }
  return { evidence, target, count: extra.length + 1, hasFeatures }
}
