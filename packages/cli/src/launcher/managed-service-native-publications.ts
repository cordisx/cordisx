import type {
  ManagedNativeProviderCatalogV1,
  ManagedNativeProviderPublicationDiagnosticV1,
  ManagedNativeProviderPublicationInputV1,
  ManagedNativeProviderPublicationProjectionV1,
  ManagedNativeProviderPublicationResultV1,
} from '@cordisx/protocol/managed-service-runtime/v1'
import { createHash } from 'node:crypto'
import { type ModelReasoningCapabilities, parseModelReasoningCapabilities } from '../model-reasoning-capabilities.js'
import type { ManagedServiceRecord } from './managed-service-runtime-record.js'

interface PublicationState {
  readonly record: ManagedServiceRecord
  readonly projection: ManagedNativeProviderPublicationProjectionV1
  revokedProjection?: ManagedNativeProviderPublicationProjectionV1
  lifecycle: 'active' | 'disposed' | 'retired'
}

interface ValidatedPublicationInput {
  readonly providerId: string
  readonly compositionOrigin: string
  readonly catalog: ManagedNativeProviderCatalogV1
}

function diagnostic(
  code: ManagedNativeProviderPublicationDiagnosticV1['code'],
  retryable: boolean,
): ManagedNativeProviderPublicationDiagnosticV1 {
  return Object.freeze({ code, retryable })
}

function exactObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function catalogProjection(value: unknown): ManagedNativeProviderCatalogV1 | undefined {
  try {
    if (!exactObject(value, ['generation', 'digest', 'defaultAlias', 'routes'])) return undefined
    const { generation, digest, defaultAlias, routes } = value
    if (
      typeof generation !== 'string' || generation.length === 0
      || typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)
      || typeof defaultAlias !== 'string' || defaultAlias.length === 0
      || !Array.isArray(routes) || routes.length === 0
    ) return undefined

    const aliases = new Set<string>()
    const gatewayModelIds = new Set<string>()
    const projectedRoutes: {
      alias: string
      gatewayModelId: string
      reasoningCapabilities?: ModelReasoningCapabilities
      contextWindow?: number
      supportsImageInput?: boolean
    }[] = []
    for (const route of routes) {
      if (
        route === null || typeof route !== 'object' || Array.isArray(route)
        || Object.keys(route).some(key =>
          !['alias', 'gatewayModelId', 'reasoningCapabilities', 'contextWindow', 'supportsImageInput'].includes(key)
        )
      ) return undefined
      const { alias, gatewayModelId } = route
      if (
        typeof alias !== 'string' || alias.length === 0
        || typeof gatewayModelId !== 'string' || gatewayModelId.length === 0
        || aliases.has(alias) || gatewayModelIds.has(gatewayModelId)
      ) return undefined
      aliases.add(alias)
      gatewayModelIds.add(gatewayModelId)
      const reasoningCapabilities = route.reasoningCapabilities === undefined
        ? undefined
        : parseModelReasoningCapabilities(route.reasoningCapabilities)
      if (route.reasoningCapabilities !== undefined && reasoningCapabilities === undefined) return undefined
      const contextWindow = route.contextWindow
      if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || (contextWindow as number) < 1)) {
        return undefined
      }
      const supportsImageInput = route.supportsImageInput
      if (supportsImageInput !== undefined && typeof supportsImageInput !== 'boolean') return undefined
      const rawEfforts = (route.reasoningCapabilities as { efforts?: unknown } | undefined)?.efforts
      if (
        reasoningCapabilities !== undefined
        && JSON.stringify(rawEfforts) !== JSON.stringify(reasoningCapabilities.efforts)
      ) return undefined
      projectedRoutes.push({
        alias,
        gatewayModelId,
        ...(reasoningCapabilities === undefined ? {} : { reasoningCapabilities }),
        ...(contextWindow === undefined ? {} : { contextWindow: contextWindow as number }),
        ...(supportsImageInput === undefined ? {} : { supportsImageInput }),
      })
    }
    if (!aliases.has(defaultAlias)) return undefined

    const canonicalRoutes = [...projectedRoutes].sort((left, right) =>
      Buffer.compare(
        Buffer.from(JSON.stringify([left.alias, left.gatewayModelId])),
        Buffer.from(JSON.stringify([right.alias, right.gatewayModelId])),
      )
    )
    const expectedDigest = `sha256:${
      createHash('sha256').update(
        JSON.stringify([
          generation,
          defaultAlias,
          canonicalRoutes.map(
            route => [
              route.alias,
              route.gatewayModelId,
              ...(route.supportsImageInput !== undefined
                ? [route.reasoningCapabilities ?? null, route.contextWindow ?? null, route.supportsImageInput]
                : route.contextWindow === undefined
                ? route.reasoningCapabilities === undefined ? [] : [route.reasoningCapabilities]
                : [route.reasoningCapabilities ?? null, route.contextWindow]),
            ],
          ),
        ]),
      ).digest('hex')
    }`
    if (digest !== expectedDigest) return undefined

    return Object.freeze({
      generation,
      digest: digest as `sha256:${string}`,
      defaultAlias,
      routes: Object.freeze(projectedRoutes.map(route =>
        Object.freeze({
          alias: route.alias,
          gatewayModelId: route.gatewayModelId,
          ...(route.reasoningCapabilities === undefined ? {} : { reasoningCapabilities: route.reasoningCapabilities }),
          ...(route.contextWindow === undefined ? {} : { contextWindow: route.contextWindow }),
          ...(route.supportsImageInput === undefined ? {} : { supportsImageInput: route.supportsImageInput }),
        })
      )),
    })
  } catch {
    return undefined
  }
}

