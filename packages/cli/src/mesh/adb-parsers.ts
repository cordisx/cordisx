/**
 * Pure parsers, validators, and shell-safe encoders for `mobile-adb` Mesh capability.
 *
 * All validation is strictly fail-closed: serials, package names, keyevents, URLs,
 * wireless host:port targets, and coordinates reject shell metacharacters so neither
 * the host process spawner (`shell: false`) nor Android's `adbd` `/system/bin/sh`
 * can ever evaluate injected commands.
 */

export type AdbDeviceState = 'device' | 'offline' | 'unauthorized' | 'recovery' | 'bootloader' | 'unknown'

export interface AdbDeviceSummary {
  readonly serial: string
  readonly state: AdbDeviceState
  readonly carrier: 'usb' | 'adb'
  readonly isTcp: boolean
  readonly displayName: string
  readonly model?: string | undefined
  readonly product?: string | undefined
  readonly device?: string | undefined
  readonly transportId?: string | undefined
  readonly usb?: string | undefined
}

export interface AdbBounds {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface AdbUiNode {
  readonly index: number
  readonly className: string
  readonly resourceId: string
  readonly text: string
  readonly contentDesc: string
  readonly packageName: string
  readonly clickable: boolean
  readonly enabled: boolean
  readonly focused: boolean
  readonly selected: boolean
  readonly scrollable: boolean
  readonly checkable: boolean
  readonly checked: boolean
  readonly bounds: AdbBounds
  readonly depth: number
}

export interface AdbDeviceInfoResult {
  readonly serial: string
  readonly model?: string | undefined
  readonly androidVersion?: string | undefined
  readonly sdkInt?: number | undefined
  readonly resolution?: string | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly batteryLevel?: number | undefined
  readonly batteryCharging?: boolean | undefined
}

export const ALLOWED_ADB_KEYEVENTS = Object.freeze(
  [
    'HOME',
    'BACK',
    'APP_SWITCH',
    'ENTER',
    'DEL',
    'WAKEUP',
    'VOLUME_UP',
    'VOLUME_DOWN',
  ] as const,
)

export type AllowedAdbKeyevent = (typeof ALLOWED_ADB_KEYEVENTS)[number]

const ALLOWED_KEYEVENT_SET: ReadonlySet<string> = new Set(ALLOWED_ADB_KEYEVENTS)
const SERIAL_RE = /^[A-Za-z0-9._:@-]{1,128}$/u
const PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/u
const ACTIVITY_NAME_RE = /^[A-Za-z0-9_.$]{1,128}$/u
const HOST_PORT_RE = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):(\d{1,5})$/u
const IPV4_PORT_RE = /^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/u
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/u
const URL_SHELL_UNSAFE_RE = /[\s;&|`$()<>'"\\]/u
const ASCII_ONLY_RE = /^[\x20-\x7e]+$/u
const BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/u

export function isWirelessAdbSerial(serial: string): boolean {
  if (IPV4_PORT_RE.test(serial)) return true
  if (serial.includes('_adb-tls-connect._tcp')) return true
  const hostPortMatch = HOST_PORT_RE.exec(serial)
  if (!hostPortMatch) return false
  const port = Number(hostPortMatch[2])
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535
}

/**
 * Convert an ADB serial into a valid Mesh device endpoint ID (`^[a-z0-9][a-z0-9._:-]{0,63}$`).
 * Preserves the exact original case-sensitive serial in `metadata.serial`.
 */
export function toAdbEndpointId(serial: string): string {
  const normalized = serial
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]/gu, '-')
    .replace(/^-+|-+$/gu, '')
  const suffix = (normalized || 'device').slice(0, 52)
  return `mobile-adb:${suffix}`
}

export function validateAdbSerial(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Parameter "serial" must be a non-empty string')
  }
  const trimmed = raw.trim()
  if (
    !trimmed
    || trimmed.startsWith('-')
    || trimmed.includes('..')
    || !SERIAL_RE.test(trimmed)
  ) {
    throw new Error(`Invalid ADB device serial "${String(raw).slice(0, 64)}"`)
  }
  return trimmed
}

export function validateAdbHostPort(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Parameter "hostPort" must be a "<host>:<port>" string')
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.startsWith('-') || trimmed.includes('..')) {
    throw new Error('Invalid wireless ADB target: expected "<host>:<port>"')
  }
  const match = HOST_PORT_RE.exec(trimmed)
  if (!match) {
    throw new Error('Invalid wireless ADB target: expected "<host>:<port>" without shell metacharacters')
  }
  const port = Number(match[2])
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid wireless ADB port "${match[2]}" (expected 1..65535)`)
  }
  return trimmed
}

export function validateAndroidPackageName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Parameter "packageName" must be a valid Android package name')
  }
  const trimmed = raw.trim()
  if (trimmed.length > 128 || !PACKAGE_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid Android package name "${String(raw).slice(0, 64)}"`)
  }
  return trimmed
}

export function validateAndroidActivity(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new Error('Parameter "activity" must be a valid Android activity class name')
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('..') || !ACTIVITY_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid Android activity name "${String(raw).slice(0, 64)}"`)
  }
  return trimmed
}

