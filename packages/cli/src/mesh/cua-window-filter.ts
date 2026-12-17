export interface DesktopCuaWindowFilterOptions {
  /** When true, return raw unfiltered windows including OS chrome and tiny helper surfaces. */
  readonly includeSystemWindows?: boolean | undefined
}

const MIN_USER_WINDOW_WIDTH = 120
const MIN_USER_WINDOW_HEIGHT = 80

/**
 * Known macOS / OS chrome, menu-bar, daemon, and system UI helper process names
 * (English + simplified Chinese macOS localizations) that pollute raw `list_windows`.
 */
const EXCLUDED_SYSTEM_APP_NAMES = new Set([
  'window server',
  'windowserver',
  'control center',
  '控制中心',
  'systemuiserver',
  'dock',
  '程序坞',
  'notification center',
  '通知中心',
  'usernotificationcenter',
  'spotlight',
  '聚焦',
  'wallpaper',
  '墙纸',
  'textinputmenuagent',
  'coreservicesuiagent',
  'autofill',
  '自动填充',
  'universalaccessauthwarn',
  'cursoruiviewservice',
  'loginwindow',
  'osduihelper',
  'screencaptureui',
  'airplayuiagent',
  'wifiagent',
  'bluetoothuiserver',
  'accessibilityvisualsagent',
  'siri',
  'widgetkit',
  'screensaverengine',
  'themewidgetcontrolviewservice',
  'open and save panel service',
  'cua driver',
  'cua-driver',
  'talagent',
  'viewbridgeauxiliary',
  'securityagent',
  'coreautha',
  'universalcontrol',
  'imklaunchagent',
  'inputmethodkit',
  'textinputswitcher',
  'touchbarserver',
  'universalaccessd',
  'sharingd',
  'storeuid',
  'softwareupdate',
  'keychain circle notification',
  'statusbar',
  'menubar',
])

const EXCLUDED_SYSTEM_APP_PREFIXES = ['com.apple.'] as const
const EXCLUDED_SYSTEM_APP_SUFFIXES = [
  'viewservice',
  'uiagent',
  'uiserver',
  'uihelper',
  'xpcservice',
  '输入法',
] as const

