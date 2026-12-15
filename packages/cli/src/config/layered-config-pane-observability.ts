import type { LayeredConfigNamespaceSpec } from './layered-config.js'

export const HOST_PANE_OBSERVABILITY_NAMESPACE = 'host.pane-observability' as const
export const DEFAULT_PANE_STORAGE_BASE_DIR = '<CORDISX_HOME>/pane-artifacts' as const
export const DEFAULT_PANE_LOGS_SUBDIR = 'logs' as const
export const DEFAULT_PANE_RECORDINGS_SUBDIR = 'recordings' as const

export type PaneRecordingMode = 'manual' | 'auto-on-interact' | 'off'
export type PaneRecordingFps = 1 | 2 | 5
export type PaneRecordingQuality = 'low' | 'medium' | 'high'

export interface PaneActivityLogConfig {
  readonly enabled: boolean
  readonly captureNavigation: boolean
  readonly captureClicks: boolean
  readonly captureReviewComments: boolean
  readonly captureConsoleErrors: boolean
  readonly redactSensitiveInputs: boolean
  readonly retentionDays: number
  readonly maxStorageMb: number
}

export interface PaneRecordingConfig {
  readonly enabled: boolean
  readonly mode: PaneRecordingMode
  readonly fps: PaneRecordingFps
  readonly quality: PaneRecordingQuality
  readonly maxSegmentMinutes: number
  readonly retentionDays: number
}

export interface PaneStorageConfig {
  readonly baseDir: string
  readonly logsSubdir: string
  readonly recordingsSubdir: string
}

export interface PaneObservabilityConfig {
  readonly activityLog: PaneActivityLogConfig
  readonly recording: PaneRecordingConfig
  readonly storage: PaneStorageConfig
}

export const PANE_OBSERVABILITY_KEYS = [
  'activityLog.enabled',
  'activityLog.captureNavigation',
  'activityLog.captureClicks',
  'activityLog.captureReviewComments',
  'activityLog.captureConsoleErrors',
  'activityLog.redactSensitiveInputs',
  'activityLog.retentionDays',
  'activityLog.maxStorageMb',
  'recording.enabled',
  'recording.mode',
  'recording.fps',
  'recording.quality',
  'recording.maxSegmentMinutes',
  'recording.retentionDays',
  'storage.baseDir',
  'storage.logsSubdir',
  'storage.recordingsSubdir',
] as const

export type PaneObservabilityConfigKey = typeof PANE_OBSERVABILITY_KEYS[number]

export const DEFAULT_PANE_OBSERVABILITY_CONFIG: PaneObservabilityConfig = Object.freeze({
  activityLog: Object.freeze({
    enabled: true,
    captureNavigation: true,
    captureClicks: true,
    captureReviewComments: true,
    captureConsoleErrors: true,
    redactSensitiveInputs: true,
    retentionDays: 14,
    maxStorageMb: 512,
  }),
  recording: Object.freeze({
    enabled: false,
    mode: 'manual',
    fps: 2,
    quality: 'medium',
    maxSegmentMinutes: 15,
    retentionDays: 7,
  }),
  storage: Object.freeze({
    baseDir: DEFAULT_PANE_STORAGE_BASE_DIR,
    logsSubdir: DEFAULT_PANE_LOGS_SUBDIR,
    recordingsSubdir: DEFAULT_PANE_RECORDINGS_SUBDIR,
  }),
})

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u
const SUBDIR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}$/u
const VALID_RECORDING_MODES = new Set<string>(['manual', 'auto-on-interact', 'off'])
const VALID_RECORDING_FPS = new Set<number>([1, 2, 5])
const VALID_RECORDING_QUALITIES = new Set<string>(['low', 'medium', 'high'])
const FORBIDDEN_SYSTEM_ROOTS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/root',
  '/sbin',
  '/sys',
  '/system',
  '/usr',
  '/library',
  '/private/etc',
  '/private/var/run',
])
const WINDOWS_FORBIDDEN_ROOT = /^[a-zA-Z]:[\\/]?(?:windows|program files|program files \(x86\)|system32)?$/iu

/** Detect `..` traversal segments or null/control characters in any path string. */
export function hasPathTraversalSegment(rawPath: string): boolean {
  if (CONTROL_CHAR_PATTERN.test(rawPath) || rawPath.includes('\0')) return true
  const segments = rawPath.split(/[\\/]+/u)
  return segments.some(segment => segment === '..')
}

export function isValidPaneStorageSubdir(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 128) return false
  if (trimmed.includes('\\') || hasPathTraversalSegment(trimmed)) return false
  if (trimmed.startsWith('/') || trimmed.endsWith('/') || trimmed.includes('//')) return false
  if (trimmed.split('/').some(seg => seg === '.' || seg === '..')) return false
  return SUBDIR_PATTERN.test(trimmed)
}

