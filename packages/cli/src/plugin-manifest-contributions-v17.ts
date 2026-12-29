import type { PluginRuntimeManifestV16 } from '@cordisx/protocol/plugin-manifest/v16'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V16,
  type CordisXPluginManifestV16,
  normalizeChannelExactManifestV16,
  partitionChannelExactManifest,
} from './channel-exact-request-permissions.js'
import { normalizeShortcutBinding, type PlatformShortcutDefault } from './shortcuts.js'

export const CORDISX_PLUGIN_MANIFEST_SCHEMA_V17 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-manifest.v17.schema.json' as const

export const PLUGIN_PACKAGE_SCHEMA_V17 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/plugin-package.v17.schema.json' as const

export type PluginManifestActivationV17 = 'on-route' | 'on-startup' | 'on-idle'
export type PluginManifestLocalizedStringV17 = string | Readonly<Record<string, string>>
export type PluginManifestRouteOutletV17 =
  | 'manager.content'
  | 'manager.settings.content'
  | 'main'
  | 'session.content'
  | 'app'
export type PluginManifestContentInsetV17 = 'standard' | 'none'
export type PluginManifestRouteParamScalarV17 = string | number | boolean | null
export type PluginManifestManagerNavigationGroupV17 = 'before-settings' | 'after-settings'
export type PluginManifestManagerNavigationPlacementV17 = 'app-rail' | 'settings'
export type PluginManifestManagerNavigationVisualGroupV17 =
  | 'resources'
  | 'development'
  | 'collaboration'
  | 'external-accounts'
  | 'other'

export interface PluginManifestRouteReferenceV17 {
  readonly id: string
  readonly params?: Readonly<Record<string, PluginManifestRouteParamScalarV17>>
}

export interface PluginManifestManagerNavigationContributionV17 {
  readonly id: string
  readonly group?: PluginManifestManagerNavigationGroupV17
  readonly navigationGroup?: PluginManifestManagerNavigationVisualGroupV17
  readonly order?: number
  readonly route: PluginManifestRouteReferenceV17
  readonly title: PluginManifestLocalizedStringV17
  readonly pageTitle?: PluginManifestLocalizedStringV17
  readonly icon?: `host:${string}`
  readonly contentInset?: PluginManifestContentInsetV17
  readonly placement?: PluginManifestManagerNavigationPlacementV17
  readonly settingsGroup?: PluginManifestLocalizedStringV17
}

export interface PluginManifestRouteContributionV17 {
  readonly id: string
  readonly path: string
  readonly page?: string
  readonly outlet?: PluginManifestRouteOutletV17
  readonly title?: PluginManifestLocalizedStringV17
}

export interface PluginManifestShortcutSceneV17 {
  readonly id: string
  readonly label: PluginManifestLocalizedStringV17
  readonly description?: PluginManifestLocalizedStringV17
  readonly order?: number
}

export interface PluginManifestShortcutContributionV17 {
  readonly id: string
  readonly scene: PluginManifestShortcutSceneV17
  readonly label: PluginManifestLocalizedStringV17
  readonly description?: PluginManifestLocalizedStringV17
  readonly defaultBinding: PlatformShortcutDefault
  readonly allowedPresets?: readonly string[]
  readonly restrictToPresets?: boolean
  readonly allowEmpty?: boolean
  readonly order?: number
}

export interface PluginManifestContributionsV17 {
  readonly activation?: PluginManifestActivationV17
  readonly managerNavigation?: readonly PluginManifestManagerNavigationContributionV17[]
  readonly routes?: readonly PluginManifestRouteContributionV17[]
  readonly shortcuts?: readonly PluginManifestShortcutContributionV17[]
}

export type CordisXPluginManifestV17 = Omit<CordisXPluginManifestV16, '$schema' | 'schemaVersion'> & {
  readonly $schema: typeof CORDISX_PLUGIN_MANIFEST_SCHEMA_V17
  readonly schemaVersion: 17
  readonly contributions?: PluginManifestContributionsV17
}

export type PluginRuntimeManifestV17 = Omit<PluginRuntimeManifestV16, '$schema' | 'schemaVersion'> & {
  readonly $schema: typeof CORDISX_PLUGIN_MANIFEST_SCHEMA_V17
  readonly schemaVersion: 17
  readonly contributions?: PluginManifestContributionsV17
}

