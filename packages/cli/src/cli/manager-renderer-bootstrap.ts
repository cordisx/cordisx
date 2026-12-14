import {
  type DecodedManagerBundle,
  managerBundleContains,
  type ManagerHostCode,
  type ManagerHostCodeReader,
} from './manager-shared-renderer-code.js'
import { setTimeout as delay } from 'node:timers/promises'
import { type ManagerRendererGraph, parseManagerRendererGraph } from '../independent-manager/graph-stage-loader.js'
import { isManagerBrowserOrigin } from '../independent-manager/manager-browser-origin.js'
import type { ManagerOwner } from './manager-owner.js'
import type { ManagerRendererInvocation } from './manager-renderer-sessions.js'
import { decodeManagerRendererBundleForTransport } from './manager-renderer-bundle-codec.js'
import type { StandaloneBootstrapConfigV1 } from '../launcher/standalone-renderer-source.js'

const MAX_BOOTSTRAP_CACHE_ENTRIES = 16

interface CachedDecodedBootstrap {
  readonly lifecycleGeneration: string
  readonly rawBundle: unknown
  readonly bundle: Buffer
  readonly brotli: Buffer
  readonly shared?: ManagerHostCode
  readonly verifiedPrivateBases: ReadonlySet<string>
}

function sameEnvelopeField(a: Record<string, unknown>, b: Record<string, unknown>, keys: readonly string[]): boolean {
  if (Object.keys(a).length !== keys.length || Object.keys(b).length !== keys.length) return false
  return keys.every(key => Object.hasOwn(a, key) && Object.hasOwn(b, key) && a[key] === b[key])
}

function sameAuthenticatedBundleEnvelope(left: unknown, right: unknown): boolean {
  const a = record(left)
  const b = record(right)
  if (!a || !b) return false
  const envelopeKeys = ['contract', 'encoding', 'byteLength', 'sha256', 'payload'] as const
  if (a.contract === 'cordisx.manager-renderer-bundle/v1' && b.contract === 'cordisx.manager-renderer-bundle/v1') {
    return sameEnvelopeField(a, b, envelopeKeys)
  }
  if (
    (a.contract === 'cordisx.manager-renderer-esm-host/v1' || a.contract === 'cordisx.manager-renderer-composition/v1')
    && a.contract === b.contract
    && typeof a.digest === 'string'
    && a.digest === b.digest
  ) {
    const coreMatch = b.core === undefined
      || (record(a.core) !== undefined && record(b.core) !== undefined
        && sameEnvelopeField(record(a.core)!, record(b.core)!, envelopeKeys))
    if (!coreMatch) return false
    const launchA = record(a.launch)
    const launchB = record(b.launch)
    return Boolean(launchA && launchB && sameEnvelopeField(launchA, launchB, envelopeKeys))
  }
  return false
}

/**
 * In-memory generation-scoped cache of decoded & secret-scanned bootstrap bundles,
 * keyed by `(lifecycleGeneration, filteredSetKey, securityMode)`. Automatically
 * invalidates prior generations whenever any plugin updates/reloads or config changes.
 */
export class ManagerRendererBootstrapCache {
  private readonly entries = new Map<string, CachedDecodedBootstrap>()
  private activeLifecycleGeneration: string | undefined
  private hits = 0
  private misses = 0
  private invalidations = 0