interface NormalizedWindowCandidate<T> {
  readonly raw: T
  readonly index: number
  readonly windowId?: number | undefined
  readonly pid?: number | undefined
  readonly appName: string
  readonly appKey: string
  readonly title: string
  readonly hasTitle: boolean
  readonly isOnScreen: boolean
  readonly zIndex: number
  readonly area: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function readBoundsSize(raw: Record<string, unknown>): { readonly width: number; readonly height: number } | undefined {
  const box = isPlainRecord(raw.bounds) ? raw.bounds : isPlainRecord(raw.frame) ? raw.frame : undefined
  if (!box) return undefined
  const width = readFiniteNumber(box.width ?? box.w)
  const height = readFiniteNumber(box.height ?? box.h)
  if (width === undefined || height === undefined) return undefined
  return { width, height }
}

/** Returns true if an app/process name identifies macOS/OS chrome, XPC/ViewService, or an IME daemon. */
export function isExcludedSystemWindowApp(appName: string): boolean {
  const normalized = appName.trim().toLowerCase()
  if (!normalized) return false
  if (EXCLUDED_SYSTEM_APP_NAMES.has(normalized)) return true
  if (EXCLUDED_SYSTEM_APP_PREFIXES.some(prefix => normalized.startsWith(prefix))) return true
  if (EXCLUDED_SYSTEM_APP_SUFFIXES.some(suffix => normalized.endsWith(suffix))) return true
  return false
}

function compareCandidates<T>(a: NormalizedWindowCandidate<T>, b: NormalizedWindowCandidate<T>): number {
  if (a.hasTitle !== b.hasTitle) return a.hasTitle ? -1 : 1
  if (a.isOnScreen !== b.isOnScreen) return a.isOnScreen ? -1 : 1
  if (a.zIndex !== b.zIndex) return a.zIndex - b.zIndex
  if (a.area !== b.area) return b.area - a.area
  const appCmp = a.appName.localeCompare(b.appName)
  if (appCmp !== 0) return appCmp
  const titleCmp = a.title.localeCompare(b.title)
  if (titleCmp !== 0) return titleCmp
  return a.index - b.index
}

/**
 * Filter raw `cua-driver list_windows` entries down to real user-facing application windows,
 * removing macOS system chrome/daemons, non-normal layers, zero-alpha surfaces, tiny status/menu
 * strips, redundant untitled helper windows, and duplicate window IDs, sorted frontmost-first.
 */
export function filterDesktopCuaWindows<T>(
  windows: readonly T[],
  options: DesktopCuaWindowFilterOptions = {},
): T[] {
  if (options.includeSystemWindows === true) {
    return [...windows]
  }

  const candidates: NormalizedWindowCandidate<T>[] = []
  const seenWindowIds = new Set<number>()

  for (let index = 0; index < windows.length; index += 1) {
    const item = windows[index]
    if (!isPlainRecord(item)) continue

    const appName = readString(item.app_name ?? item.appName ?? item.owner_name ?? item.app)
    if (isExcludedSystemWindowApp(appName)) continue

    const layer = readFiniteNumber(item.layer ?? item.window_layer ?? item.windowLayer)
    if (layer !== undefined && layer !== 0) continue

    const alpha = readFiniteNumber(item.alpha ?? item.opacity)
    if (alpha !== undefined && alpha <= 0) continue

    const size = readBoundsSize(item)
    if (size && (size.width < MIN_USER_WINDOW_WIDTH || size.height < MIN_USER_WINDOW_HEIGHT)) {
      continue
    }

    const windowId = readFiniteNumber(item.window_id ?? item.windowId ?? item.id)
    if (windowId !== undefined) {
      if (seenWindowIds.has(windowId)) continue
      seenWindowIds.add(windowId)
    }

    const pid = readFiniteNumber(item.pid)
    const title = readString(item.title ?? item.name)
    const isOnScreen = item.is_on_screen === true || item.isOnScreen === true
    const zIndex = readFiniteNumber(item.z_index ?? item.zIndex) ?? Number.MAX_SAFE_INTEGER
    const area = size ? size.width * size.height : 0
    const appKey = appName ? `app:${appName.toLowerCase()}` : pid !== undefined ? `pid:${pid}` : `idx:${index}`

    candidates.push({
      raw: item as T,
      index,
      windowId,
      pid,
      appName,
      appKey,
      title,
      hasTitle: title.length > 0,
      isOnScreen,
      zIndex,
      area,
    })
  }

  // Track which apps/PIDs already have at least one titled real window.
  const titledApps = new Set<string>()
  const titledPids = new Set<number>()
  for (const candidate of candidates) {
    if (!candidate.hasTitle) continue
    titledApps.add(candidate.appKey)
    if (candidate.pid !== undefined) titledPids.add(candidate.pid)
  }

  // Drop untitled helper windows when that app already has titled windows, and collapse
  // multiple untitled backing surfaces of untitled-only apps to their single primary window.
  const kept: NormalizedWindowCandidate<T>[] = []
  const bestUntitledByApp = new Map<string, NormalizedWindowCandidate<T>>()

  for (const candidate of candidates) {
    if (candidate.hasTitle) {
      kept.push(candidate)
      continue
    }
    if (titledApps.has(candidate.appKey) || (candidate.pid !== undefined && titledPids.has(candidate.pid))) {
      continue
    }
    const existing = bestUntitledByApp.get(candidate.appKey)
    if (!existing) {
      bestUntitledByApp.set(candidate.appKey, candidate)
      continue
    }
    const preferNext = (candidate.isOnScreen && !existing.isOnScreen)
      || (candidate.isOnScreen === existing.isOnScreen && candidate.area > existing.area)
      || (candidate.isOnScreen === existing.isOnScreen && candidate.area === existing.area
        && candidate.zIndex < existing.zIndex)
    if (preferNext) {
      bestUntitledByApp.set(candidate.appKey, candidate)
    }
  }

  kept.push(...bestUntitledByApp.values())
  kept.sort(compareCandidates)
  return kept.map(candidate => candidate.raw)
}

/**
 * Filter a parsed `cua-driver list_windows` JSON payload regardless of wrapper shape
 * (`{ windows: [...] }`, `{ structuredContent: { windows: [...] } }`, or raw array).
 */
export function filterDesktopCuaWindowsPayload(
  payload: unknown,
  options: DesktopCuaWindowFilterOptions = {},
): unknown {
  if (options.includeSystemWindows === true) return payload
  if (Array.isArray(payload)) {
    return filterDesktopCuaWindows(payload, options)
  }
  if (!isPlainRecord(payload)) return payload
  if (Array.isArray(payload.windows)) {
    return {
      ...payload,
      windows: filterDesktopCuaWindows(payload.windows, options),
    }
  }
  if (isPlainRecord(payload.structuredContent) && Array.isArray(payload.structuredContent.windows)) {
    return {
      ...payload,
      structuredContent: {
        ...payload.structuredContent,
        windows: filterDesktopCuaWindows(payload.structuredContent.windows, options),
      },
    }
  }
  return payload
}
