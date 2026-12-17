import type { CuaBounds, CuaCapabilityAccessLevel, CuaDisplayInfo, CuaWindowInfo } from '../types.js'

export function accessLevelLabel(level: CuaCapabilityAccessLevel, zh: boolean): string {
  switch (level) {
    case 'view-only':
      return zh ? '仅查看' : 'View only'
    case 'comment-inspect':
      return zh ? '批注检查' : 'Comment & Inspect'
    case 'interact':
      return zh ? '轻交互' : 'Interact'
    case 'full-control':
      return zh ? '完全控制' : 'Full control'
    default:
      return zh ? '未启用' : 'Disabled'
  }
}

export function formatWindowLabel(win: CuaWindowInfo): string {
  return win.title ? `${win.appName} · ${win.title}` : win.appName
}

export function formatDisplayKey(display: Pick<CuaDisplayInfo, 'displayId'>): string {
  return `display:${display.displayId}`
}

export function isDisplayTargetKey(key: string): boolean {
  return key.startsWith('display:')
}

export function formatDisplayLabel(display: CuaDisplayInfo, zh: boolean): string {
  const prefix = display.isMain
    ? (zh ? '主显示器' : 'Main Display')
    : (zh ? `显示器 ${display.index}` : `Display ${display.index}`)
  const cleanName = display.name.trim()
  const showName = cleanName && cleanName !== 'Main Display' && cleanName !== `Display ${display.index}`
  const base = showName ? `${prefix} · ${cleanName}` : prefix
  return `${base} (${display.width}×${display.height})`
}

export function selectInitialDisplay(
  displays: readonly CuaDisplayInfo[],
  savedDisplayId?: string,
): CuaDisplayInfo | undefined {
  if (displays.length === 0) return undefined
  if (savedDisplayId) {
    const exact = displays.find(d => d.displayId === savedDisplayId)
    if (exact) return exact
  }
  return displays.find(d => d.isMain) ?? displays[0]
}

export function clampAnchor(box: CuaBounds, stageWidth: number, stageHeight: number): { left: number; top: number } {
  const popoverWidth = 316
  const popoverHeight = 196
  const preferredLeft = box.x + box.width + 10
  const left = preferredLeft + popoverWidth <= stageWidth - 10
    ? preferredLeft
    : Math.max(10, Math.min(Math.max(10, stageWidth - popoverWidth - 10), box.x))
  const top = Math.max(10, Math.min(Math.max(10, stageHeight - popoverHeight - 10), box.y))
  return { left: Math.round(left), top: Math.round(top) }
}

export function cropRegionFromCanvas(
  canvas: HTMLCanvasElement | null,
  box: CuaBounds,
  fallbackDataUrl?: string,
): string | undefined {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return fallbackDataUrl
  const pad = 8
  const sx = Math.max(0, Math.floor(box.x - pad))
  const sy = Math.max(0, Math.floor(box.y - pad))
  const sw = Math.max(1, Math.min(canvas.width - sx, Math.ceil(box.width + pad * 2)))
  const sh = Math.max(1, Math.min(canvas.height - sy, Math.ceil(box.height + pad * 2)))

  try {
    const offscreen = document.createElement('canvas')
    offscreen.width = sw
    offscreen.height = sh
    const ctx2d = offscreen.getContext('2d')
    if (!ctx2d) return fallbackDataUrl
    ctx2d.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh)
    const dataUrl = offscreen.toDataURL('image/png')
    if (dataUrl && dataUrl.startsWith('data:image/')) {
      return dataUrl
    }
  } catch {
    // Fallback to full screenshot dataUrl when canvas export is unavailable (e.g. headless stub).
  }
  return fallbackDataUrl
}

export function readPersistedParamString(
  params: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = params[key]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function readPersistedParamNumber(
  params: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = params[key]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function selectInitialWindow(
  windows: readonly CuaWindowInfo[],
  savedWindowId?: number,
  savedAppName?: string,
  savedWindowTitle?: string,
): CuaWindowInfo | undefined {
  if (windows.length === 0) return undefined
  if (savedWindowId !== undefined) {
    const byId = windows.find(w => w.windowId === savedWindowId)
    if (byId) return byId
  }
  if (savedAppName && savedWindowTitle) {
    const exact = windows.find(w => w.appName === savedAppName && w.title === savedWindowTitle)
    if (exact) return exact
  }
  if (savedAppName) {
    const byApp = windows.find(w => w.appName === savedAppName)
    if (byApp) return byApp
  }
  return windows.find(w => w.isOnScreen !== false) ?? windows[0]
}
