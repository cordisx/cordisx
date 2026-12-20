import { stat } from 'node:fs/promises'
import path from 'node:path'
import { bindDiagnostic } from '../diagnostics/context.js'

export const DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS = 15_000
export const DEFAULT_SERVICE_OWNER_WATCHDOG_MISS_THRESHOLD = 2

export type ServiceOwnerWatchdogTargetLabel = 'home' | 'entry'

export interface ServiceOwnerWatchdogTarget {
  readonly label: ServiceOwnerWatchdogTargetLabel
  readonly path: string
}

export interface ServiceOwnerWatchdogTrigger {
  readonly label: ServiceOwnerWatchdogTargetLabel
  readonly path: string
  readonly consecutiveMisses: number
}

export interface ServiceOwnerWatchdogOptions {
  readonly homeDir: string
  readonly entryPath?: string | undefined
  readonly intervalMs?: number
  readonly missThreshold?: number
  readonly statPath?: (targetPath: string) => Promise<unknown>
  readonly onIntegrityLost: (trigger: ServiceOwnerWatchdogTrigger) => void
}

export interface ServiceOwnerWatchdogHandle {
  checkNow(): Promise<ServiceOwnerWatchdogTrigger | undefined>
  stop(): void
}

/** Resolve the runtime entry script path from `process.argv[1]`, skipping empty/stdin sentinels. */
export function resolveServiceOwnerEntryPath(argv1: string | undefined): string | undefined {
  if (typeof argv1 !== 'string') return undefined
  const trimmed = argv1.trim()
  if (trimmed === '' || trimmed === '-') return undefined
  return path.resolve(trimmed)
}

function isEnoentError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

/**
 * Periodically verify that this detached `service-owner`'s home directory and
 * runtime entry script still exist on disk. Requires consecutive `ENOENT`
 * misses before triggering shutdown so atomic swaps and upgrades never cause
 * false exits.
 */
export function startServiceOwnerWatchdog(options: ServiceOwnerWatchdogOptions): ServiceOwnerWatchdogHandle {
  const intervalMs = options.intervalMs ?? DEFAULT_SERVICE_OWNER_WATCHDOG_INTERVAL_MS
  const missThreshold = options.missThreshold ?? DEFAULT_SERVICE_OWNER_WATCHDOG_MISS_THRESHOLD
  const statPath = options.statPath ?? (async (targetPath: string) => await stat(targetPath))
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('service-owner watchdog intervalMs must be a positive finite number')
  }
  if (!Number.isInteger(missThreshold) || missThreshold < 1) {
    throw new Error('service-owner watchdog missThreshold must be a positive integer')
  }

  const targets: ServiceOwnerWatchdogTarget[] = [{ label: 'home', path: path.resolve(options.homeDir) }]
  const resolvedEntry = options.entryPath === undefined ? undefined : resolveServiceOwnerEntryPath(options.entryPath)
  if (resolvedEntry !== undefined) {
    targets.push({ label: 'entry', path: resolvedEntry })
  }

  const misses = new Map<string, number>()
  let stopped = false
  let triggered = false
  let inFlight: Promise<ServiceOwnerWatchdogTrigger | undefined> | undefined
  let timer: NodeJS.Timeout | undefined

  const stop = (): void => {
    stopped = true
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const runCheck = async (): Promise<ServiceOwnerWatchdogTrigger | undefined> => {
    for (const target of targets) {
      if (stopped || triggered) return undefined
      const key = `${target.label}:${target.path}`
      try {
        await statPath(target.path)
        misses.set(key, 0)
      } catch (error) {
        if (!isEnoentError(error)) continue
        const nextMisses = (misses.get(key) ?? 0) + 1
        misses.set(key, nextMisses)
        if (nextMisses >= missThreshold && !stopped && !triggered) {
          triggered = true
          const trigger: ServiceOwnerWatchdogTrigger = {
            label: target.label,
            path: target.path,
            consecutiveMisses: nextMisses,
          }
          stop()
          options.onIntegrityLost(trigger)
          return trigger
        }
      }
    }
    return undefined
  }

  const checkNow = async (): Promise<ServiceOwnerWatchdogTrigger | undefined> => {
    if (stopped || triggered) return undefined
    if (inFlight !== undefined) return await inFlight
    inFlight = runCheck().finally(() => {
      inFlight = undefined
    })
    return await inFlight
  }

  timer = setInterval(() => {
    void checkNow()
  }, intervalMs)
  timer.unref?.()

  return { checkNow, stop }
}

/** Attach the default debounced self-integrity watchdog with structured diagnostics. */
export function attachServiceOwnerWatchdog(
  homeDir: string,
  onShutdown: () => void,
  argv1: string | undefined = process.argv[1],
  overrides?: Partial<Pick<ServiceOwnerWatchdogOptions, 'intervalMs' | 'missThreshold' | 'statPath'>>,
): ServiceOwnerWatchdogHandle {
  const emitDiagnostic = bindDiagnostic()
  return startServiceOwnerWatchdog({
    ...overrides,
    homeDir,
    entryPath: argv1,
    onIntegrityLost: trigger => {
      emitDiagnostic({
        event: 'service-owner-watchdog-shutdown',
        reason: `${trigger.label}-missing`,
        target: trigger.label,
        consecutiveMisses: trigger.consecutiveMisses,
      })
      onShutdown()
    },
  })
}

let esbuildActive = false

/** Record that this process has invoked esbuild and may own a background service child. */
export function markEsbuildActive(): void {
  esbuildActive = true
}

/** Report whether this process has marked esbuild active. */
export function isEsbuildActive(): boolean {
  return esbuildActive
}

/** Reset esbuild active state (intended for unit tests). */
export function resetEsbuildActiveForTests(): void {
  esbuildActive = false
}

/**
 * Stop esbuild's background service child only if this process actually used
 * esbuild. Never eagerly imports or starts esbuild when it was never active.
 */
export async function stopEsbuildIfActive(
  loadStop: () => Promise<() => Promise<void>> = async () => (await import('esbuild')).stop,
): Promise<boolean> {
  if (!esbuildActive) return false
  esbuildActive = false
  try {
    const stop = await loadStop()
    await stop()
    return true
  } catch {
    return false
  }
}
