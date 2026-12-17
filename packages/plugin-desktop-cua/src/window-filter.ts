import type { CuaWindowInfo } from './types.js'

const MIN_WINDOW_WIDTH = 120
const MIN_WINDOW_HEIGHT = 80

const EXCLUDED_SYSTEM_APPS = new Set([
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

const EXCLUDED_PREFIXES = ['com.apple.'] as const
const EXCLUDED_SUFFIXES = ['viewservice', 'uiagent', 'uiserver', 'uihelper', 'xpcservice', '输入法'] as const

export interface FilterableCuaWindowEntry {
  readonly info: CuaWindowInfo
  readonly layer?: number | undefined
  readonly alpha?: number | undefined
}

export function isSystemNoiseAppName(appName: string): boolean {
  const normalized = appName.trim().toLowerCase()
  if (!normalized) return false
  if (EXCLUDED_SYSTEM_APPS.has(normalized)) return true
  if (EXCLUDED_PREFIXES.some(prefix => normalized.startsWith(prefix))) return true
  if (EXCLUDED_SUFFIXES.some(suffix => normalized.endsWith(suffix))) return true
  return false
}

/**
 * Filter parsed desktop windows to user-facing application windows, deduplicating
 * by `windowId`, removing macOS system chrome / tiny helper surfaces / redundant untitled
 * backing windows, and sorting frontmost titled apps first.
 */
export function filterUserDesktopWindows(
  entries: readonly FilterableCuaWindowEntry[],
  options: { readonly includeSystemWindows?: boolean | undefined } = {},
): CuaWindowInfo[] {
  if (options.includeSystemWindows === true) {
    return entries.map(entry => entry.info)
  }

  const seenIds = new Set<number>()
  const passed: CuaWindowInfo[] = []
  for (const entry of entries) {
    const { info, layer, alpha } = entry
    if (isSystemNoiseAppName(info.appName)) continue
    if (layer !== undefined && layer !== 0) continue
    if (alpha !== undefined && alpha <= 0) continue
    if (info.bounds && (info.bounds.width < MIN_WINDOW_WIDTH || info.bounds.height < MIN_WINDOW_HEIGHT)) {
      continue
    }
    if (seenIds.has(info.windowId)) continue
    seenIds.add(info.windowId)
    passed.push(info)
  }

  const titledAppKeys = new Set<string>()
  const titledPids = new Set<number>()
  for (const win of passed) {
    if (win.title.trim().length === 0) continue
    titledAppKeys.add(win.appName.trim().toLowerCase())
    titledPids.add(win.pid)
  }

  const kept: CuaWindowInfo[] = []
  const bestUntitledByApp = new Map<string, CuaWindowInfo>()
  for (const win of passed) {
    if (win.title.trim().length > 0) {
      kept.push(win)
      continue
    }
    const appKey = win.appName.trim().toLowerCase()
    if (titledAppKeys.has(appKey) || titledPids.has(win.pid)) continue
    const prev = bestUntitledByApp.get(appKey)
    if (!prev) {
      bestUntitledByApp.set(appKey, win)
      continue
    }
    const prevArea = prev.bounds ? prev.bounds.width * prev.bounds.height : 0
    const nextArea = win.bounds ? win.bounds.width * win.bounds.height : 0
    const prevOnScreen = prev.isOnScreen === true
    const nextOnScreen = win.isOnScreen === true
    const prevZ = prev.zIndex ?? Number.MAX_SAFE_INTEGER
    const nextZ = win.zIndex ?? Number.MAX_SAFE_INTEGER
    if (
      (nextOnScreen && !prevOnScreen)
      || (nextOnScreen === prevOnScreen && nextArea > prevArea)
      || (nextOnScreen === prevOnScreen && nextArea === prevArea && nextZ < prevZ)
    ) {
      bestUntitledByApp.set(appKey, win)
    }
  }

  kept.push(...bestUntitledByApp.values())
  kept.sort((a, b) => {
    const aTitled = a.title.trim().length > 0
    const bTitled = b.title.trim().length > 0
    if (aTitled !== bTitled) return aTitled ? -1 : 1
    const aOn = a.isOnScreen === true
    const bOn = b.isOnScreen === true
    if (aOn !== bOn) return aOn ? -1 : 1
    const aZ = a.zIndex ?? Number.MAX_SAFE_INTEGER
    const bZ = b.zIndex ?? Number.MAX_SAFE_INTEGER
    if (aZ !== bZ) return aZ - bZ
    const aArea = a.bounds ? a.bounds.width * a.bounds.height : 0
    const bArea = b.bounds ? b.bounds.width * b.bounds.height : 0
    if (aArea !== bArea) return bArea - aArea
    const appCmp = a.appName.localeCompare(b.appName)
    return appCmp !== 0 ? appCmp : a.title.localeCompare(b.title)
  })
  return kept
}
