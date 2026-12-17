import { spawn } from 'node:child_process'
import type {
  CapabilityAccessLevel,
  MeshCapabilityDescriptor,
  MeshCapabilityHandler,
  MeshCapabilityInvokeContext,
  MeshCapabilityInvokeResult,
} from './capabilities.js'
import { emitCuaCapabilityVisualEffect } from '../pane-effects/cua-emitter.js'
import type { PaneVisualEffectEvent, PaneVisualEffectInput } from '../pane-effects/types.js'
import { CuaDesktopMediaHelper } from './cua-desktop-media.js'
import { filterDesktopCuaWindowsPayload } from './cua-window-filter.js'

export const DESKTOP_CUA_CAPABILITY_ID = 'desktop-cua' as const
const DEFAULT_CUA_TIMEOUT_MS = 15_000
const MAX_CUA_TIMEOUT_MS = 60_000
const DEFAULT_MAX_STDOUT_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024
const PROBE_CACHE_TTL_MS = 30_000
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface CuaCommandRunInput {
  readonly binary: string
  readonly argv: readonly string[]
  readonly timeoutMs: number
  readonly maxStdoutBytes: number
  readonly maxStderrBytes: number
  readonly signal?: AbortSignal
}

export interface CuaCommandRunResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly truncated: boolean
  readonly spawnErrorCode?: string
  readonly spawnErrorMessage?: string
}

export type CuaCommandRunner = (input: CuaCommandRunInput) => Promise<CuaCommandRunResult>

export interface DesktopCuaAdapterOptions {
  readonly binaryPath?: string
  readonly timeoutMs?: number
  readonly maxStdoutBytes?: number
  readonly maxStderrBytes?: number
  readonly probeCacheTtlMs?: number
  readonly runner?: CuaCommandRunner
  readonly now?: () => number
  readonly env?: NodeJS.ProcessEnv
  readonly emitVisualEffect?: ((input: PaneVisualEffectInput) => PaneVisualEffectEvent) | undefined
}

interface CuaActionSpec {
  readonly cliSubcommand: string
  readonly noJsonArg?: boolean
  readonly baseLevel: Exclude<CapabilityAccessLevel, 'disabled'>
  readonly supportsDeliveryMode?: boolean
  readonly validate: (params: Readonly<Record<string, unknown>>, isRemoteCaller: boolean) => Record<string, unknown>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (depth > 12) return true
  if (Array.isArray(value)) return value.some(item => hasForbiddenKeys(item, depth + 1))
  if (!isPlainRecord(value)) return false
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key) || hasForbiddenKeys(value[key], depth + 1)) return true
  }
  return false
}

function requirePositiveInt(params: Readonly<Record<string, unknown>>, key: string): number {
  const value = params[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Parameter "${key}" must be a positive integer`)
  }
  return value
}

function optionalPositiveInt(params: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Parameter "${key}" must be a positive integer`)
  }
  return value
}

function optionalNonNegInt(params: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Parameter "${key}" must be a non-negative integer`)
  }
  return value
}

function optionalFiniteNumber(params: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Parameter "${key}" must be a finite number`)
  }
  return value
}

function optionalSafeString(
  params: Readonly<Record<string, unknown>>,
  key: string,
  maxLen = 4096,
): string | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > maxLen) {
    throw new Error(`Parameter "${key}" must be a string (max ${maxLen} chars)`)
  }
  return value
}

function optionalStringArray(
  params: Readonly<Record<string, unknown>>,
  key: string,
  maxItems = 16,
): readonly string[] | undefined {
  const value = params[key]
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) || value.length > maxItems
    || !value.every(item => typeof item === 'string' && item.length <= 64)
  ) {
    throw new Error(`Parameter "${key}" must be an array of short strings`)
  }
  return [...value]
}

function resolveDeliveryMode(params: Readonly<Record<string, unknown>>): 'background' | 'foreground' {
  const raw = params.delivery_mode
  if (raw === undefined) return 'background'
  if (raw === 'background' || raw === 'foreground') return raw
  throw new Error('Parameter "delivery_mode" must be "background" or "foreground"')
}

