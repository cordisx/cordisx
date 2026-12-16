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

export function clampAnchor(box: AdbBounds, stageWidth: number, stageHeight: number): { left: number; top: number } {
  const popoverWidth = 312
  const popoverHeight = 204
  const preferredLeft = box.x + box.width + 10
  const left = preferredLeft + popoverWidth <= stageWidth - 10
    ? preferredLeft
    : Math.max(
      10,
      Math.min(
        Math.max(10, stageWidth - popoverWidth - 10),
        box.x - popoverWidth - 10 >= 10 ? box.x - popoverWidth - 10 : box.x,
      ),
    )
  const top = Math.max(10, Math.min(Math.max(10, stageHeight - popoverHeight - 10), box.y))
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