export function validateAdbUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error('Parameter "url" must be a valid http(s) URL string')
  }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHARS_RE.test(trimmed) || URL_SHELL_UNSAFE_RE.test(trimmed)) {
    throw new Error('Parameter "url" contains forbidden whitespace or shell metacharacters')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Parameter "url" is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (only http: and https: are allowed)`)
  }
  return trimmed
}

export function validateAdbKeyevent(raw: unknown): AllowedAdbKeyevent {
  if (typeof raw !== 'string') {
    throw new Error(`Parameter "key" must be one of: ${ALLOWED_ADB_KEYEVENTS.join(', ')}`)
  }
  const normalized = raw.trim().toUpperCase().replace(/^KEYCODE_/u, '')
  if (!ALLOWED_KEYEVENT_SET.has(normalized)) {
    throw new Error(
      `Unsupported keyevent "${String(raw).slice(0, 32)}" (allowed: ${ALLOWED_ADB_KEYEVENTS.join(', ')})`,
    )
  }
  return normalized as AllowedAdbKeyevent
}

export function validateAdbCoordinate(raw: unknown, name: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 32_768) {
    throw new Error(`Parameter "${name}" must be a finite number between 0 and 32768`)
  }
  return Math.round(raw)
}

export function validateAdbDurationMs(raw: unknown, fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 10 || raw > 10_000) {
    throw new Error('Parameter "durationMs" must be between 10 and 10000')
  }
  return Math.round(raw)
}

export function validateAdbInputText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) {
    throw new Error('Parameter "text" must be a non-empty string (max 512 chars)')
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    throw new Error('Parameter "text" must not contain control characters or newlines')
  }
  return raw
}

export function isAsciiInputText(text: string): boolean {
  return ASCII_ONLY_RE.test(text)
}

/**
 * Safely encode ASCII text for Android `adb shell input text <arg>`.
 * Spaces become `%s` (Android `input text` convention), and wrapping inside POSIX
 * single quotes prevents Android's `/system/bin/sh` from interpreting `;`, `$`,
 * `` ` ``, `|`, `&`, `(`, `)`, `*`, etc.
 */
export function encodeAndroidShellInputText(text: string): string {
  const spaceEncoded = text.replaceAll(' ', '%s')
  return `'${spaceEncoded.replaceAll("'", "'\\''")}'`
}

/**
 * Parse `adb devices -l` output into structured Android device descriptors.
 */
export function parseAdbDevicesOutput(stdout: string): readonly AdbDeviceSummary[] {
  const devices: AdbDeviceSummary[] = []
  const lines = stdout.split(/\r?\n/u)

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (
      !line
      || line.startsWith('List of devices')
      || line.startsWith('* daemon')
    ) {
      continue
    }

    const tokens = line.split(/\s+/u)
    if (tokens.length < 2) continue
    const serial = tokens[0]!
    const stateRaw = tokens[1]!
    if (!SERIAL_RE.test(serial) || serial.startsWith('-')) continue

    const state: AdbDeviceState = stateRaw === 'device'
        || stateRaw === 'offline'
        || stateRaw === 'unauthorized'
        || stateRaw === 'recovery'
        || stateRaw === 'bootloader'
      ? stateRaw
      : 'unknown'

    let model: string | undefined
    let product: string | undefined
    let device: string | undefined
    let transportId: string | undefined
    let usb: string | undefined

    for (let i = 2; i < tokens.length; i += 1) {
      const token = tokens[i]!
      const colonIdx = token.indexOf(':')
      if (colonIdx <= 0) continue
      const key = token.slice(0, colonIdx)
      const val = token.slice(colonIdx + 1)
      if (!val) continue
      if (key === 'model') model = val.replaceAll('_', ' ')
      else if (key === 'product') product = val
      else if (key === 'device') device = val
      else if (key === 'transport_id') transportId = val
      else if (key === 'usb') usb = val
    }

    const isTcp = isWirelessAdbSerial(serial)
    const carrier: 'usb' | 'adb' = isTcp ? 'adb' : 'usb'
    const displayName = model ? `${model} (${serial})` : serial

    devices.push({
      serial,
      state,
      carrier,
      isTcp,
      displayName,
      ...(model ? { model } : {}),
      ...(product ? { product } : {}),
      ...(device ? { device } : {}),
      ...(transportId ? { transportId } : {}),
      ...(usb ? { usb } : {}),
    })
  }

  return devices
}

export function parseAdbVersionOutput(output: string): string {
  const match = /Android Debug Bridge version\s+(\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)/iu.exec(output)
    ?? /\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)\b/u.exec(output)
  return match?.[1] ?? '1.0.0'
}

export function parsePngDimensions(buffer: Buffer): { readonly width: number; readonly height: number } | undefined {
  if (buffer.byteLength < 24) return undefined
  if (
    buffer[0] !== 0x89
    || buffer[1] !== 0x50
    || buffer[2] !== 0x4e
    || buffer[3] !== 0x47
    || buffer[4] !== 0x0d
    || buffer[5] !== 0x0a
    || buffer[6] !== 0x1a
    || buffer[7] !== 0x0a
  ) {
    return undefined
  }
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (width <= 0 || height <= 0 || width > 32_768 || height > 32_768) return undefined
  return { width, height }
}