function validateSessionField(params: Readonly<Record<string, unknown>>): string | undefined {
  const session = optionalSafeString(params, 'session', 128)
  if (session !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/u.test(session)) {
    throw new Error('Parameter "session" contains invalid characters')
  }
  return session
}

function validateTargetAddressing(
  params: Readonly<Record<string, unknown>>,
  options: { readonly requireTarget?: boolean; readonly allowDesktopScope?: boolean } = {},
): Record<string, unknown> {
  const scopeRaw = optionalSafeString(params, 'scope', 32)
  if (scopeRaw !== undefined && scopeRaw !== 'window' && scopeRaw !== 'desktop') {
    throw new Error('Parameter "scope" must be "window" or "desktop"')
  }
  const isDesktopScope = scopeRaw === 'desktop'
  if (isDesktopScope && !options.allowDesktopScope) {
    throw new Error('Parameter "scope" = "desktop" is not supported for this action')
  }

  const pid = isDesktopScope ? optionalPositiveInt(params, 'pid') : requirePositiveInt(params, 'pid')
  const windowId = optionalPositiveInt(params, 'window_id')
  const elementIndex = optionalNonNegInt(params, 'element_index')
  const elementToken = optionalSafeString(params, 'element_token', 256)
  const x = optionalFiniteNumber(params, 'x')
  const y = optionalFiniteNumber(params, 'y')
  const session = validateSessionField(params)
  const deliveryMode = resolveDeliveryMode(params)

  if ((x !== undefined) !== (y !== undefined)) {
    throw new Error('Parameters "x" and "y" must be provided together')
  }
  if ((elementIndex !== undefined || elementToken !== undefined) && x !== undefined) {
    throw new Error(
      'Cannot combine accessibility addressing (element_index/element_token) with pixel coordinates (x, y)',
    )
  }
  if (elementIndex !== undefined && windowId === undefined) {
    throw new Error('Parameter "window_id" is required when using "element_index"')
  }
  if (isDesktopScope && x === undefined) {
    throw new Error('Desktop-scoped actions require pixel coordinates (x, y)')
  }
  if (options.requireTarget && elementIndex === undefined && elementToken === undefined && x === undefined) {
    throw new Error('Target addressing requires either element_index/element_token or pixel coordinates (x, y)')
  }

  return {
    ...(pid !== undefined ? { pid } : {}),
    ...(windowId !== undefined ? { window_id: windowId } : {}),
    ...(elementIndex !== undefined ? { element_index: elementIndex } : {}),
    ...(elementToken !== undefined ? { element_token: elementToken } : {}),
    ...(x !== undefined && y !== undefined ? { x, y } : {}),
    ...(isDesktopScope ? { scope: 'desktop' } : {}),
    ...(session ? { session } : {}),
    delivery_mode: deliveryMode,
  }
}

