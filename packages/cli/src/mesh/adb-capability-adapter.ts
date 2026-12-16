import {
  type AdbDeviceInfoResult,
  type AdbDeviceSummary,
  encodeAndroidShellInputText,
  isAsciiInputText,
  parseAdbDevicesOutput,
  parseAdbVersionOutput,
  parseAndroidUiXml,
  parseDumpsysBattery,
  parsePackagesList,
  parsePngDimensions,
  parseWmSizeOutput,
  toAdbEndpointId,
  validateAdbCoordinate,
  validateAdbDurationMs,
  validateAdbHostPort,
  validateAdbInputText,
  validateAdbKeyevent,
  validateAdbSerial,
  validateAdbUrl,
  validateAndroidActivity,
  validateAndroidPackageName,
} from './adb-parsers.js'
import {
  type AdbCommandRunner,
  type AdbCommandRunResult,
  defaultAdbCommandRunner,
  resolveAdbBinaryCandidates,
} from './adb-runner.js'
import {
  type CapabilityAccessLevel,
  type MeshCapabilityDescriptor,
  type MeshCapabilityHandler,
  type MeshCapabilityInvokeContext,
  type MeshCapabilityInvokeResult,
  type MeshDeviceEndpointRegistration,
  registerMeshDeviceEndpoint,
  unregisterMeshDeviceEndpoint,
} from './capabilities.js'
import { emitRemoteMeshCapabilityVisualEffect } from '../pane-effects/cua-emitter.js'
import { isValidMeshNodeId } from './protocol-v1.js'

export {
  type AdbCommandRunInput,
  type AdbCommandRunner,
  type AdbCommandRunResult,
  defaultAdbCommandRunner,
  resolveAdbBinaryCandidates,
} from './adb-runner.js'

export const MOBILE_ADB_CAPABILITY_ID = 'mobile-adb' as const
const DEFAULT_ADB_TIMEOUT_MS = 15_000
const MAX_ADB_TIMEOUT_MS = 60_000
const DEFAULT_MAX_STDOUT_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024
const PROBE_CACHE_TTL_MS = 30_000
const DISCOVERY_CACHE_TTL_MS = 5_000
const REMOTE_TEMP_UI_XML = '/sdcard/.cx-ui.xml'
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface MobileAdbAdapterOptions {
  readonly binaryPath?: string
  readonly timeoutMs?: number
  readonly maxStdoutBytes?: number
  readonly maxStderrBytes?: number
  readonly probeCacheTtlMs?: number
  readonly discoveryCacheTtlMs?: number
  readonly runner?: AdbCommandRunner
  readonly now?: () => number
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
  readonly fileExists?: (filePath: string) => boolean
  readonly getParentNodeId?: () => string | undefined
  readonly registerEndpoint?: (endpoint: MeshDeviceEndpointRegistration) => (() => void) | void
  readonly unregisterEndpoint?: (endpointId: string) => boolean | void
  readonly disableEndpointProjection?: boolean
}

const ADB_ACTION_LEVELS: Readonly<Record<string, Exclude<CapabilityAccessLevel, 'disabled'>>> = Object.freeze({
  'list-devices': 'view-only',
  'device-info': 'view-only',
  screenshot: 'view-only',
  'list-packages': 'view-only',
  'dump-ui': 'comment-inspect',
  tap: 'interact',
  'long-press': 'interact',
  swipe: 'interact',
  'input-text': 'interact',
  keyevent: 'interact',
  'launch-app': 'full-control',
  'open-url': 'full-control',
  'connect-wireless': 'full-control',
  'disconnect-wireless': 'full-control',
})

const ADB_ACTION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  list_devices: 'list-devices',
  device_info: 'device-info',
  list_packages: 'list-packages',
  dump_ui: 'dump-ui',
  long_press: 'long-press',
  input_text: 'input-text',
  launch_app: 'launch-app',
  open_url: 'open-url',
  connect_wireless: 'connect-wireless',
  disconnect_wireless: 'disconnect-wireless',
})

export const MOBILE_ADB_ACTIONS: readonly string[] = Object.freeze([
  ...Object.keys(ADB_ACTION_LEVELS),
  ...Object.keys(ADB_ACTION_ALIASES),
])