function publicationInput(value: unknown): ValidatedPublicationInput | undefined {
  try {
    if (!exactObject(value, ['providerId', 'compositionOrigin', 'catalog'])) return undefined
    const { providerId, compositionOrigin } = value
    if (typeof providerId !== 'string' || providerId.length === 0 || typeof compositionOrigin !== 'string') {
      return undefined
    }
    const catalog = catalogProjection(value.catalog)
    if (catalog === undefined) return undefined
    return { providerId, compositionOrigin, catalog }
  } catch {
    return undefined
  }
}

export class ManagedNativeProviderPublications {
  private readonly providers = new Map<string, PublicationState>()
  private readonly records = new WeakMap<ManagedServiceRecord, Set<PublicationState>>()
  private readonly listeners = new Set<() => void>()
  private sequence = 0
  private visible = ''

  get revision(): number {
    return this.sequence
  }

  publish(
    record: ManagedServiceRecord,
    input: ManagedNativeProviderPublicationInputV1,
    signal?: AbortSignal,
  ): ManagedNativeProviderPublicationResultV1 {
    if (signal?.aborted) return { status: 'rejected', diagnostic: diagnostic('cancelled', true) }
    if (record.disposed) return { status: 'rejected', diagnostic: diagnostic('disposed', false) }
    if (record.state !== 'ready') return { status: 'rejected', diagnostic: diagnostic('not-ready', true) }
    const validated = publicationInput(input)
    if (validated === undefined) {
      return { status: 'rejected', diagnostic: diagnostic('invalid-catalog', false) }
    }
    const { providerId, compositionOrigin, catalog } = validated
    if (record.access.publicationAllowed?.(input, record.binding) === false) {
      return { status: 'rejected', diagnostic: diagnostic('not-ready', true) }
    }
    if (!record.definition.compositionOrigins?.some(origin => origin.id === compositionOrigin)) {
      return { status: 'rejected', diagnostic: diagnostic('undeclared-composition-origin', false) }
    }
    if (this.providers.has(providerId)) {
      return { status: 'rejected', diagnostic: diagnostic('duplicate-provider', false) }
    }
    const projection = Object.freeze({
      providerId,
      owner: Object.freeze({
        pluginId: record.access.owner.pluginId,
        hostGeneration: record.access.owner.hostGeneration,
        pluginGeneration: record.access.owner.pluginGeneration,
      }),
      service: Object.freeze({
        serviceId: record.definition.serviceId,
        serviceGeneration: record.binding.serviceGeneration,
      }),
      compositionOrigin,
      catalog,
      state: 'active' as const,
    })
    const state: PublicationState = { record, projection, lifecycle: 'active' }
    this.providers.set(providerId, state)
    const owned = this.records.get(record) ?? new Set<PublicationState>()
    owned.add(state)
    this.records.set(record, owned)
    this.changed()
    return {
      status: 'accepted',
      publication: Object.freeze({
        publication: projection,
        dispose: async () => this.dispose(state),
      }),
    }
  }

  listProviderIds(pluginIds?: readonly string[]): readonly string[] {
    return Object.freeze(
      [...this.providers].flatMap(([id, state]) =>
        (pluginIds === undefined || pluginIds.includes(state.projection.owner.pluginId))
          && state.record.access.publicationExecutable?.(id) !== false
          ? [id]
          : []
      ).sort(),
    )
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  resolve(providerId: string): {
    readonly record: ManagedServiceRecord
    readonly projection: ManagedNativeProviderPublicationProjectionV1
  } | undefined {
    const state = this.providers.get(providerId)
    return state === undefined || state.record.access.publicationExecutable?.(providerId) === false
        || state.lifecycle !== 'active'
      ? undefined
      : Object.freeze({ record: state.record, projection: state.projection })
  }

  inspect(providerId: string): ManagedNativeProviderPublicationProjectionV1 | undefined {
    return this.providers.get(providerId)?.projection
  }

  refresh(): void {
    const visible = JSON.stringify(this.listProviderIds())
    if (visible === this.visible) return
    this.changed()
  }

  revokeProvider(record: ManagedServiceRecord, providerId: string): void {
    const state = this.providers.get(providerId)
    if (state?.record === record) this.revokeState(state)
  }

  revoke(record: ManagedServiceRecord): void {
    for (const state of this.records.get(record) ?? []) this.revokeState(state)
    this.records.delete(record)
  }

  private dispose(state: PublicationState) {
    if (state.lifecycle === 'disposed') {
      return { status: 'disposed' as const, projection: state.revokedProjection! }
    }
    if (state.lifecycle === 'retired' || this.providers.get(state.projection.providerId) !== state) {
      return { status: 'stale' as const, diagnostic: diagnostic('stale-generation', false) }
    }
    state.revokedProjection = Object.freeze({ ...state.projection, state: 'revoked' as const })
    this.revokeState(state, 'disposed')
    return { status: 'disposed' as const, projection: state.revokedProjection }
  }

  private revokeState(state: PublicationState, lifecycle: 'disposed' | 'retired' = 'retired'): void {
    state.lifecycle = lifecycle
    const removed = this.providers.get(state.projection.providerId) === state
    if (removed) this.providers.delete(state.projection.providerId)
    this.records.get(state.record)?.delete(state)
    if (removed) this.changed()
  }

  private changed(): void {
    this.visible = JSON.stringify(this.listProviderIds())
    this.sequence += 1
    for (const listener of this.listeners) {
      try {
        listener()
      } catch { /* Reader isolation. */ }
    }
  }
}