const CUA_ACTION_SPECS: Readonly<Record<string, CuaActionSpec>> = {
  status: {
    cliSubcommand: 'status',
    noJsonArg: true,
    baseLevel: 'view-only',
    validate: () => ({}),
  },
  'list-apps': {
    cliSubcommand: 'list_apps',
    baseLevel: 'view-only',
    validate: params => {
      const scope = optionalSafeString(params, 'scope', 64)
      return { ...(scope ? { scope } : {}) }
    },
  },
  'list-windows': {
    cliSubcommand: 'list_windows',
    baseLevel: 'view-only',
    validate: params => {
      const pid = optionalPositiveInt(params, 'pid')
      const scope = optionalSafeString(params, 'scope', 64)
      const includeRaw = params.includeSystemWindows ?? params.include_system_windows
      if (includeRaw !== undefined && typeof includeRaw !== 'boolean') {
        throw new Error('Parameter "includeSystemWindows" must be a boolean')
      }
      return {
        ...(pid !== undefined ? { pid } : {}),
        ...(scope ? { scope } : {}),
      }
    },
  },
  snapshot: {
    cliSubcommand: 'get_window_state',
    baseLevel: 'view-only',
    validate: (params, isRemoteCaller) => {
      const pid = requirePositiveInt(params, 'pid')
      const windowId = requirePositiveInt(params, 'window_id')
      const includeScreenshot = params.include_screenshot
      if (includeScreenshot !== undefined && typeof includeScreenshot !== 'boolean') {
        throw new Error('Parameter "include_screenshot" must be a boolean')
      }
      if (params.screenshot_out_file !== undefined) {
        if (isRemoteCaller) {
          throw new Error('Remote callers cannot write screenshots to arbitrary host filesystem paths')
        }
        const outFile = optionalSafeString(params, 'screenshot_out_file', 512)
        if (!outFile || outFile.includes('..') || outFile.includes('\0')) {
          throw new Error('Invalid "screenshot_out_file" path')
        }
      }
      const session = validateSessionField(params)
      return {
        pid,
        window_id: windowId,
        ...(includeScreenshot !== undefined ? { include_screenshot: includeScreenshot } : {}),
        ...(!isRemoteCaller && typeof params.screenshot_out_file === 'string'
          ? { screenshot_out_file: params.screenshot_out_file }
          : {}),
        ...(session ? { session } : {}),
      }
    },
  },
  screenshot: {
    cliSubcommand: 'screenshot',
    baseLevel: 'view-only',
    validate: (params, isRemoteCaller) => {
      const pid = requirePositiveInt(params, 'pid')
      const windowId = requirePositiveInt(params, 'window_id')
      if (params.screenshot_out_file !== undefined && isRemoteCaller) {
        throw new Error('Remote callers cannot write screenshots to arbitrary host filesystem paths')
      }
      const session = validateSessionField(params)
      return {
        pid,
        window_id: windowId,
        ...(session ? { session } : {}),
      }
    },
  },
  'list-displays': {
    cliSubcommand: 'get_screen_size',
    baseLevel: 'view-only',
    validate: () => ({}),
  },
  'desktop-snapshot': {
    cliSubcommand: 'get_desktop_state',
    baseLevel: 'view-only',
    validate: (params, isRemoteCaller) => {
      if (params.screenshot_out_file !== undefined && isRemoteCaller) {
        throw new Error('Remote callers cannot write screenshots to arbitrary host filesystem paths')
      }
      const displayId = optionalSafeString(params, 'display_id', 64)
      const displayIndex = optionalPositiveInt(params, 'display_index')
      const maxWidth = optionalPositiveInt(params, 'max_width')
      const thumbnail = params.thumbnail
      if (thumbnail !== undefined && typeof thumbnail !== 'boolean') {
        throw new Error('Parameter "thumbnail" must be a boolean')
      }
      const session = validateSessionField(params)
      return {
        ...(displayId ? { display_id: displayId } : {}),
        ...(displayIndex !== undefined ? { display_index: displayIndex } : {}),
        ...(thumbnail !== undefined ? { thumbnail } : {}),
        ...(maxWidth !== undefined ? { max_width: maxWidth } : {}),
        ...(session ? { session } : {}),
      }
    },
  },
  'window-thumbnail': {
    cliSubcommand: 'get_window_state',
    baseLevel: 'view-only',
    validate: params => {
      const pid = requirePositiveInt(params, 'pid')
      const windowId = requirePositiveInt(params, 'window_id')
      const maxWidth = optionalPositiveInt(params, 'max_width')
      return {
        pid,
        window_id: windowId,
        ...(maxWidth !== undefined ? { max_width: maxWidth } : {}),
      }
    },
  },
  'app-icons': {
    cliSubcommand: 'list_apps',
    baseLevel: 'view-only',
    validate: params => {
      const rawApps = params.apps
      if (!Array.isArray(rawApps) || rawApps.length > 32) {
        throw new Error('Parameter "apps" must be an array of up to 32 app descriptors')
      }
      const apps = rawApps.map(item => {
        if (!isPlainRecord(item)) throw new Error('Each item in "apps" must be an object')
        const name = optionalSafeString(item, 'name', 256)
        if (!name) throw new Error('Each app item requires a non-empty "name"')
        const launchPath = optionalSafeString(item, 'launch_path', 1024) ?? optionalSafeString(item, 'launchPath', 1024)
        return { name, ...(launchPath ? { launchPath } : {}) }
      })
      return { apps }
    },
  },
  click: {
    cliSubcommand: 'click',
    baseLevel: 'interact',
    supportsDeliveryMode: true,
    validate: params => {
      const base = validateTargetAddressing(params, { requireTarget: true, allowDesktopScope: true })
      const action = optionalSafeString(params, 'action', 64)
      const count = optionalPositiveInt(params, 'count')
      const button = optionalSafeString(params, 'button', 32)
      const modifier = optionalStringArray(params, 'modifier', 8)
      return {
        ...base,
        ...(action ? { action } : {}),
        ...(count !== undefined ? { count } : {}),
        ...(button ? { button } : {}),
        ...(modifier ? { modifier } : {}),
      }
    },
  },
  'double-click': {
    cliSubcommand: 'double_click',
    baseLevel: 'interact',
    supportsDeliveryMode: true,
    validate: params => validateTargetAddressing(params, { requireTarget: true }),
  },
  'right-click': {
    cliSubcommand: 'right_click',
    baseLevel: 'interact',
    supportsDeliveryMode: true,
    validate: params => {
      const base = validateTargetAddressing(params, { requireTarget: true })
      const modifier = optionalStringArray(params, 'modifier', 8)
      return { ...base, ...(modifier ? { modifier } : {}) }
    },
  },
  scroll: {
    cliSubcommand: 'scroll',
    baseLevel: 'interact',
    supportsDeliveryMode: true,
    validate: params => {
      const direction = optionalSafeString(params, 'direction', 32)
      if (!direction || !['up', 'down', 'left', 'right'].includes(direction)) {
        throw new Error('Parameter "direction" must be one of up, down, left, right')
      }
      const pid = requirePositiveInt(params, 'pid')
      const windowId = optionalPositiveInt(params, 'window_id')
      const elementIndex = optionalNonNegInt(params, 'element_index')
      const amount = optionalFiniteNumber(params, 'amount')
      const by = optionalSafeString(params, 'by', 32)
      const x = optionalFiniteNumber(params, 'x')
      const y = optionalFiniteNumber(params, 'y')
      if ((x !== undefined) !== (y !== undefined)) {
        throw new Error('Parameters "x" and "y" must be provided together')
      }
      const session = validateSessionField(params)
      const deliveryMode = resolveDeliveryMode(params)
      return {
        pid,
        direction,
        ...(windowId !== undefined ? { window_id: windowId } : {}),
        ...(elementIndex !== undefined ? { element_index: elementIndex } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(by ? { by } : {}),
        ...(x !== undefined && y !== undefined ? { x, y } : {}),
        ...(session ? { session } : {}),
        delivery_mode: deliveryMode,
      }
    },
  },
  type: {
    cliSubcommand: 'type_text',
    baseLevel: 'interact',
    supportsDeliveryMode: true,
    validate: params => {
      const text = optionalSafeString(params, 'text', 16_384)
      if (text === undefined) {
        throw new Error('Parameter "text" is required for type action')
      }
      const base = validateTargetAddressing(params, { requireTarget: false })
      return { ...base, text }
    },
  },
  key: {
    cliSubcommand: 'press_key',
    baseLevel: 'interact',
    supportsDeliveryMode: true,
    validate: params => {
      const key = optionalSafeString(params, 'key', 64)
      if (!key) {
        throw new Error('Parameter "key" is required for key action')
      }
      const base = validateTargetAddressing(params, { requireTarget: false })
      const modifiers = optionalStringArray(params, 'modifiers', 8)
      return { ...base, key, ...(modifiers ? { modifiers } : {}) }
    },
  },
  hotkey: {
    cliSubcommand: 'hotkey',
    baseLevel: 'interact',
    supportsDeliveryMode: true,
    validate: params => {
      const keys = optionalStringArray(params, 'keys', 8)
      if (!keys || keys.length === 0) {
        throw new Error('Parameter "keys" must be a non-empty array of key names')
      }
      const base = validateTargetAddressing(params, { requireTarget: false })
      return { ...base, keys }
    },
  },
  'set-value': {
    cliSubcommand: 'set_value',
    baseLevel: 'interact',
    validate: params => {
      const pid = requirePositiveInt(params, 'pid')
      const windowId = requirePositiveInt(params, 'window_id')
      const elementIndex = optionalNonNegInt(params, 'element_index')
      if (elementIndex === undefined) {
        throw new Error('Parameter "element_index" is required for set-value action')
      }
      if (!Object.hasOwn(params, 'value')) {
        throw new Error('Parameter "value" is required for set-value action')
      }
      const val = params.value
      if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
        throw new Error('Parameter "value" must be a string, number, or boolean')
      }
      const session = validateSessionField(params)
      return {
        pid,
        window_id: windowId,
        element_index: elementIndex,
        value: val,
        ...(session ? { session } : {}),
      }
    },
  },
  'launch-app': {
    cliSubcommand: 'launch_app',
    baseLevel: 'full-control',
    validate: params => {
      const bundleId = optionalSafeString(params, 'bundle_id', 256)
      const name = optionalSafeString(params, 'name', 256)
      const pathVal = optionalSafeString(params, 'path', 512)
      if (!bundleId && !name && !pathVal) {
        throw new Error('Parameter "bundle_id", "name", or "path" is required for launch-app')
      }
      const urls = optionalStringArray(params, 'urls', 16)
      const args = optionalStringArray(params, 'args', 32)
      const createsNew = params.creates_new_application_instance
      if (createsNew !== undefined && typeof createsNew !== 'boolean') {
        throw new Error('Parameter "creates_new_application_instance" must be a boolean')
      }
      const session = validateSessionField(params)
      return {
        ...(bundleId ? { bundle_id: bundleId } : {}),
        ...(name ? { name } : {}),
        ...(pathVal ? { path: pathVal } : {}),
        ...(urls ? { urls } : {}),
        ...(args ? { args } : {}),
        ...(createsNew !== undefined ? { creates_new_application_instance: createsNew } : {}),
        ...(session ? { session } : {}),
      }
    },
  },
}