export function resolveAdbCanonicalAction(action: string): string | undefined {
  if (Object.hasOwn(ADB_ACTION_LEVELS, action)) return action
  return ADB_ACTION_ALIASES[action]
}

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (depth > 12) return true
  if (Array.isArray(value)) return value.some(item => hasForbiddenKeys(item, depth + 1))
  if (value === null || typeof value !== 'object') return false
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key) || hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) {
      return true
    }
  }
  return false
}

export class MobileAdbCapabilityAdapter implements MeshCapabilityHandler {
  readonly id = MOBILE_ADB_CAPABILITY_ID
  private readonly explicitBinaryPath?: string | undefined
  private readonly env: NodeJS.ProcessEnv
  private readonly homeDir?: string | undefined
  private readonly fileExists?: ((filePath: string) => boolean) | undefined
  private readonly timeoutMs: number
  private readonly maxStdoutBytes: number
  private readonly maxStderrBytes: number
  private readonly probeCacheTtlMs: number
  private readonly discoveryCacheTtlMs: number
  private readonly runner: AdbCommandRunner
  private readonly now: () => number
  private readonly getParentNodeId?: (() => string | undefined) | undefined
  private readonly registerEndpointFn: (endpoint: MeshDeviceEndpointRegistration) => (() => void) | void
  private readonly unregisterEndpointFn: (endpointId: string) => boolean | void
  private readonly disableEndpointProjection: boolean

  private resolvedBinary: string | undefined
  private cachedProbe: {
    readonly checkedAtMs: number
    readonly available: boolean
    readonly version: string
    readonly binary: string
    readonly unavailableReason?: string | undefined
  } | null = null
  private lastDiscoveryAtMs = 0
  private lastDiscoveredDevices: readonly AdbDeviceSummary[] = []
  private readonly projectedEndpointIds = new Set<string>()
  private readonly cachedDeviceMeta = new Map<string, {
    readonly androidVersion?: string | undefined
    readonly sdkInt?: number | undefined
    readonly resolution?: string | undefined
    readonly width?: number | undefined
    readonly height?: number | undefined
  }>()

  constructor(options: MobileAdbAdapterOptions = {}) {
    this.explicitBinaryPath = options.binaryPath
    this.env = options.env ?? process.env
    this.homeDir = options.homeDir
    this.fileExists = options.fileExists
    this.timeoutMs = Math.max(500, Math.min(MAX_ADB_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_ADB_TIMEOUT_MS))
    this.maxStdoutBytes = Math.max(4096, options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES)
    this.maxStderrBytes = Math.max(1024, options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES)
    this.probeCacheTtlMs = Math.max(0, options.probeCacheTtlMs ?? PROBE_CACHE_TTL_MS)
    this.discoveryCacheTtlMs = Math.max(0, options.discoveryCacheTtlMs ?? DISCOVERY_CACHE_TTL_MS)
    this.runner = options.runner ?? defaultAdbCommandRunner
    this.now = options.now ?? Date.now
    this.getParentNodeId = options.getParentNodeId
    this.registerEndpointFn = options.registerEndpoint ?? registerMeshDeviceEndpoint
    this.unregisterEndpointFn = options.unregisterEndpoint ?? unregisterMeshDeviceEndpoint
    this.disableEndpointProjection = options.disableEndpointProjection ?? false
  }

  invalidateProbeCache(): void {
    this.cachedProbe = null
    this.resolvedBinary = undefined
  }

