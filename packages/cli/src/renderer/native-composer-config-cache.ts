import type { NativeMcpBridge } from './native-mcp-request-client.js'
import { record, sameSnapshot } from './native-model-provider-state.js'
import { logComposerTiming } from './native-composer-diagnostics.js'

type Config = Record<string, unknown>
export interface ConfigReadOptions {
  readonly isDisposed?: () => boolean
  readonly onTimeout?: (consecutiveTimeouts: number) => void
}
interface ConfigRead {
  readonly config: Promise<Config>
  readonly refreshed?: Promise<Config | undefined>
}

const MAX_DISPOSED_RETRIES = 2

export function isDisposedConfigReadError(error: unknown): boolean {
  return error instanceof Error && (
    error.message === 'Native model provider transport disposed'
    || error.message === 'Native model provider transport unavailable'
  )
}

export function isConfigReadTimeoutError(error: unknown): boolean {
  return error instanceof Error && (
    error.message === 'Codex Desktop config/read timed out'
    || /\btimed out\b/iu.test(error.message)
  )
}

/** Share native defaults across composers in one bridge/Host; selection and submission keep live authority. */
export class NativeComposerConfigCache {
  private revision = 0
  private lastGood: Config | undefined
  private consecutiveTimeoutCount = 0
  private pending:
    | { readonly revision: number; readonly request: () => Promise<unknown>; readonly result: Promise<Config> }
    | undefined

  invalidate(): void {
    this.revision++
    this.lastGood = undefined
  }

  lastGoodConfig(): Config | undefined {
    return this.lastGood === undefined ? undefined : { ...this.lastGood }
  }

  get consecutiveTimeouts(): number {
    return this.consecutiveTimeoutCount
  }

  fallbackConfigOnTimeout(error: unknown): Config | undefined {
    return isConfigReadTimeoutError(error) ? this.lastGoodConfig() : undefined
  }

  read(request: () => Promise<unknown>, optimistic = false, options?: ConfigReadOptions): ConfigRead {
    const cached = optimistic ? this.lastGood : undefined
    const live = this.readLive(request, this.revision, options?.isDisposed, MAX_DISPOSED_RETRIES)
    if (!cached) return { config: live }
    logComposerTiming('config/read', 'cached')
    return {
      config: Promise.resolve(cached),
      refreshed: live.catch(error => {
        if (isConfigReadTimeoutError(error)) options?.onTimeout?.(this.consecutiveTimeoutCount)
        return undefined
      }),
    }
  }

  private readLive(
    request: () => Promise<unknown>,
    revision: number,
    isDisposed: (() => boolean) | undefined,
    remainingRetries: number,
  ): Promise<Config> {
    const existing = this.pending
    if (existing?.revision === revision) {
      if ((existing.request === request && isDisposed === undefined) || remainingRetries <= 0) {
        return existing.result
      }
      return existing.result.catch(error => {
        if (!isDisposedConfigReadError(error) || isDisposed?.()) throw error
        if (this.pending === existing) this.pending = undefined
        return this.readLive(request, this.revision, isDisposed, remainingRetries - 1)
      })
    }
    const result = Promise.resolve().then(request).then(response => {
      const config = record(record(response)?.config)
      if (!config) throw new Error('Native composer configuration unavailable')
      this.consecutiveTimeoutCount = 0
      if (revision === this.revision) this.lastGood = config
      return config
    }, error => {
      if (isConfigReadTimeoutError(error)) this.consecutiveTimeoutCount += 1
      throw error
    }).finally(() => {
      if (this.pending?.result === result) this.pending = undefined
    })
    this.pending = { revision, request, result }
    return result
  }
}

const caches = new WeakMap<Required<NativeMcpBridge>, Map<string, NativeComposerConfigCache>>()
export function nativeComposerConfigCache(
  bridge: Required<NativeMcpBridge>,
  hostId: string,
): NativeComposerConfigCache {
  let hosts = caches.get(bridge)
  if (!hosts) caches.set(bridge, hosts = new Map())
  let cache = hosts.get(hostId)
  if (!cache) hosts.set(hostId, cache = new NativeComposerConfigCache())
  return cache
}

/** A fresh read may enrich the same confirmed tuple only while its original refresh remains current. */
export function reconcileNativeComposerConfig(
  refreshed: Promise<Config | undefined> | undefined,
  baseline: Config,
  current: () => boolean,
  reconcile: (config: Config) => Promise<void>,
): void {
  void refreshed?.then(config => {
    if (config && current() && !sameSnapshot(config, baseline)) return reconcile(config)
  })
}