const CUA_ACTION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  list_apps: 'list-apps',
  list_windows: 'list-windows',
  list_displays: 'list-displays',
  get_desktop_state: 'desktop-snapshot',
  window_thumbnail: 'window-thumbnail',
  app_icons: 'app-icons',
  get_window_state: 'snapshot',
  double_click: 'double-click',
  right_click: 'right-click',
  type_text: 'type',
  press_key: 'key',
  set_value: 'set-value',
  launch_app: 'launch-app',
})

export const DESKTOP_CUA_ACTIONS: readonly string[] = Object.freeze([
  ...Object.keys(CUA_ACTION_SPECS),
  ...Object.keys(CUA_ACTION_ALIASES),
])

export function resolveCuaCanonicalAction(action: string): string | undefined {
  if (Object.hasOwn(CUA_ACTION_SPECS, action)) return action
  return CUA_ACTION_ALIASES[action]
}

/**
 * Safe default process runner using argv-array `spawn` with `shell: false`,
 * strict timeout termination, and bounded stdout/stderr collection.
 */
export async function defaultCuaCommandRunner(input: CuaCommandRunInput): Promise<CuaCommandRunResult> {
  return await new Promise<CuaCommandRunResult>(resolve => {
    let settled = false
    let timedOut = false
    let truncated = false
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    const finish = (result: CuaCommandRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      input.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(input.binary, [...input.argv], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      resolve({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
        spawnErrorCode: err?.code ?? 'SPAWN_FAILED',
        spawnErrorMessage: err?.message ?? String(error),
      })
      return
    }

    let killTimer: NodeJS.Timeout | undefined
    const terminateChild = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Process already exited.
        }
      }, 1_500)
      killTimer.unref?.()
    }

    const onAbort = () => {
      timedOut = true
      terminateChild()
    }
    input.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      terminateChild()
    }, input.timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer | Uint8Array) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (stdoutBytes >= input.maxStdoutBytes) {
        truncated = true
        return
      }
      const remaining = input.maxStdoutBytes - stdoutBytes
      if (buf.byteLength > remaining) {
        stdoutChunks.push(buf.subarray(0, remaining))
        stdoutBytes += remaining
        truncated = true
      } else {
        stdoutChunks.push(buf)
        stdoutBytes += buf.byteLength
      }
    })

    child.stderr?.on('data', (chunk: Buffer | Uint8Array) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (stderrBytes >= input.maxStderrBytes) {
        truncated = true
        return
      }
      const remaining = input.maxStderrBytes - stderrBytes
      if (buf.byteLength > remaining) {
        stderrChunks.push(buf.subarray(0, remaining))
        stderrBytes += remaining
        truncated = true
      } else {
        stderrChunks.push(buf)
        stderrBytes += buf.byteLength
      }
    })

    child.once('error', error => {
      const err = error as NodeJS.ErrnoException
      finish({
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated,
        spawnErrorCode: err?.code ?? 'SPAWN_ERROR',
        spawnErrorMessage: err?.message ?? String(error),
      })
    })

    child.once('close', exitCode => {
      finish({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated,
      })
    })
  })
}