  lookup(input: {
    readonly lifecycleGeneration: string
    readonly filteredSetKey: string
    readonly securityMode: string
    readonly rawBundle: unknown
    readonly offeredShared: ManagerHostCode | undefined
    readonly privateBases: readonly string[]
  }): DecodedManagerBundle | undefined {
    if (
      this.activeLifecycleGeneration !== undefined
      && this.activeLifecycleGeneration !== input.lifecycleGeneration
    ) {
      this.invalidateGeneration()
    }
    this.activeLifecycleGeneration = input.lifecycleGeneration
    const key = `${input.lifecycleGeneration}\0${input.filteredSetKey}\0${input.securityMode}`
    const cached = this.entries.get(key)
    if (
      !cached
      || !sameAuthenticatedBundleEnvelope(cached.rawBundle, input.rawBundle)
      || (cached.shared !== undefined && (cached.shared !== input.offeredShared
        || (record(input.rawBundle)?.core === undefined && cached.shared.digest !== record(input.rawBundle)?.digest)))
    ) {
      this.misses++
      return undefined
    }
    this.entries.delete(key)
    this.entries.set(key, cached)
    const cloned: DecodedManagerBundle = {
      bundle: Buffer.from(cached.bundle),
      brotli: Buffer.from(cached.brotli),
      ...(cached.shared === undefined ? {} : { shared: cached.shared }),
    }
    for (const base of input.privateBases) {
      if (!cached.verifiedPrivateBases.has(base)) {
        if (managerBundleContains(cloned, base)) {
          cloned.bundle.fill(0)
          cloned.brotli.fill(0)
          return undefined
        }
      }
    }
    this.hits++
    return cloned
  }

  store(input: {
    readonly lifecycleGeneration: string
    readonly filteredSetKey: string
    readonly securityMode: string
    readonly rawBundle: unknown
    readonly decoded: DecodedManagerBundle
    readonly privateBases: readonly string[]
  }): void {
    if (
      this.activeLifecycleGeneration !== undefined
      && this.activeLifecycleGeneration !== input.lifecycleGeneration
    ) {
      this.invalidateGeneration()
    }
    this.activeLifecycleGeneration = input.lifecycleGeneration
    const key = `${input.lifecycleGeneration}\0${input.filteredSetKey}\0${input.securityMode}`
    const previous = this.entries.get(key)
    if (previous) {
      previous.bundle.fill(0)
      previous.brotli.fill(0)
      this.entries.delete(key)
    }
    this.entries.set(key, {
      lifecycleGeneration: input.lifecycleGeneration,
      rawBundle: input.rawBundle,
      bundle: Buffer.from(input.decoded.bundle),
      brotli: Buffer.from(input.decoded.brotli),
      ...(input.decoded.shared === undefined ? {} : { shared: input.decoded.shared }),
      verifiedPrivateBases: new Set(input.privateBases),
    })
    while (this.entries.size > MAX_BOOTSTRAP_CACHE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      oldest?.bundle.fill(0)
      oldest?.brotli.fill(0)
    }
  }

  invalidateGeneration(): void {
    if (this.entries.size > 0) this.invalidations++
    this.clearEntries()
  }

  clear(): void {
    this.activeLifecycleGeneration = undefined
    this.clearEntries()
  }

  stats(): { readonly hits: number; readonly misses: number; readonly invalidations: number; readonly size: number } {
    return {
      hits: this.hits,
      misses: this.misses,
      invalidations: this.invalidations,
      size: this.entries.size,
    }
  }