const LOCAL_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/u
const REFERENCE_ID = /^[a-z0-9][a-z0-9._-]{0,95}(?::[a-z0-9][a-z0-9._-]{0,95})?$/u
const LOCALE_KEY = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u
const HOST_ICON_TOKEN = /^host:[a-z0-9][a-z0-9._-]{0,95}$/u
const ROUTE_PARAM_KEY = /^[a-z][a-zA-Z0-9_-]{0,63}$/u
const ROUTE_PATH = /^\/(?:[A-Za-z0-9._~:@!$&'()*+,;=%-]+(?:\/[A-Za-z0-9._~:@!$&'()*+,;=%-]+)*)?$/u

const ACTIVATION_MODES = new Set<PluginManifestActivationV17>(['on-route', 'on-startup', 'on-idle'])
const NAV_GROUPS = new Set<PluginManifestManagerNavigationGroupV17>(['before-settings', 'after-settings'])
const NAV_PLACEMENTS = new Set<PluginManifestManagerNavigationPlacementV17>(['app-rail', 'settings'])
const VISUAL_GROUPS = new Set<PluginManifestManagerNavigationVisualGroupV17>([
  'resources',
  'development',
  'collaboration',
  'external-accounts',
  'other',
])
const ROUTE_OUTLETS = new Set<PluginManifestRouteOutletV17>([
  'manager.content',
  'manager.settings.content',
  'main',
  'session.content',
  'app',
])
const CONTENT_INSETS = new Set<PluginManifestContentInsetV17>(['standard', 'none'])

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(record).find(key => !allowed.includes(key))
  if (unknown !== undefined) throw new Error(`${label}.${unknown} is unsupported`)
}

function validateLocalizedString(value: unknown, label: string): PluginManifestLocalizedStringV17 {
  if (typeof value === 'string') {
    if (value.trim() === '' || value.length > 512) throw new Error(`${label} is invalid`)
    return value
  }
  const map = assertObject(value, label)
  const entries = Object.entries(map)
  if (entries.length === 0 || entries.length > 64) throw new Error(`${label} must contain 1..64 locale entries`)
  const normalized: Record<string, string> = {}
  for (const [locale, text] of entries) {
    if (!LOCALE_KEY.test(locale) || typeof text !== 'string' || text.trim() === '' || text.length > 512) {
      throw new Error(`${label}.${locale} is invalid`)
    }
    normalized[locale] = text
  }
  return Object.freeze(normalized)
}

function validateRouteReference(value: unknown, label: string): PluginManifestRouteReferenceV17 {
  const record = assertObject(value, label)
  assertAllowedKeys(record, ['id', 'params'], label)
  if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
    throw new Error(`${label}.id is invalid`)
  }
  if (record.params === undefined) {
    return Object.freeze({ id: record.id })
  }
  const params = assertObject(record.params, `${label}.params`)
  const entries = Object.entries(params)
  if (entries.length > 32) throw new Error(`${label}.params has too many entries`)
  const normalized: Record<string, PluginManifestRouteParamScalarV17> = {}
  for (const [key, item] of entries) {
    if (
      !ROUTE_PARAM_KEY.test(key)
      || !(item === null || typeof item === 'string' || typeof item === 'boolean'
        || (typeof item === 'number' && Number.isFinite(item)))
    ) {
      throw new Error(`${label}.params.${key} is invalid`)
    }
    normalized[key] = item
  }
  return Object.freeze({ id: record.id, params: Object.freeze(normalized) })
}