function parseVersionString(output: string): string {
  const match = /\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9._-]+)?)\b/u.exec(output)
  return match?.[1] ?? '1.0.0'
}

export class DesktopCuaCapabilityAdapter implements MeshCapabilityHandler {
  readonly id = DESKTOP_CUA_CAPABILITY_ID
  private readonly binaryPath: string
  private readonly timeoutMs: number
  private readonly maxStdoutBytes: number
  private readonly maxStderrBytes: number
  private readonly probeCacheTtlMs: number
  private readonly runner: CuaCommandRunner
  private readonly now: () => number
  private readonly emitVisualEffect?: ((input: PaneVisualEffectInput) => PaneVisualEffectEvent) | undefined
  private readonly mediaHelper: CuaDesktopMediaHelper
  private cachedProbe: {
    readonly checkedAtMs: number
    readonly available: boolean
    readonly version: string
    readonly unavailableReason?: string
  } | null = null

  constructor(options: DesktopCuaAdapterOptions = {}) {
    const env = options.env ?? process.env
    this.binaryPath = (options.binaryPath ?? env.CORDISX_CUA_DRIVER_BIN ?? 'cua-driver').trim() || 'cua-driver'
    this.timeoutMs = Math.max(500, Math.min(MAX_CUA_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_CUA_TIMEOUT_MS))
    this.maxStdoutBytes = Math.max(4096, options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES)
    this.maxStderrBytes = Math.max(1024, options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES)
    this.probeCacheTtlMs = Math.max(0, options.probeCacheTtlMs ?? PROBE_CACHE_TTL_MS)
    this.runner = options.runner ?? defaultCuaCommandRunner
    this.now = options.now ?? Date.now
    this.emitVisualEffect = options.emitVisualEffect
    this.mediaHelper = new CuaDesktopMediaHelper({
      runner: this.runner,
      useNativeMacOsMedia: options.runner === undefined,
      now: this.now,
    })
  }