  private async runAdb(
    argv: readonly string[],
    options: { readonly binary?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<AdbCommandRunResult> {
    const binary = options.binary ?? this.resolvedBinary ?? (await this.probeAvailability()).binary
    return await this.runner({
      binary,
      argv,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      maxStdoutBytes: this.maxStdoutBytes,
      maxStderrBytes: this.maxStderrBytes,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  }

  async probeAvailability(): Promise<{
    readonly available: boolean
    readonly version: string
    readonly binary: string
    readonly unavailableReason?: string | undefined
  }> {
    const nowMs = this.now()
    if (this.cachedProbe && nowMs - this.cachedProbe.checkedAtMs < this.probeCacheTtlMs) {
      return this.cachedProbe
    }

    const candidates = resolveAdbBinaryCandidates({
      binaryPath: this.explicitBinaryPath,
      env: this.env,
      homeDir: this.homeDir,
      fileExists: this.fileExists,
    })

    let lastFailure: AdbCommandRunResult | undefined
    let lastBinary = candidates[0] ?? 'adb'

    for (const candidate of candidates) {
      lastBinary = candidate
      const res = await this.runner({
        binary: candidate,
        argv: ['version'],
        timeoutMs: Math.min(3_000, this.timeoutMs),
        maxStdoutBytes: 8_192,
        maxStderrBytes: 8_192,
      })
      if (!res.spawnErrorCode && !res.timedOut && res.exitCode === 0) {
        const version = parseAdbVersionOutput(`${res.stdout}\n${res.stderr}`)
        this.resolvedBinary = candidate
        this.cachedProbe = { checkedAtMs: nowMs, available: true, version, binary: candidate }
        return this.cachedProbe
      }
      lastFailure = res
      if (res.spawnErrorCode !== 'ENOENT') break
    }

    const unavailableReason = lastFailure?.spawnErrorCode === 'ENOENT'
      ? 'adb CLI not installed on this host'
      : lastFailure?.timedOut
      ? 'adb availability probe timed out'
      : (lastFailure?.spawnErrorMessage
        || lastFailure?.stderr.trim()
        || `adb exited with code ${String(lastFailure?.exitCode ?? 'unknown')}`)

    this.cachedProbe = {
      checkedAtMs: nowMs,
      available: false,
      version: '0.0.0',
      binary: lastBinary,
      unavailableReason,
    }
    return this.cachedProbe
  }

  syncDeviceEndpoints(devices: readonly AdbDeviceSummary[]): void {
    if (this.disableEndpointProjection) return
    const rawParent = this.getParentNodeId?.()
    const parentNodeId = rawParent && isValidMeshNodeId(rawParent) ? rawParent : undefined
    const activeIds = new Set<string>()

    for (const dev of devices) {
      if (dev.state !== 'device') continue
      const endpointId = toAdbEndpointId(dev.serial)
      activeIds.add(endpointId)
      const cachedMeta = this.cachedDeviceMeta.get(dev.serial)
      this.registerEndpointFn({
        id: endpointId,
        displayName: dev.displayName,
        kind: 'mobile',
        deviceClass: 'physical',
        carrier: dev.carrier,
        ...(parentNodeId ? { parentNodeId } : {}),
        capabilityId: MOBILE_ADB_CAPABILITY_ID,
        health: 'healthy',
        metadata: {
          model: dev.model ?? dev.device ?? dev.serial,
          serial: dev.serial,
          ...(dev.device ? { device: dev.device } : {}),
          ...(dev.transportId ? { transportId: dev.transportId } : {}),
          ...(cachedMeta?.androidVersion ? { androidVersion: cachedMeta.androidVersion } : {}),
          ...(cachedMeta?.sdkInt !== undefined ? { sdkInt: cachedMeta.sdkInt } : {}),
          ...(cachedMeta?.resolution ? { resolution: cachedMeta.resolution } : {}),
          connection: dev.carrier === 'adb' ? 'wireless' : 'usb',
        },
      })
      this.projectedEndpointIds.add(endpointId)
    }

    for (const existingId of [...this.projectedEndpointIds]) {
      if (!activeIds.has(existingId)) {
        this.unregisterEndpointFn(existingId)
        this.projectedEndpointIds.delete(existingId)
      }
    }
  }

  clearProjectedEndpoints(): void {
    for (const endpointId of [...this.projectedEndpointIds]) {
      this.unregisterEndpointFn(endpointId)
      this.projectedEndpointIds.delete(endpointId)
    }
  }

  async refreshDeviceEndpoints(options: { readonly force?: boolean; readonly signal?: AbortSignal } = {}): Promise<
    readonly AdbDeviceSummary[]
  > {
    const probe = await this.probeAvailability()
    if (!probe.available) {
      this.clearProjectedEndpoints()
      this.lastDiscoveredDevices = []
      return []
    }
    const nowMs = this.now()
    if (!options.force && this.lastDiscoveryAtMs > 0 && nowMs - this.lastDiscoveryAtMs < this.discoveryCacheTtlMs) {
      this.syncDeviceEndpoints(this.lastDiscoveredDevices)
      return this.lastDiscoveredDevices
    }
    const res = await this.runAdb(['devices', '-l'], {
      binary: probe.binary,
      timeoutMs: Math.min(5_000, this.timeoutMs),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (res.spawnErrorCode || res.timedOut || res.exitCode !== 0) {
      return this.lastDiscoveredDevices
    }
    const devices = parseAdbDevicesOutput(res.stdout)
    this.lastDiscoveredDevices = devices
    this.lastDiscoveryAtMs = nowMs
    this.syncDeviceEndpoints(devices)
    return devices
  }

  async describe(): Promise<MeshCapabilityDescriptor> {
    const probe = await this.probeAvailability()
    if (probe.available && !this.disableEndpointProjection) {
      await this.refreshDeviceEndpoints().catch(() => undefined)
    }
    const actionLevels: Record<string, Exclude<CapabilityAccessLevel, 'disabled'>> = { ...ADB_ACTION_LEVELS }
    for (const [alias, canonical] of Object.entries(ADB_ACTION_ALIASES)) {
      actionLevels[alias] = ADB_ACTION_LEVELS[canonical]!
    }
    return {
      id: this.id,
      kind: 'mobile',
      deviceClass: 'physical',
      carrier: 'adb',
      label: 'Android Mobile (ADB)',
      description: 'Inspect, review-annotate, and lightly control USB or wireless Android devices via ADB.',
      version: probe.version,
      available: probe.available,
      ...(probe.unavailableReason ? { unavailableReason: probe.unavailableReason } : {}),
      transport: 'mesh-tunnel',
      actions: MOBILE_ADB_ACTIONS,
      actionLevels,
      defaultAccessLevel: 'disabled',
    }
  }

  requiredAccessLevel(action: string): Exclude<CapabilityAccessLevel, 'disabled'> {
    const canonical = resolveAdbCanonicalAction(action)
    if (!canonical) return 'full-control'
    return ADB_ACTION_LEVELS[canonical] ?? 'full-control'
  }

  private mapRunFailure(
    res: AdbCommandRunResult,
    action: string,
    durationMs: number,
  ): MeshCapabilityInvokeResult | undefined {
    if (res.spawnErrorCode) {
      return {
        ok: false,
        errorCode: res.spawnErrorCode === 'ENOENT' ? 'CAPABILITY_UNAVAILABLE' : 'ADB_SPAWN_ERROR',
        errorMessage: res.spawnErrorMessage ?? 'Failed to launch adb binary',
        durationMs,
      }
    }
    if (res.timedOut) {
      return {
        ok: false,
        errorCode: 'ADB_TIMEOUT',
        errorMessage: `adb ${action} timed out after ${this.timeoutMs}ms`,
        durationMs,
      }
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${String(res.exitCode)}`
      return {
        ok: false,
        errorCode: 'ADB_EXECUTION_FAILED',
        errorMessage: detail.slice(0, 1024),
        durationMs,
      }
    }
    return undefined
  }

  private async handleDeviceInfo(serial: string, signal?: AbortSignal): Promise<AdbDeviceInfoResult> {
    const opts = signal ? { signal } : {}
    const [modelRes, releaseRes, sdkRes, wmRes, batteryRes] = await Promise.all([
      this.runAdb(['-s', serial, 'shell', 'getprop', 'ro.product.model'], opts),
      this.runAdb(['-s', serial, 'shell', 'getprop', 'ro.build.version.release'], opts),
      this.runAdb(['-s', serial, 'shell', 'getprop', 'ro.build.version.sdk'], opts),
      this.runAdb(['-s', serial, 'shell', 'wm', 'size'], opts),
      this.runAdb(['-s', serial, 'shell', 'dumpsys', 'battery'], opts),
    ])

    const model = modelRes.exitCode === 0 ? modelRes.stdout.trim() || undefined : undefined
    const androidVersion = releaseRes.exitCode === 0 ? releaseRes.stdout.trim() || undefined : undefined
    const sdkParsed = sdkRes.exitCode === 0 ? Number.parseInt(sdkRes.stdout.trim(), 10) : Number.NaN
    const sdkInt = Number.isSafeInteger(sdkParsed) && sdkParsed > 0 ? sdkParsed : undefined
    const size = wmRes.exitCode === 0 ? parseWmSizeOutput(wmRes.stdout) : {}
    const battery = batteryRes.exitCode === 0 ? parseDumpsysBattery(batteryRes.stdout) : {}

    this.cachedDeviceMeta.set(serial, {
      androidVersion,
      sdkInt,
      resolution: size.resolution,
      width: size.width,
      height: size.height,
    })

    return {
      serial,
      ...(model ? { model } : {}),
      ...(androidVersion ? { androidVersion } : {}),
      ...(sdkInt !== undefined ? { sdkInt } : {}),
      ...(size.resolution ? { resolution: size.resolution } : {}),
      ...(size.width !== undefined ? { width: size.width } : {}),
      ...(size.height !== undefined ? { height: size.height } : {}),
      ...(battery.batteryLevel !== undefined ? { batteryLevel: battery.batteryLevel } : {}),
      ...(battery.batteryCharging !== undefined ? { batteryCharging: battery.batteryCharging } : {}),
    }
  }

  private async handleDumpUi(
    serial: string,
    startedAt: number,
    signal?: AbortSignal,
  ): Promise<MeshCapabilityInvokeResult> {
    const opts = signal ? { signal } : {}
    const ttyRes = await this.runAdb(['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], opts)
    let rawXml = ttyRes.exitCode === 0 && ttyRes.stdout.includes('<hierarchy') ? ttyRes.stdout : ''

    if (!rawXml) {
      try {
        const dumpRes = await this.runAdb(['-s', serial, 'shell', 'uiautomator', 'dump', REMOTE_TEMP_UI_XML], opts)
        const dumpFail = this.mapRunFailure(dumpRes, 'dump-ui', Math.max(0, this.now() - startedAt))
        if (dumpFail) return dumpFail

        const catRes = await this.runAdb(['-s', serial, 'exec-out', 'cat', REMOTE_TEMP_UI_XML], opts)
        const catFail = this.mapRunFailure(catRes, 'dump-ui', Math.max(0, this.now() - startedAt))
        if (catFail) return catFail
        rawXml = catRes.stdout
      } finally {
        await this.runAdb(['-s', serial, 'shell', 'rm', '-f', REMOTE_TEMP_UI_XML], { timeoutMs: 3_000 })
          .catch(() => undefined)
      }
    }

    const nodes = parseAndroidUiXml(rawXml)
    return {
      ok: true,
      data: { serial, nodes, xml: rawXml, capturedAtMs: this.now() },
      durationMs: Math.max(0, this.now() - startedAt),
    }
  }

  async invoke(context: MeshCapabilityInvokeContext): Promise<MeshCapabilityInvokeResult> {
    const canonical = resolveAdbCanonicalAction(context.action)
    if (!canonical) {
      return {
        ok: false,
        errorCode: 'INVALID_ACTION',
        errorMessage: `Unsupported mobile-adb action "${context.action}"`,
      }
    }
    if (hasForbiddenKeys(context.params)) {
      return { ok: false, errorCode: 'INVALID_PARAMS', errorMessage: 'Parameters contain forbidden property keys' }
    }

    const startedAt = this.now()
    const params = context.params
    const signal = context.signal
    const runOpts = signal ? { signal } : {}

    try {
      switch (canonical) {
        case 'list-devices': {
          const res = await this.runAdb(['devices', '-l'], runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          const devices = parseAdbDevicesOutput(res.stdout)
          this.lastDiscoveredDevices = devices
          this.lastDiscoveryAtMs = this.now()
          this.syncDeviceEndpoints(devices)
          const enriched = devices.map(dev => {
            const meta = this.cachedDeviceMeta.get(dev.serial)
            return {
              ...dev,
              ...(meta?.androidVersion ? { androidVersion: meta.androidVersion } : {}),
              ...(meta?.sdkInt !== undefined ? { sdkInt: meta.sdkInt } : {}),
              ...(meta?.resolution ? { resolution: meta.resolution } : {}),
              ...(meta?.width !== undefined ? { width: meta.width } : {}),
              ...(meta?.height !== undefined ? { height: meta.height } : {}),
            }
          })
          return { ok: true, data: { devices: enriched }, durationMs: Math.max(0, this.now() - startedAt) }
        }

        case 'device-info': {
          const serial = validateAdbSerial(params.serial)
          const info = await this.handleDeviceInfo(serial, signal)
          return { ok: true, data: info, durationMs: Math.max(0, this.now() - startedAt) }
        }

        case 'screenshot': {
          const serial = validateAdbSerial(params.serial)
          const res = await this.runAdb(['-s', serial, 'exec-out', 'screencap', '-p'], runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          const pngBuffer = res.stdoutBuffer ?? Buffer.from(res.stdout, 'binary')
          if (pngBuffer.byteLength === 0) {
            return {
              ok: false,
              errorCode: 'ADB_EMPTY_SCREENSHOT',
              errorMessage: 'adb screencap returned an empty image buffer',
              durationMs: Math.max(0, this.now() - startedAt),
            }
          }
          const dims = parsePngDimensions(pngBuffer)
          const base64 = pngBuffer.toString('base64')
          return {
            ok: true,
            data: {
              serial,
              mimeType: 'image/png',
              base64,
              dataUrl: `data:image/png;base64,${base64}`,
              ...(dims ? { width: dims.width, height: dims.height } : {}),
              capturedAtMs: this.now(),
            },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }

        case 'list-packages': {
          const serial = validateAdbSerial(params.serial)
          const argv = params.thirdPartyOnly === true
            ? ['-s', serial, 'shell', 'pm', 'list', 'packages', '-3']
            : ['-s', serial, 'shell', 'pm', 'list', 'packages']
          const res = await this.runAdb(argv, runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          return {
            ok: true,
            data: { serial, packages: parsePackagesList(res.stdout) },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }

        case 'dump-ui':
          return await this.handleDumpUi(validateAdbSerial(params.serial), startedAt, signal)

        case 'tap': {
          const serial = validateAdbSerial(params.serial)
          const x = validateAdbCoordinate(params.x, 'x')
          const y = validateAdbCoordinate(params.y, 'y')
          const res = await this.runAdb(['-s', serial, 'shell', 'input', 'tap', String(x), String(y)], runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          this.emitAdbEffect(context.targetNodeId, serial, canonical, { serial, x, y }, params._actor)
          return { ok: true, data: { serial, x, y, ok: true }, durationMs: Math.max(0, this.now() - startedAt) }
        }

        case 'long-press': {
          const serial = validateAdbSerial(params.serial)
          const x = validateAdbCoordinate(params.x, 'x')
          const y = validateAdbCoordinate(params.y, 'y')
          const durationMs = validateAdbDurationMs(params.durationMs, 650)
          const res = await this.runAdb(
            ['-s', serial, 'shell', 'input', 'swipe', String(x), String(y), String(x), String(y), String(durationMs)],
            runOpts,
          )
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          this.emitAdbEffect(context.targetNodeId, serial, canonical, { serial, x, y }, params._actor)
          return {
            ok: true,
            data: { serial, x, y, durationMs, ok: true },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }

        case 'swipe': {
          const serial = validateAdbSerial(params.serial)
          const x1 = validateAdbCoordinate(params.x1, 'x1')
          const y1 = validateAdbCoordinate(params.y1, 'y1')
          const x2 = validateAdbCoordinate(params.x2, 'x2')
          const y2 = validateAdbCoordinate(params.y2, 'y2')
          const durationMs = validateAdbDurationMs(params.durationMs, 300)
          const res = await this.runAdb(
            [
              '-s',
              serial,
              'shell',
              'input',
              'swipe',
              String(x1),
              String(y1),
              String(x2),
              String(y2),
              String(durationMs),
            ],
            runOpts,
          )
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          this.emitAdbEffect(context.targetNodeId, serial, canonical, { serial, x1, y1, x2, y2 }, params._actor)
          return {
            ok: true,
            data: { serial, x1, y1, x2, y2, durationMs, ok: true },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }

        case 'input-text': {
          const serial = validateAdbSerial(params.serial)
          const text = validateAdbInputText(params.text)
          const ascii = isAsciiInputText(text)
          const argv = ascii
            ? ['-s', serial, 'shell', 'input', 'text', encodeAndroidShellInputText(text)]
            : [
              '-s',
              serial,
              'shell',
              'am',
              'broadcast',
              '-a',
              'ADB_INPUT_B64',
              '--es',
              'msg',
              Buffer.from(text, 'utf8').toString('base64'),
            ]
          const res = await this.runAdb(argv, runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          this.emitAdbEffect(context.targetNodeId, serial, canonical, { serial, text }, params._actor)
          return {
            ok: true,
            data: { serial, length: text.length, encoding: ascii ? 'ascii' : 'adb-input-b64', ok: true },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }

        case 'keyevent': {
          const serial = validateAdbSerial(params.serial)
          const key = validateAdbKeyevent(params.key ?? params.keyevent)
          const keycode = `KEYCODE_${key}`
          const res = await this.runAdb(['-s', serial, 'shell', 'input', 'keyevent', keycode], runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          this.emitAdbEffect(context.targetNodeId, serial, canonical, { serial, key }, params._actor)
          return { ok: true, data: { serial, key, keycode, ok: true }, durationMs: Math.max(0, this.now() - startedAt) }
        }

        case 'launch-app': {
          const serial = validateAdbSerial(params.serial)
          const packageName = validateAndroidPackageName(params.packageName ?? params.package)
          const activity = validateAndroidActivity(params.activity)
          const argv = activity
            ? ['-s', serial, 'shell', 'am', 'start', '-n', `${packageName}/${activity}`]
            : ['-s', serial, 'shell', 'monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1']
          const res = await this.runAdb(argv, runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          return {
            ok: true,
            data: { serial, packageName, ...(activity ? { activity } : {}), ok: true },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }

        case 'open-url': {
          const serial = validateAdbSerial(params.serial)
          const url = validateAdbUrl(params.url)
          const res = await this.runAdb(
            ['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url],
            runOpts,
          )
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          return { ok: true, data: { serial, url, ok: true }, durationMs: Math.max(0, this.now() - startedAt) }
        }

        case 'connect-wireless': {
          const hostPort = validateAdbHostPort(params.hostPort ?? params.address)
          const res = await this.runAdb(['connect', hostPort], runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          const output = res.stdout.trim()
          if (!/connected to|already connected to/iu.test(output)) {
            return {
              ok: false,
              errorCode: 'ADB_CONNECT_FAILED',
              errorMessage: output || `Failed to connect to ${hostPort}`,
              durationMs: Math.max(0, this.now() - startedAt),
            }
          }
          await this.refreshDeviceEndpoints({ force: true, ...runOpts }).catch(() => undefined)
          return {
            ok: true,
            data: { hostPort, message: output, connected: true },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }

        case 'disconnect-wireless': {
          const hostPort = validateAdbHostPort(params.hostPort ?? params.address)
          const res = await this.runAdb(['disconnect', hostPort], runOpts)
          const fail = this.mapRunFailure(res, canonical, Math.max(0, this.now() - startedAt))
          if (fail) return fail
          await this.refreshDeviceEndpoints({ force: true, ...runOpts }).catch(() => undefined)
          return {
            ok: true,
            data: { hostPort, message: res.stdout.trim(), disconnected: true },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }

        default:
          return {
            ok: false,
            errorCode: 'INVALID_ACTION',
            errorMessage: `Unsupported mobile-adb action "${context.action}"`,
          }
      }
    } catch (error) {
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        errorMessage: error instanceof Error ? error.message : String(error),
        durationMs: Math.max(0, this.now() - startedAt),
      }
    }
  }
  private emitAdbEffect(
    nodeId: string,
    serial: string,
    action: string,
    params: Readonly<Record<string, unknown>>,
    actorHint: unknown,
  ): void {
    const resMatch = /^(\d+)x(\d+)$/u.exec(this.cachedDeviceMeta.get(serial)?.resolution ?? '')
    const viewportWidth = resMatch ? Number.parseInt(resMatch[1]!, 10) : undefined
    const viewportHeight = resMatch ? Number.parseInt(resMatch[2]!, 10) : undefined
    emitRemoteMeshCapabilityVisualEffect({
      nodeId,
      capabilityId: MOBILE_ADB_CAPABILITY_ID,
      action,
      params: {
        ...params,
        ...(viewportWidth ? { viewportWidth } : {}),
        ...(viewportHeight ? { viewportHeight } : {}),
      },
      actor: actorHint === 'user' ? 'user' : 'ai',
    })
  }
}

export function createMobileAdbCapabilityAdapter(
  options: MobileAdbAdapterOptions = {},
): MobileAdbCapabilityAdapter {
  return new MobileAdbCapabilityAdapter(options)
}