export function normalizePaneStorageSubdir(value: unknown, fallback: string): string {
  if (!isValidPaneStorageSubdir(value)) return fallback
  return value.trim()
}

function normalizePosixRootCheck(raw: string): string {
  const slashes = raw.replaceAll('\\', '/').replace(/\/+/gu, '/')
  const trimmed = slashes.replace(/\/+$/u, '')
  return trimmed || '/'
}

export function isValidPaneStorageBaseDir(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length > 512) return false
  if (trimmed === '' || trimmed === DEFAULT_PANE_STORAGE_BASE_DIR) return true
  if (hasPathTraversalSegment(trimmed)) return false
  if (trimmed.startsWith('<CORDISX_HOME>')) {
    if (trimmed === '<CORDISX_HOME>') return true
    if (!trimmed.startsWith('<CORDISX_HOME>/')) return false
    const rest = trimmed.slice('<CORDISX_HOME>/'.length)
    return rest.length > 0 && !rest.startsWith('/') && !hasPathTraversalSegment(rest)
  }
  if (trimmed.includes('<') || trimmed.includes('>') || trimmed.includes('*') || trimmed.includes('?')) {
    return false
  }
  if (trimmed.startsWith('~') && trimmed !== '~' && !trimmed.startsWith('~/') && !trimmed.startsWith('~\\')) {
    return false
  }
  const normalizedPosix = normalizePosixRootCheck(trimmed)
  if (FORBIDDEN_SYSTEM_ROOTS.has(normalizedPosix.toLowerCase())) return false
  if (WINDOWS_FORBIDDEN_ROOT.test(trimmed)) return false
  return true
}

export function normalizePaneStorageBaseDir(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_PANE_STORAGE_BASE_DIR
  const trimmed = value.trim()
  if (!trimmed) return DEFAULT_PANE_STORAGE_BASE_DIR
  if (!isValidPaneStorageBaseDir(trimmed)) return DEFAULT_PANE_STORAGE_BASE_DIR
  return trimmed.replace(/[\\/]+$/u, '') || DEFAULT_PANE_STORAGE_BASE_DIR
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

export const HOST_PANE_OBSERVABILITY_CONFIG_NAMESPACE: LayeredConfigNamespaceSpec = Object.freeze({
  namespace: HOST_PANE_OBSERVABILITY_NAMESPACE,
  keys: Object.freeze({
    'activityLog.enabled': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.enabled,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    'activityLog.captureNavigation': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.captureNavigation,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    'activityLog.captureClicks': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.captureClicks,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    'activityLog.captureReviewComments': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.captureReviewComments,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    'activityLog.captureConsoleErrors': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.captureConsoleErrors,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    'activityLog.redactSensitiveInputs': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.redactSensitiveInputs,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    'activityLog.retentionDays': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.retentionDays,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => isIntegerInRange(value, 1, 365),
    }),
    'activityLog.maxStorageMb': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.activityLog.maxStorageMb,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => isIntegerInRange(value, 16, 102400),
    }),
    'recording.enabled': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.enabled,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'boolean',
    }),
    'recording.mode': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.mode,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'string' && VALID_RECORDING_MODES.has(value),
    }),
    'recording.fps': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.fps,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'number' && VALID_RECORDING_FPS.has(value),
    }),
    'recording.quality': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.quality,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => typeof value === 'string' && VALID_RECORDING_QUALITIES.has(value),
    }),
    'recording.maxSegmentMinutes': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.maxSegmentMinutes,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => isIntegerInRange(value, 1, 180),
    }),
    'recording.retentionDays': Object.freeze({
      defaultValue: DEFAULT_PANE_OBSERVABILITY_CONFIG.recording.retentionDays,
      scope: 'user-overridable' as const,
      validate: (value: unknown) => isIntegerInRange(value, 1, 365),
    }),
    'storage.baseDir': Object.freeze({
      defaultValue: DEFAULT_PANE_STORAGE_BASE_DIR,
      scope: 'user-overridable' as const,
      validate: isValidPaneStorageBaseDir,
      normalize: normalizePaneStorageBaseDir,
    }),
    'storage.logsSubdir': Object.freeze({
      defaultValue: DEFAULT_PANE_LOGS_SUBDIR,
      scope: 'user-overridable' as const,
      validate: isValidPaneStorageSubdir,
      normalize: (value: unknown) => normalizePaneStorageSubdir(value, DEFAULT_PANE_LOGS_SUBDIR),
    }),
    'storage.recordingsSubdir': Object.freeze({
      defaultValue: DEFAULT_PANE_RECORDINGS_SUBDIR,
      scope: 'user-overridable' as const,
      validate: isValidPaneStorageSubdir,
      normalize: (value: unknown) => normalizePaneStorageSubdir(value, DEFAULT_PANE_RECORDINGS_SUBDIR),
    }),
  }),
})