  invalidateProbeCache(): void {
    this.cachedProbe = null
  }

  async probeAvailability(): Promise<{
    readonly available: boolean
    readonly version: string
    readonly unavailableReason?: string
  }> {
    const nowMs = this.now()
    if (this.cachedProbe && nowMs - this.cachedProbe.checkedAtMs < this.probeCacheTtlMs) {
      return this.cachedProbe
    }
    const res = await this.runner({
      binary: this.binaryPath,
      argv: ['--version'],
      timeoutMs: Math.min(3_000, this.timeoutMs),
      maxStdoutBytes: 8_192,
      maxStderrBytes: 8_192,
    })
    const available = !res.spawnErrorCode && !res.timedOut && res.exitCode === 0
    const version = available ? parseVersionString(`${res.stdout}\n${res.stderr}`) : '0.0.0'
    const unavailableReason = available
      ? undefined
      : res.spawnErrorCode === 'ENOENT'
      ? 'cua-driver CLI not installed on this host'
      : res.timedOut
      ? 'cua-driver availability probe timed out'
      : (res.spawnErrorMessage || res.stderr.trim() || `cua-driver exited with code ${String(res.exitCode)}`)
    this.cachedProbe = {
      checkedAtMs: nowMs,
      available,
      version,
      ...(unavailableReason ? { unavailableReason } : {}),
    }
    return this.cachedProbe
  }