function validateManagerNavigationItem(
  value: unknown,
  label: string,
): PluginManifestManagerNavigationContributionV17 {
  const record = assertObject(value, label)
  assertAllowedKeys(
    record,
    [
      'id',
      'group',
      'navigationGroup',
      'order',
      'route',
      'title',
      'pageTitle',
      'icon',
      'contentInset',
      'placement',
      'settingsGroup',
    ],
    label,
  )
  if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
    throw new Error(`${label}.id is invalid`)
  }
  if (record.group !== undefined && !NAV_GROUPS.has(record.group as PluginManifestManagerNavigationGroupV17)) {
    throw new Error(`${label}.group is invalid`)
  }
  if (
    record.navigationGroup !== undefined
    && !VISUAL_GROUPS.has(record.navigationGroup as PluginManifestManagerNavigationVisualGroupV17)
  ) {
    throw new Error(`${label}.navigationGroup is invalid`)
  }
  if (
    record.order !== undefined
    && (typeof record.order !== 'number' || !Number.isInteger(record.order)
      || record.order < -100_000 || record.order > 100_000)
  ) {
    throw new Error(`${label}.order is invalid`)
  }
  const route = validateRouteReference(record.route, `${label}.route`)
  const title = validateLocalizedString(record.title, `${label}.title`)
  const pageTitle = record.pageTitle === undefined
    ? undefined
    : validateLocalizedString(record.pageTitle, `${label}.pageTitle`)
  if (record.icon !== undefined && (typeof record.icon !== 'string' || !HOST_ICON_TOKEN.test(record.icon))) {
    throw new Error(`${label}.icon is invalid`)
  }
  if (
    record.contentInset !== undefined
    && !CONTENT_INSETS.has(record.contentInset as PluginManifestContentInsetV17)
  ) {
    throw new Error(`${label}.contentInset is invalid`)
  }
  if (
    record.placement !== undefined
    && !NAV_PLACEMENTS.has(record.placement as PluginManifestManagerNavigationPlacementV17)
  ) {
    throw new Error(`${label}.placement is invalid`)
  }
  const settingsGroup = record.settingsGroup === undefined
    ? undefined
    : validateLocalizedString(record.settingsGroup, `${label}.settingsGroup`)
  return Object.freeze({
    id: record.id,
    ...(record.group === undefined ? {} : { group: record.group as PluginManifestManagerNavigationGroupV17 }),
    ...(record.navigationGroup === undefined
      ? {}
      : { navigationGroup: record.navigationGroup as PluginManifestManagerNavigationVisualGroupV17 }),
    ...(record.order === undefined ? {} : { order: record.order }),
    route,
    title,
    ...(pageTitle === undefined ? {} : { pageTitle }),
    ...(record.icon === undefined ? {} : { icon: record.icon as `host:${string}` }),
    ...(record.contentInset === undefined
      ? {}
      : { contentInset: record.contentInset as PluginManifestContentInsetV17 }),
    ...(record.placement === undefined
      ? {}
      : { placement: record.placement as PluginManifestManagerNavigationPlacementV17 }),
    ...(settingsGroup === undefined ? {} : { settingsGroup }),
  })
}

function validateRouteItem(value: unknown, label: string): PluginManifestRouteContributionV17 {
  const record = assertObject(value, label)
  assertAllowedKeys(record, ['id', 'path', 'page', 'outlet', 'title'], label)
  if (typeof record.id !== 'string' || !LOCAL_ID.test(record.id)) {
    throw new Error(`${label}.id is invalid`)
  }
  if (
    typeof record.path !== 'string' || record.path.length > 512 || !ROUTE_PATH.test(record.path)
    || record.path.includes('//')
  ) {
    throw new Error(`${label}.path is invalid`)
  }
  if (record.page !== undefined && (typeof record.page !== 'string' || !REFERENCE_ID.test(record.page))) {
    throw new Error(`${label}.page is invalid`)
  }
  if (record.outlet !== undefined && !ROUTE_OUTLETS.has(record.outlet as PluginManifestRouteOutletV17)) {
    throw new Error(`${label}.outlet is invalid`)
  }
  const title = record.title === undefined ? undefined : validateLocalizedString(record.title, `${label}.title`)
  return Object.freeze({
    id: record.id,
    path: record.path,
    ...(record.page === undefined ? {} : { page: record.page }),
    ...(record.outlet === undefined ? {} : { outlet: record.outlet as PluginManifestRouteOutletV17 }),
    ...(title === undefined ? {} : { title }),
  })
}

function validateShortcutDefaultBinding(value: unknown, label: string): PlatformShortcutDefault {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return ''
    const norm = normalizeShortcutBinding(trimmed, '__invalid__')
    if (norm === '__invalid__') throw new Error(`${label} is invalid`)
    return norm
  }
  const record = assertObject(value, label)
  assertAllowedKeys(record, ['mac', 'default'], label)
  if (typeof record.default !== 'string') throw new Error(`${label}.default is invalid`)
  const defTrim = record.default.trim()
  const defNorm = defTrim === '' ? '' : normalizeShortcutBinding(defTrim, '__invalid__')
  if (defNorm === '__invalid__') throw new Error(`${label}.default is invalid`)
  let macNorm: string | undefined
  if (record.mac !== undefined) {
    if (typeof record.mac !== 'string') throw new Error(`${label}.mac is invalid`)
    const macTrim = record.mac.trim()
    const resolved = macTrim === '' ? '' : normalizeShortcutBinding(macTrim, '__invalid__')
    if (resolved === '__invalid__') throw new Error(`${label}.mac is invalid`)
    macNorm = resolved
  }
  return Object.freeze({
    default: defNorm,
    ...(macNorm === undefined ? {} : { mac: macNorm }),
  })
}

