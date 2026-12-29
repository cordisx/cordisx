import {
  isValidShortcutId,
  type LocalizedShortcutText,
  normalizeShortcutBinding,
  type PlatformShortcutDefault,
  SHORTCUT_PART_ID_PATTERN,
  type ShortcutDefinition,
} from './shortcuts.js'

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u

function sanitizeSafeText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length > maxLength || CONTROL_CHAR_PATTERN.test(value)) return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function sanitizeLocalizedShortcutText(
  value: unknown,
  maxLength = 160,
): LocalizedShortcutText | undefined {
  if (typeof value === 'string') return sanitizeSafeText(value, maxLength)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const zh = sanitizeSafeText(record['zh-CN'], maxLength)
  const en = sanitizeSafeText(record['en-US'], maxLength)
  const fallback = sanitizeSafeText(record.default, maxLength)
  if (!zh && !en && !fallback) return undefined
  return Object.freeze({
    ...(zh !== undefined ? { 'zh-CN': zh } : {}),
    ...(en !== undefined ? { 'en-US': en } : {}),
    ...(fallback !== undefined ? { default: fallback } : {}),
  })
}

export function sanitizePlatformShortcutDefault(value: unknown): PlatformShortcutDefault | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return ''
    const normalized = normalizeShortcutBinding(trimmed, '__invalid__')
    return normalized === '__invalid__' ? undefined : normalized
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.default !== 'string') return undefined
  const defTrimmed = record.default.trim()
  const defNormalized = defTrimmed === '' ? '' : normalizeShortcutBinding(defTrimmed, '__invalid__')
  if (defNormalized === '__invalid__') return undefined
  let macNormalized: string | undefined
  if (record.mac !== undefined) {
    if (typeof record.mac !== 'string') return undefined
    const macTrimmed = record.mac.trim()
    macNormalized = macTrimmed === '' ? '' : normalizeShortcutBinding(macTrimmed, '__invalid__')
    if (macNormalized === '__invalid__') return undefined
  }
  return Object.freeze({
    ...(macNormalized !== undefined ? { mac: macNormalized } : {}),
    default: defNormalized,
  })
}

export function sanitizeShortcutDefinition(raw: unknown): ShortcutDefinition | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (!isValidShortcutId(record.id)) return undefined
  if (typeof record.pluginId !== 'string' || !SHORTCUT_PART_ID_PATTERN.test(record.pluginId)) return undefined
  const pluginLabel = sanitizeLocalizedShortcutText(record.pluginLabel, 96)
  if (!pluginLabel) return undefined
  const rawScene = record.scene
  if (rawScene === null || typeof rawScene !== 'object' || Array.isArray(rawScene)) return undefined
  const sceneRecord = rawScene as Record<string, unknown>
  if (typeof sceneRecord.id !== 'string' || !SHORTCUT_PART_ID_PATTERN.test(sceneRecord.id)) return undefined
  const sceneLabel = sanitizeLocalizedShortcutText(sceneRecord.label, 128)
  if (!sceneLabel) return undefined
  const sceneDescription = sceneRecord.description !== undefined
    ? sanitizeLocalizedShortcutText(sceneRecord.description, 256)
    : undefined
  const sceneOrder = typeof sceneRecord.order === 'number' && Number.isFinite(sceneRecord.order)
    ? Math.trunc(sceneRecord.order)
    : undefined
  const label = sanitizeLocalizedShortcutText(record.label, 128)
  if (!label) return undefined
  const description = record.description !== undefined
    ? sanitizeLocalizedShortcutText(record.description, 320)
    : undefined
  const defaultBinding = sanitizePlatformShortcutDefault(record.defaultBinding)
  if (defaultBinding === undefined) return undefined

  let allowedPresets: readonly string[] | undefined
  if (Array.isArray(record.allowedPresets)) {
    const seen = new Set<string>()
    const list: string[] = []
    for (const candidate of record.allowedPresets) {
      if (typeof candidate !== 'string') continue
      const normalized = normalizeShortcutBinding(candidate, '')
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      list.push(normalized)
      if (list.length >= 12) break
    }
    if (list.length > 0) allowedPresets = Object.freeze(list)
  }

  const order = typeof record.order === 'number' && Number.isFinite(record.order)
    ? Math.trunc(record.order)
    : undefined

  return Object.freeze({
    id: record.id,
    pluginId: record.pluginId,
    pluginLabel,
    scene: Object.freeze({
      id: sceneRecord.id,
      label: sceneLabel,
      ...(sceneDescription !== undefined ? { description: sceneDescription } : {}),
      ...(sceneOrder !== undefined ? { order: sceneOrder } : {}),
    }),
    label,
    ...(description !== undefined ? { description } : {}),
    defaultBinding,
    ...(allowedPresets !== undefined ? { allowedPresets } : {}),
    ...(record.restrictToPresets === true ? { restrictToPresets: true } : {}),
    ...(typeof record.allowEmpty === 'boolean' ? { allowEmpty: record.allowEmpty } : {}),
    ...(order !== undefined ? { order } : {}),
  })
}