  async describe(): Promise<MeshCapabilityDescriptor> {
    const probe = await this.probeAvailability()
    const actionLevels: Record<string, Exclude<CapabilityAccessLevel, 'disabled'>> = {}
    for (const [name, spec] of Object.entries(CUA_ACTION_SPECS)) {
      actionLevels[name] = spec.baseLevel
    }
    for (const [alias, canonical] of Object.entries(CUA_ACTION_ALIASES)) {
      actionLevels[alias] = CUA_ACTION_SPECS[canonical]!.baseLevel
    }
    return {
      id: this.id,
      kind: 'desktop-session',
      deviceClass: 'abstract',
      carrier: 'cua-driver',
      label: 'Desktop CUA (Background GUI)',
      description: 'Background native GUI observation & automation via cua-driver without stealing focus.',
      version: probe.version,
      available: probe.available,
      ...(probe.unavailableReason ? { unavailableReason: probe.unavailableReason } : {}),
      transport: 'mesh-tunnel',
      actions: DESKTOP_CUA_ACTIONS,
      actionLevels,
      defaultAccessLevel: 'disabled',
    }
  }

  requiredAccessLevel(
    action: string,
    params: Readonly<Record<string, unknown>>,
  ): Exclude<CapabilityAccessLevel, 'disabled'> {
    const canonical = resolveCuaCanonicalAction(action)
    if (!canonical) return 'full-control'
    const spec = CUA_ACTION_SPECS[canonical]!
    // Escalating to foreground delivery steals host focus and therefore requires full-control!
    if (spec.supportsDeliveryMode && params.delivery_mode === 'foreground') {
      return 'full-control'
    }
    return spec.baseLevel
  }

  async invoke(context: MeshCapabilityInvokeContext): Promise<MeshCapabilityInvokeResult> {
    const canonical = resolveCuaCanonicalAction(context.action)
    if (!canonical) {
      return {
        ok: false,
        errorCode: 'INVALID_ACTION',
        errorMessage: `Unsupported desktop-cua action "${context.action}"`,
      }
    }
    if (hasForbiddenKeys(context.params)) {
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        errorMessage: 'Parameters contain forbidden property keys',
      }
    }

    const spec = CUA_ACTION_SPECS[canonical]!
    let sanitizedParams: Record<string, unknown>
    try {
      sanitizedParams = spec.validate(context.params, context.isRemoteCaller)
    } catch (error) {
      return {
        ok: false,
        errorCode: 'INVALID_PARAMS',
        errorMessage: error instanceof Error ? error.message : String(error),
      }
    }

    const startedAt = this.now()

    if (canonical === 'list-displays') {
      const displays = await this.mediaHelper.listDisplays(async signal => {
        const res = await this.runner({
          binary: this.binaryPath,
          argv: ['get_screen_size', '{}'],
          timeoutMs: Math.min(3_000, this.timeoutMs),
          maxStdoutBytes: 32_768,
          maxStderrBytes: 8_192,
          ...(signal ? { signal } : {}),
        })
        if (res.spawnErrorCode || res.timedOut || res.exitCode !== 0) return undefined
        try {
          return JSON.parse(res.stdout)
        } catch {
          return undefined
        }
      }, context.signal)
      return { ok: true, data: { displays }, durationMs: Math.max(0, this.now() - startedAt) }
    }

    if (canonical === 'window-thumbnail') {
      const windowId = sanitizedParams.window_id as number
      const maxWidth = (sanitizedParams.max_width as number | undefined) ?? 320
      const thumbnailDataUrl = await this.mediaHelper.captureWindowThumbnail(windowId, maxWidth, context.signal)
      return {
        ok: true,
        data: { ...(thumbnailDataUrl ? { thumbnailDataUrl } : {}) },
        durationMs: Math.max(0, this.now() - startedAt),
      }
    }

    if (canonical === 'app-icons') {
      const apps = sanitizedParams.apps as readonly { readonly name: string; readonly launchPath?: string }[]
      const icons = await this.mediaHelper.resolveAppIcons(apps, context.signal)
      return { ok: true, data: { icons }, durationMs: Math.max(0, this.now() - startedAt) }
    }