function validateShortcutItem(value: unknown, label: string): PluginManifestShortcutContributionV17 {
  const record = assertObject(value, label)
  assertAllowedKeys(
    record,
    [
      'id',
      'scene',
      'label',
      'description',
      'defaultBinding',
      'allowedPresets',
      'restrictToPresets',
      'allowEmpty',
      'order',
    ],
    label,
  )
  if (typeof record.id !== 'string' || !REFERENCE_ID.test(record.id)) {
    throw new Error(`${label}.id is invalid`)
  }
  const rawScene = assertObject(record.scene, `${label}.scene`)
  assertAllowedKeys(rawScene, ['id', 'label', 'description', 'order'], `${label}.scene`)
  if (typeof rawScene.id !== 'string' || !LOCAL_ID.test(rawScene.id)) {
    throw new Error(`${label}.scene.id is invalid`)
  }
  const sceneLabel = validateLocalizedString(rawScene.label, `${label}.scene.label`)
  const sceneDesc = rawScene.description === undefined
    ? undefined
    : validateLocalizedString(rawScene.description, `${label}.scene.description`)
  if (
    rawScene.order !== undefined
    && (typeof rawScene.order !== 'number' || !Number.isInteger(rawScene.order)
      || rawScene.order < -100_000 || rawScene.order > 100_000)
  ) {
    throw new Error(`${label}.scene.order is invalid`)
  }
  const itemLabel = validateLocalizedString(record.label, `${label}.label`)
  const itemDesc = record.description === undefined
    ? undefined
    : validateLocalizedString(record.description, `${label}.description`)
  const defaultBinding = validateShortcutDefaultBinding(record.defaultBinding, `${label}.defaultBinding`)
  let allowedPresets: readonly string[] | undefined
  if (record.allowedPresets !== undefined) {
    if (!Array.isArray(record.allowedPresets) || record.allowedPresets.length > 16) {
      throw new Error(`${label}.allowedPresets is invalid`)
    }
    const normalized: string[] = []
    for (const preset of record.allowedPresets) {
      if (typeof preset !== 'string') throw new Error(`${label}.allowedPresets is invalid`)
      const norm = normalizeShortcutBinding(preset, '__invalid__')
      if (norm === '__invalid__' || norm === '') throw new Error(`${label}.allowedPresets is invalid`)
      if (!normalized.includes(norm)) normalized.push(norm)
    }
    if (normalized.length > 0) allowedPresets = Object.freeze(normalized)
  }
  if (record.restrictToPresets !== undefined && typeof record.restrictToPresets !== 'boolean') {
    throw new Error(`${label}.restrictToPresets is invalid`)
  }
  if (record.allowEmpty !== undefined && typeof record.allowEmpty !== 'boolean') {
    throw new Error(`${label}.allowEmpty is invalid`)
  }
  if (
    record.order !== undefined
    && (typeof record.order !== 'number' || !Number.isInteger(record.order)
      || record.order < -100_000 || record.order > 100_000)
  ) {
    throw new Error(`${label}.order is invalid`)
  }
  return Object.freeze({
    id: record.id,
    scene: Object.freeze({
      id: rawScene.id,
      label: sceneLabel,
      ...(sceneDesc === undefined ? {} : { description: sceneDesc }),
      ...(rawScene.order === undefined ? {} : { order: rawScene.order }),
    }),
    label: itemLabel,
    ...(itemDesc === undefined ? {} : { description: itemDesc }),
    defaultBinding,
    ...(allowedPresets === undefined ? {} : { allowedPresets }),
    ...(record.restrictToPresets === undefined ? {} : { restrictToPresets: record.restrictToPresets }),
    ...(record.allowEmpty === undefined ? {} : { allowEmpty: record.allowEmpty }),
    ...(record.order === undefined ? {} : { order: record.order }),
  })
}