  private clearEntries(): void {
    for (const entry of this.entries.values()) {
      entry.bundle.fill(0)
      entry.brotli.fill(0)
    }
    this.entries.clear()
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

class ManagerOwnerStatusTransportError extends Error {}

/** The graph projector is session-local and accepts descriptors from the authenticated owner only. */
export interface ManagerRendererBootstrapProjection {
  projectInitial(descriptors: readonly unknown[]): readonly ManagerRendererGraph[]
  close(): void
}

/** Private sidecar composition. Never pass the owner handle or upstream URLs to a browser. */
export function createManagerRendererBootstrap(input: {
  readonly owner: Pick<ManagerOwner, 'request'>
  readonly invocation: ManagerRendererInvocation
  readonly managerOrigin: string
  readonly projection: ManagerRendererBootstrapProjection
  readonly isCurrent: () => boolean | Promise<boolean>
  readonly signal: AbortSignal
  readonly hostCode?: ManagerHostCodeReader
  readonly bootstrapCache?: ManagerRendererBootstrapCache
  readonly filteredSetKey?: string
  readonly forbiddenSecrets: readonly string[]
  readonly allowFilteredGraphs?: boolean
  readonly allowOptionalPermissionKey?: boolean
}) {
  if (!isManagerBrowserOrigin(input.managerOrigin)) throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
  let started = false
  const current = async () => !input.signal.aborted && await input.isCurrent() && !input.signal.aborted
  const call = async (payload: unknown, ownerStatus = false) => {
    if (!await current()) throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
    let response: unknown
    try {
      response = await input.owner.request({
        kind: 'manager-renderer',
        action: 'call',
        channel: 'manager-bootstrap',
        ...input.invocation,
        payload,
      }, { signal: input.signal, ...(ownerStatus ? { timeoutMs: 8_000 } : {}) })
    } catch (error) {
      if (ownerStatus && !input.signal.aborted) {
        throw new ManagerOwnerStatusTransportError('MANAGER_OWNER_STATUS_TRANSPORT', { cause: error })
      }
      throw error
    }
    const result = record(response)
    if (!await current() || result?.status !== 'ok') throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
    const value = record(result.value)
    if (value?.status !== 'ok') throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
    return value
  }
  return {
    async isSessionCurrent(): Promise<boolean> {
      const status = async () => {
        const value = await call({ action: 'status' }, true)
        return value.current === true && await current()
      }
      try {
        return await status()
      } catch (error) {
        // This is a read-only owner check, not an operation or lifecycle
        // command. Reconfirm the owner before retrying a lost transport.
        if (!(error instanceof ManagerOwnerStatusTransportError) || input.signal.aborted) return false
        try {
          if (!await current()) return false
          await delay(100, undefined, { signal: input.signal })
          return await status()
        } catch {
          return false
        }
      }
    },
    async prepare(
      permissionPublicKey?: unknown,
    ): Promise<
      DecodedManagerBundle & {
        readonly initialGraphs: readonly ManagerRendererGraph[]
        readonly bootstrapConfig?: StandaloneBootstrapConfigV1
      }
    > {
      if (started) throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
      started = true
      let bundle: Buffer | undefined
      let brotli: Buffer | undefined
      try {
        const prepared = await call({ action: 'prepare' })
        if (
          !record(prepared.snapshot) || !Array.isArray(prepared.privateGraphs) || prepared.privateGraphs.length > 256
        ) {
          throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
        }
        const privateBases = prepared.privateGraphs.map(item => record(item)?.baseUrl)
        if (privateBases.some(base => typeof base !== 'string' || base.length < 1 || base.length > 2048)) {
          throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
        }
        const graphs = input.projection.projectInitial(prepared.privateGraphs)
          .map(graph => parseManagerRendererGraph(graph, input.managerOrigin))
        const graphCountValid = input.allowFilteredGraphs === true
          ? graphs.length <= prepared.privateGraphs.length
          : graphs.length === prepared.privateGraphs.length
        if (
          !graphCountValid || new Set(graphs.map(graph => graph.leaseId)).size !== graphs.length
          || new Set(graphs.map(graph => graph.pluginId)).size !== graphs.length
        ) throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
        const reader = prepared.sharedHostCode === 1 ? input.hostCode : undefined
        const offered = reader?.current
        const completed = await call({
          action: 'complete',
          ...(reader ? { knownDigest: offered?.digest ?? '' } : {}),
          managerOrigin: input.managerOrigin,
          graphs,
          ...(input.allowFilteredGraphs === true ? { filteredGraphs: true } : {}),
          ...(permissionPublicKey === undefined
            ? (input.allowOptionalPermissionKey === true ? { optionalPermissionKey: true } : {})
            : { permissionPublicKey }),
        })
        if (!Array.isArray(completed.initialGraphs) || completed.initialGraphs.length !== graphs.length) {
          throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
        }
        const initialGraphs = completed.initialGraphs.map(graph =>
          parseManagerRendererGraph(graph, input.managerOrigin)
        )
        if (JSON.stringify(initialGraphs) !== JSON.stringify(graphs)) throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
        const lifecycleGeneration = `${input.invocation.handle.ownerGeneration}:${JSON.stringify(prepared.snapshot)}`
        const filteredSetKey = input.filteredSetKey ?? (input.allowFilteredGraphs === true ? 'filtered' : '*')
        const securityMode = `${input.managerOrigin}|optKey:${Boolean(input.allowOptionalPermissionKey)}|hasKey:${
          permissionPublicKey !== undefined
        }`
        const validatedBases = privateBases as string[]
        const rawConfig = record(completed.bootstrapConfig)
        let bootstrapConfig: StandaloneBootstrapConfigV1 | undefined
        if (completed.bootstrapConfig !== undefined) {
          if (
            !rawConfig || rawConfig.version !== 1 || !Array.isArray(rawConfig.plugins) || !record(rawConfig.metadata)
            || (rawConfig.certifiedWebPublicKey !== null && !record(rawConfig.certifiedWebPublicKey))
          ) {
            throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
          }
          const serializedConfig = JSON.stringify(rawConfig)
          if (
            [...validatedBases, ...input.forbiddenSecrets].some(secret =>
              typeof secret !== 'string' || secret.length < 1 || serializedConfig.includes(secret)
            )
          ) {
            throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
          }
          bootstrapConfig = rawConfig as unknown as StandaloneBootstrapConfigV1
        }
        const cachedDecoded = input.bootstrapCache?.lookup({
          lifecycleGeneration,
          filteredSetKey,
          securityMode,
          rawBundle: completed.bundle,
          offeredShared: offered,
          privateBases: validatedBases,
        })
        if (cachedDecoded !== undefined) {
          bundle = cachedDecoded.bundle
          brotli = cachedDecoded.brotli
          if (
            input.forbiddenSecrets.some(secret =>
              typeof secret !== 'string' || secret.length < 1 || managerBundleContains(cachedDecoded, secret)
            )
            || !await current()
          ) {
            throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
          }
          return {
            initialGraphs,
            bundle,
            brotli,
            ...(cachedDecoded.shared === undefined ? {} : { shared: cachedDecoded.shared }),
            ...(bootstrapConfig === undefined ? {} : { bootstrapConfig }),
          }
        }
        const decoded: DecodedManagerBundle = reader
          ? await reader.decode(completed.bundle, offered)
          : await decodeManagerRendererBundleForTransport(completed.bundle)
        bundle = decoded.bundle
        brotli = decoded.brotli
        const privateValues = [...privateBases, ...input.forbiddenSecrets]
        if (
          privateValues.some(secret =>
            typeof secret !== 'string' || secret.length < 1 || managerBundleContains(decoded, secret)
          )
          || !await current()
        ) throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
        if (reader && decoded.shared) {
          // Concurrent cold opens may each verify the same digest. Share only after
          // this session has checked its own secrets and current owner generation.
          if (reader.current?.digest !== decoded.shared.digest) reader.current = decoded.shared
        }
        const resolvedDecoded: DecodedManagerBundle = reader && decoded.shared && reader.current
          ? { bundle, brotli, shared: reader.current }
          : { bundle, brotli }
        input.bootstrapCache?.store({
          lifecycleGeneration,
          filteredSetKey,
          securityMode,
          rawBundle: completed.bundle,
          decoded: resolvedDecoded,
          privateBases: validatedBases,
        })
        return {
          initialGraphs,
          bundle,
          brotli,
          ...(resolvedDecoded.shared === undefined ? {} : { shared: resolvedDecoded.shared }),
          ...(bootstrapConfig === undefined ? {} : { bootstrapConfig }),
        }
      } catch {
        bundle?.fill(0)
        brotli?.fill(0)
        input.projection.close()
        throw new Error('MANAGER_BOOTSTRAP_UNAVAILABLE')
      }
    },
  }
}