    if (canonical === 'desktop-snapshot') {
      const displayId = sanitizedParams.display_id as string | undefined
      const displayIndex = sanitizedParams.display_index as number | undefined
      const isThumbnail = sanitizedParams.thumbnail === true
      const maxWidth = sanitizedParams.max_width as number | undefined
      const wantsNativeCapture = isThumbnail || (displayIndex !== undefined && displayIndex > 1)
      if (wantsNativeCapture) {
        const dataUrl = await this.mediaHelper.captureDisplayJpeg(
          { displayId, displayIndex, maxWidth: maxWidth ?? (isThumbnail ? 320 : undefined), useCache: isThumbnail },
          context.signal,
        )
        if (dataUrl) {
          return {
            ok: true,
            data: { screenshotDataUrl: dataUrl, display_id: displayId ?? String(displayIndex ?? 1) },
            durationMs: Math.max(0, this.now() - startedAt),
          }
        }
        if (isThumbnail) {
          return { ok: true, data: {}, durationMs: Math.max(0, this.now() - startedAt) }
        }
      }
      const driverParams = sanitizedParams.session ? { session: sanitizedParams.session } : {}
      sanitizedParams = driverParams
    }

    // Strict argv-array invocation (never shell interpolation).
    const argv: readonly string[] = spec.noJsonArg
      ? [spec.cliSubcommand]
      : [spec.cliSubcommand, JSON.stringify(sanitizedParams)]

    const runResult = await this.runner({
      binary: this.binaryPath,
      argv,
      timeoutMs: this.timeoutMs,
      maxStdoutBytes: this.maxStdoutBytes,
      maxStderrBytes: this.maxStderrBytes,
      ...(context.signal ? { signal: context.signal } : {}),
    })
    const durationMs = Math.max(0, this.now() - startedAt)

    if (runResult.spawnErrorCode) {
      return {
        ok: false,
        errorCode: runResult.spawnErrorCode === 'ENOENT' ? 'CAPABILITY_UNAVAILABLE' : 'CUA_SPAWN_ERROR',
        errorMessage: runResult.spawnErrorMessage ?? `Failed to launch ${this.binaryPath}`,
        durationMs,
      }
    }
    if (runResult.timedOut) {
      return {
        ok: false,
        errorCode: 'CUA_TIMEOUT',
        errorMessage: `cua-driver ${spec.cliSubcommand} timed out after ${this.timeoutMs}ms`,
        durationMs,
      }
    }
    if (runResult.exitCode !== 0) {
      const detail = runResult.stderr.trim() || runResult.stdout.trim() || `exit code ${String(runResult.exitCode)}`
      return {
        ok: false,
        errorCode: 'CUA_EXECUTION_FAILED',
        errorMessage: detail.slice(0, 1024),
        durationMs,
      }
    }

    const trimmed = runResult.stdout.trim()
    let parsed: unknown = trimmed
    if (trimmed.length > 0 && !runResult.truncated) {
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        parsed = { text: trimmed }
      }
    } else if (runResult.truncated) {
      parsed = { text: trimmed, truncated: true }
    } else {
      parsed = { ok: true }
    }

    if (canonical === 'list-windows') {
      const includeSystemWindows = context.params.includeSystemWindows === true
        || context.params.include_system_windows === true
      parsed = filterDesktopCuaWindowsPayload(parsed, { includeSystemWindows })
    }

    emitCuaCapabilityVisualEffect({
      nodeId: context.targetNodeId,
      canonicalAction: canonical,
      params: {
        ...sanitizedParams,
        ...(context.params._actor === 'user' ? { _actor: 'user' } : {}),
      },
      resultData: parsed,
      actor: context.params._actor === 'user' ? 'user' : 'ai',
      ...(this.emitVisualEffect ? { emit: this.emitVisualEffect } : {}),
    })

    return {
      ok: true,
      data: parsed,
      durationMs,
    }
  }
}

export function createDesktopCuaCapabilityAdapter(
  options: DesktopCuaAdapterOptions = {},
): DesktopCuaCapabilityAdapter {
  return new DesktopCuaCapabilityAdapter(options)
}