export function parseWmSizeOutput(stdout: string): {
  readonly resolution?: string | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
} {
  // Prefer Override size over Physical size when both are present.
  const overrideMatch = /Override size:\s*(\d+)x(\d+)/iu.exec(stdout)
  const physicalMatch = /Physical size:\s*(\d+)x(\d+)/iu.exec(stdout)
  const match = overrideMatch ?? physicalMatch
  if (!match) return {}
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return {}
  }
  return { resolution: `${width}x${height}`, width, height }
}

export function parseDumpsysBattery(stdout: string): {
  readonly batteryLevel?: number | undefined
  readonly batteryCharging?: boolean | undefined
} {
  const levelMatch = /^\s*level:\s*(\d+)/imu.exec(stdout)
  const statusMatch = /^\s*status:\s*(\d+)/imu.exec(stdout)
  const acPowered = /^\s*AC powered:\s*true/imu.test(stdout)
  const usbPowered = /^\s*USB powered:\s*true/imu.test(stdout)
  const wirelessPowered = /^\s*Wireless powered:\s*true/imu.test(stdout)

  const level = levelMatch ? Number(levelMatch[1]) : undefined
  // Android BatteryManager.BATTERY_STATUS_CHARGING = 2, BATTERY_STATUS_FULL = 5
  const status = statusMatch ? Number(statusMatch[1]) : undefined
  const batteryCharging = status !== undefined
    ? status === 2 || acPowered || usbPowered || wirelessPowered
    : (acPowered || usbPowered || wirelessPowered ? true : undefined)

  return {
    ...(level !== undefined && Number.isFinite(level) ? { batteryLevel: level } : {}),
    ...(batteryCharging !== undefined ? { batteryCharging } : {}),
  }
}

export function parsePackagesList(stdout: string): readonly string[] {
  const out: string[] = []
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line.startsWith('package:')) continue
    const pkg = line.slice('package:'.length).trim()
    if (pkg && PACKAGE_NAME_RE.test(pkg)) {
      out.push(pkg)
    }
  }
  return out.sort()
}

function unescapeXmlEntities(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/gu, (_, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

export function parseAndroidBounds(raw: string | undefined): AdbBounds | undefined {
  if (!raw) return undefined
  const match = BOUNDS_RE.exec(raw.trim())
  if (!match) return undefined
  const x1 = Number(match[1])
  const y1 = Number(match[2])
  const x2 = Number(match[3])
  const y2 = Number(match[4])
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
    return undefined
  }
  return {
    x: x1,
    y: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  }
}

export function extractUiHierarchyXml(raw: string): string | undefined {
  const start = raw.indexOf('<hierarchy')
  if (start < 0) return undefined
  const end = raw.lastIndexOf('</hierarchy>')
  if (end < start) return undefined
  return raw.slice(start, end + '</hierarchy>'.length)
}

/**
 * Parse Android `uiautomator dump` XML into a flat list of structured UI nodes
 * preserving tree depth and parsed `[x1,y1][x2,y2]` bounds.
 */
export function parseAndroidUiXml(rawXml: string): readonly AdbUiNode[] {
  const xml = extractUiHierarchyXml(rawXml) ?? rawXml
  const nodes: AdbUiNode[] = []
  const tokenRe = /<(\/?)node\b([^>]*?)(\/?)>/gu
  const attrRe = /([A-Za-z0-9:_-]+)="([^"]*)"/gu

  let depth = 0
  let seqIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(xml)) !== null) {
    const isClosing = match[1] === '/'
    const attrsRaw = match[2] ?? ''
    const isSelfClosing = match[3] === '/'

    if (isClosing) {
      depth = Math.max(0, depth - 1)
      continue
    }

    const attrs: Record<string, string> = {}
    let attrMatch: RegExpExecArray | null
    attrRe.lastIndex = 0
    while ((attrMatch = attrRe.exec(attrsRaw)) !== null) {
      const key = attrMatch[1]!
      const val = unescapeXmlEntities(attrMatch[2] ?? '')
      attrs[key] = val
    }

    const bounds = parseAndroidBounds(attrs.bounds)
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      nodes.push({
        index: seqIndex++,
        className: attrs.class ?? '',
        resourceId: attrs['resource-id'] ?? '',
        text: attrs.text ?? '',
        contentDesc: attrs['content-desc'] ?? '',
        packageName: attrs.package ?? '',
        clickable: attrs.clickable === 'true',
        enabled: attrs.enabled !== 'false',
        focused: attrs.focused === 'true',
        selected: attrs.selected === 'true',
        scrollable: attrs.scrollable === 'true',
        checkable: attrs.checkable === 'true',
        checked: attrs.checked === 'true',
        bounds,
        depth,
      })
    }

    if (!isSelfClosing) {
      depth += 1
    }
  }

  return nodes
}
