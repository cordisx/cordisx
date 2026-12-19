import type { AdbBounds, AdbCapabilityAccessLevel, AdbDeviceDescriptor } from '../types.js'

export function accessLevelLabel(level: AdbCapabilityAccessLevel, zh: boolean): string {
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

export function formatDeviceLabel(device: AdbDeviceDescriptor, zh: boolean): string {
  const transportTag = device.carrier === 'adb' ? (zh ? '无线' : 'Wi-Fi') : 'USB'
  const base = device.model ? `${device.model} (${device.serial})` : device.serial
  const suffix = device.state !== 'device'
    ? ` · ${
      device.state === 'unauthorized'
        ? (zh ? '未授权' : 'Unauthorized')
        : device.state === 'offline'
        ? (zh ? '离线' : 'Offline')
        : device.state
    }`
    : device.resolution
    ? ` · ${device.resolution}`
    : ''
  return `[${transportTag}] ${base}${suffix}`
}

export function formatDeviceShortTitle(device: AdbDeviceDescriptor): string {
  return device.model ? `${device.model} (${device.serial})` : device.serial
}

export type HighlightTagPlacementKind = 'above' | 'below' | 'inside'

export interface HighlightTagPlacement {
  readonly left: number
  readonly top: number
  readonly maxWidth: number
  readonly placement: HighlightTagPlacementKind
}

export function computeHighlightTagPlacement(input: {
  readonly boxLeft: number
  readonly boxTop: number
  readonly boxWidth: number
  readonly boxHeight: number
  readonly stageWidth: number
  readonly stageHeight: number
  readonly label?: string | undefined
  readonly tagWidth?: number | undefined
  readonly tagHeight?: number | undefined
  readonly margin?: number | undefined
  readonly gap?: number | undefined
  readonly maxTagWidth?: number | undefined
}): HighlightTagPlacement {
  const margin = input.margin ?? 6
  const gap = input.gap ?? 6
  const tagHeight = Math.max(1, input.tagHeight ?? 22)
  const capWidth = input.maxTagWidth ?? 320
  const stageWidth = Math.max(0, input.stageWidth)
  const stageHeight = Math.max(0, input.stageHeight)
  const maxWidth = stageWidth > 0 ? Math.min(capWidth, Math.max(0, stageWidth - margin * 2)) : capWidth
  const estimatedWidth = input.label
    ? Math.min(maxWidth, Math.max(64, Math.ceil(input.label.length * 6.8 + 16)))
    : maxWidth
  const effectiveTagWidth = Math.min(maxWidth, Math.max(0, input.tagWidth ?? estimatedWidth))
  const maxTop = Math.max(margin, stageHeight - tagHeight - margin)
  const aboveTop = input.boxTop - tagHeight - gap
  const belowTop = input.boxTop + input.boxHeight + gap

  let placement: HighlightTagPlacementKind
  let top: number
  if (aboveTop >= margin && aboveTop <= maxTop) {
    placement = 'above'
    top = aboveTop
  } else if (belowTop >= margin && belowTop + tagHeight <= stageHeight - margin) {
    placement = 'below'
    top = belowTop
  } else {
    placement = 'inside'
    top = Math.max(margin, Math.min(maxTop, input.boxTop + gap))
  }

  const maxLeft = Math.max(margin, stageWidth - effectiveTagWidth - margin)
  const left = Math.max(margin, Math.min(maxLeft, input.boxLeft))
  return { left: Math.round(left), top: Math.round(top), maxWidth: Math.round(maxWidth), placement }
}

export function clampAnchor(box: AdbBounds, stageWidth: number, stageHeight: number): { left: number; top: number } {
  const margin = 10
  const popoverWidth = 312
  const popoverHeight = 220
  const effectiveWidth = stageWidth > 0 ? Math.min(popoverWidth, Math.max(0, stageWidth - margin * 2)) : popoverWidth
  const effectiveHeight = stageHeight > 0
    ? Math.min(popoverHeight, Math.max(0, stageHeight - margin * 2))
    : popoverHeight
  const maxLeft = Math.max(margin, stageWidth - effectiveWidth - margin)
  const maxTop = Math.max(margin, stageHeight - effectiveHeight - margin)
  const rightCandidate = box.x + box.width + margin
  const leftCandidate = box.x - effectiveWidth - margin
  const left = rightCandidate + effectiveWidth <= stageWidth - margin
    ? Math.max(margin, rightCandidate)
    : leftCandidate >= margin
    ? Math.min(maxLeft, leftCandidate)
    : Math.max(margin, Math.min(maxLeft, box.x))
  const top = Math.max(margin, Math.min(maxTop, box.y))
  return { left: Math.round(left), top: Math.round(top) }
}

export function cropRegionFromCanvas(
  canvas: HTMLCanvasElement | null,
  box: AdbBounds,
  fallbackDataUrl?: string,
): string | undefined {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return fallbackDataUrl
  const pad = 10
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

export function selectInitialDevice(
  devices: readonly AdbDeviceDescriptor[],
  savedSerial?: string,
): AdbDeviceDescriptor | undefined {
  if (devices.length === 0) return undefined
  if (savedSerial) {
    const exact = devices.find(d => d.serial === savedSerial)
    if (exact) return exact
  }
  return devices.find(d => d.state === 'device') ?? devices[0]
}