/** Project a resolved flat key map from `LayeredConfigEngine` into a structured `PaneObservabilityConfig`. */
export function unflattenPaneObservabilityConfig(
  flat: Readonly<Record<string, unknown>> | undefined,
): PaneObservabilityConfig {
  const source = flat ?? {}
  const def = DEFAULT_PANE_OBSERVABILITY_CONFIG
  const bool = (key: PaneObservabilityConfigKey, fallback: boolean): boolean =>
    typeof source[key] === 'boolean' ? source[key] : fallback
  const int = (key: PaneObservabilityConfigKey, min: number, max: number, fallback: number): number =>
    isIntegerInRange(source[key], min, max) ? source[key] : fallback
  const mode = typeof source['recording.mode'] === 'string' && VALID_RECORDING_MODES.has(source['recording.mode'])
    ? source['recording.mode'] as PaneRecordingMode
    : def.recording.mode
  const fps = typeof source['recording.fps'] === 'number' && VALID_RECORDING_FPS.has(source['recording.fps'])
    ? source['recording.fps'] as PaneRecordingFps
    : def.recording.fps
  const quality = typeof source['recording.quality'] === 'string'
      && VALID_RECORDING_QUALITIES.has(source['recording.quality'])
    ? source['recording.quality'] as PaneRecordingQuality
    : def.recording.quality

  return Object.freeze({
    activityLog: Object.freeze({
      enabled: bool('activityLog.enabled', def.activityLog.enabled),
      captureNavigation: bool('activityLog.captureNavigation', def.activityLog.captureNavigation),
      captureClicks: bool('activityLog.captureClicks', def.activityLog.captureClicks),
      captureReviewComments: bool('activityLog.captureReviewComments', def.activityLog.captureReviewComments),
      captureConsoleErrors: bool('activityLog.captureConsoleErrors', def.activityLog.captureConsoleErrors),
      redactSensitiveInputs: bool('activityLog.redactSensitiveInputs', def.activityLog.redactSensitiveInputs),
      retentionDays: int('activityLog.retentionDays', 1, 365, def.activityLog.retentionDays),
      maxStorageMb: int('activityLog.maxStorageMb', 16, 102400, def.activityLog.maxStorageMb),
    }),
    recording: Object.freeze({
      enabled: bool('recording.enabled', def.recording.enabled),
      mode,
      fps,
      quality,
      maxSegmentMinutes: int('recording.maxSegmentMinutes', 1, 180, def.recording.maxSegmentMinutes),
      retentionDays: int('recording.retentionDays', 1, 365, def.recording.retentionDays),
    }),
    storage: Object.freeze({
      baseDir: isValidPaneStorageBaseDir(source['storage.baseDir'])
        ? normalizePaneStorageBaseDir(source['storage.baseDir'])
        : def.storage.baseDir,
      logsSubdir: normalizePaneStorageSubdir(source['storage.logsSubdir'], def.storage.logsSubdir),
      recordingsSubdir: normalizePaneStorageSubdir(source['storage.recordingsSubdir'], def.storage.recordingsSubdir),
    }),
  })
}

const VALID_KEY_SET = new Set<string>(PANE_OBSERVABILITY_KEYS)

/**
 * Flatten either a structured patch (`{ activityLog: {...}, recording: {...}, storage: {...} }`)
 * or flat dotted keys (`{ 'activityLog.enabled': true }`) into dotted key patches for `LayeredConfigEngine`.
 */
export function flattenPaneObservabilityPatch(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const [key, value] of Object.entries(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (
      (key === 'activityLog' || key === 'recording' || key === 'storage')
      && value !== null
      && typeof value === 'object'
      && !Array.isArray(value)
    ) {
      for (const [subKey, subVal] of Object.entries(value as Record<string, unknown>)) {
        if (subKey === '__proto__' || subKey === 'constructor' || subKey === 'prototype') continue
        out[`${key}.${subKey}`] = subVal
      }
      continue
    }
    if (VALID_KEY_SET.has(key) || key.includes('.')) {
      out[key] = value
    } else {
      // Preserve unknown keys so `validateUserLayerMutation` / `validatePlatformLayerMutation` reports them cleanly.
      out[key] = value
    }
  }
  return Object.freeze({ ...out })
}