export function validatePluginManifestContributionsV17(value: unknown): PluginManifestContributionsV17 {
  const record = assertObject(value, 'manifest.contributions')
  assertAllowedKeys(record, ['activation', 'managerNavigation', 'routes', 'shortcuts'], 'manifest.contributions')
  if (
    record.activation !== undefined
    && !ACTIVATION_MODES.has(record.activation as PluginManifestActivationV17)
  ) {
    throw new Error('manifest.contributions.activation is invalid')
  }
  let managerNavigation: readonly PluginManifestManagerNavigationContributionV17[] | undefined
  if (record.managerNavigation !== undefined) {
    if (!Array.isArray(record.managerNavigation) || record.managerNavigation.length > 32) {
      throw new Error('manifest.contributions.managerNavigation is invalid')
    }
    const seen = new Set<string>()
    managerNavigation = Object.freeze(record.managerNavigation.map((item, index) => {
      const normalized = validateManagerNavigationItem(item, `manifest.contributions.managerNavigation[${index}]`)
      if (seen.has(normalized.id)) {
        throw new Error(`manifest.contributions.managerNavigation[${index}].id is duplicated`)
      }
      seen.add(normalized.id)
      return normalized
    }))
  }
  let routes: readonly PluginManifestRouteContributionV17[] | undefined
  if (record.routes !== undefined) {
    if (!Array.isArray(record.routes) || record.routes.length > 128) {
      throw new Error('manifest.contributions.routes is invalid')
    }
    const seen = new Set<string>()
    routes = Object.freeze(record.routes.map((item, index) => {
      const normalized = validateRouteItem(item, `manifest.contributions.routes[${index}]`)
      if (seen.has(normalized.id)) {
        throw new Error(`manifest.contributions.routes[${index}].id is duplicated`)
      }
      seen.add(normalized.id)
      return normalized
    }))
  }
  let shortcuts: readonly PluginManifestShortcutContributionV17[] | undefined
  if (record.shortcuts !== undefined) {
    if (!Array.isArray(record.shortcuts) || record.shortcuts.length > 64) {
      throw new Error('manifest.contributions.shortcuts is invalid')
    }
    const seen = new Set<string>()
    shortcuts = Object.freeze(record.shortcuts.map((item, index) => {
      const normalized = validateShortcutItem(item, `manifest.contributions.shortcuts[${index}]`)
      if (seen.has(normalized.id)) {
        throw new Error(`manifest.contributions.shortcuts[${index}].id is duplicated`)
      }
      seen.add(normalized.id)
      return normalized
    }))
  }
  return Object.freeze({
    ...(record.activation === undefined ? {} : { activation: record.activation as PluginManifestActivationV17 }),
    ...(managerNavigation === undefined ? {} : { managerNavigation }),
    ...(routes === undefined ? {} : { routes }),
    ...(shortcuts === undefined ? {} : { shortcuts }),
  })
}

export function partitionManifestV17(value: unknown) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid manifest v17')
  const input = value as Record<string, unknown>
  if (input.$schema !== CORDISX_PLUGIN_MANIFEST_SCHEMA_V17 || input.schemaVersion !== 17) {
    throw new Error('Unsupported manifest v17')
  }
  const { contributions: rawContributions, ...rest } = input
  const contributions = rawContributions === undefined
    ? undefined
    : validatePluginManifestContributionsV17(rawContributions)
  const partitioned = partitionChannelExactManifest({
    ...rest,
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V16,
    schemaVersion: 16,
  })
  return {
    ...partitioned,
    ...(contributions === undefined ? {} : { contributions }),
  }
}

/** Renderer normalizer for v17 manifests; preserves optional static contributions alongside v16 capabilities. */
export function normalizeChannelExactManifestV17(value: unknown, expectedId: string): CordisXPluginManifestV17 {
  const { contributions } = partitionManifestV17(value)
  const { contributions: _ignored, ...rest } = value as Record<string, unknown>
  const normalizedV16 = normalizeChannelExactManifestV16({
    ...rest,
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V16,
    schemaVersion: 16,
  }, expectedId)
  return Object.freeze({
    ...normalizedV16,
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V17,
    schemaVersion: 17,
    ...(contributions === undefined ? {} : { contributions }),
  })
}

export function resolveLocalizedContributionText(
  value: PluginManifestLocalizedStringV17,
  locale: string,
): string {
  if (typeof value === 'string') return value
  const exact = value[locale]
  if (exact !== undefined) return exact
  const normalizedLocale = locale.toLowerCase()
  for (const [key, text] of Object.entries(value)) {
    if (key.toLowerCase() === normalizedLocale) return text
  }
  const primary = normalizedLocale.split('-')[0]
  if (primary !== undefined && primary !== '') {
    for (const [key, text] of Object.entries(value)) {
      if (key.toLowerCase() === primary || key.toLowerCase().startsWith(`${primary}-`)) return text
    }
  }
  for (const [key, text] of Object.entries(value)) {
    if (key.toLowerCase() === 'en' || key.toLowerCase().startsWith('en-')) return text
  }
  const first = Object.values(value)[0]
  return first ?? ''
}

export function manifestContributionsOf(manifest: unknown): PluginManifestContributionsV17 | undefined {
  if (manifest === null || typeof manifest !== 'object') return undefined
  const candidate = manifest as { readonly schemaVersion?: unknown; readonly contributions?: unknown }
  if (candidate.schemaVersion !== 17 || candidate.contributions === undefined) return undefined
  return candidate.contributions as PluginManifestContributionsV17
}
