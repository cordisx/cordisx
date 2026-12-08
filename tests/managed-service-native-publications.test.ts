import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { ManagedNativeProviderPublicationInputV1 } from '@cordisx/protocol/managed-service-runtime/v1'
import { ManagedNativeProviderPublications } from '../packages/cli/src/launcher/managed-service-native-publications.js'
import type { ManagedServiceRecord } from '../packages/cli/src/launcher/managed-service-runtime-record.js'
import { declaration, definition, owner } from './managed-service-runtime-fixture.js'

function catalog() {
  const generation = 'catalog-one'
  const defaultAlias = 'source/region/primary'
  const routes = [
    { alias: 'source/region/secondary', gatewayModelId: 'gateway/models/family/model-two' },
    { alias: defaultAlias, gatewayModelId: 'gateway/models/family/model-one' },
  ]
  const sorted = [...routes].sort((left, right) =>
    Buffer.compare(
      Buffer.from(JSON.stringify([left.alias, left.gatewayModelId])),
      Buffer.from(JSON.stringify([right.alias, right.gatewayModelId])),
    )
  )
  const digest = `sha256:${
    createHash('sha256').update(
      JSON.stringify([generation, defaultAlias, sorted.map(route => [route.alias, route.gatewayModelId])]),
    ).digest('hex')
  }` as const
  return { generation, digest, defaultAlias, routes }
}

function record(options: { readonly serviceGeneration?: string; readonly state?: ManagedServiceRecord['state'] } = {}) {
  const serviceId = 'gateway-service'
  return {
    access: {
      owner: owner('synthetic-plugin', 'plugin-one'),
      source: 'https://plugins.example.test/gateway',
      declaration: declaration(serviceId, 'synthetic-plugin', []),
      artifactDirectory: '/synthetic/plugin',
    },
    binding: {
      identity: { source: 'https://plugins.example.test/gateway', pluginId: 'synthetic-plugin', serviceId },
      registrationHandle: 'msr_synthetic',
      serviceHandle: 'mss_synthetic',
      hostGeneration: 'host-one',
      serviceGeneration: options.serviceGeneration ?? 'service-one',
    },
    definition: definition(serviceId),
    disposed: false,
    state: options.state ?? 'ready',
  } as unknown as ManagedServiceRecord
}

function malformed(value: unknown): ManagedNativeProviderPublicationInputV1 {
  return value as ManagedNativeProviderPublicationInputV1
}

describe('managed native provider publications', () => {
  it('binds explicit image capability to the canonical digest and leaves omission unknown', async () => {
    const base = catalog()
    const make = (value: unknown, include = true) => {
      const routes = base.routes.map((route, index) =>
        index === 0 && include ? { ...route, supportsImageInput: value } : route
      )
      const tuples = [...routes].sort((a, b) =>
        Buffer.compare(
          Buffer.from(JSON.stringify([a.alias, a.gatewayModelId])),
          Buffer.from(JSON.stringify([b.alias, b.gatewayModelId])),
        )
      ).map(route =>
        'supportsImageInput' in route
          ? [route.alias, route.gatewayModelId, null, null, route.supportsImageInput]
          : [route.alias, route.gatewayModelId]
      )
      const digest = `sha256:${
        createHash('sha256').update(JSON.stringify([base.generation, base.defaultAlias, tuples])).digest('hex')
      }`
      return { providerId: 'synthetic', compositionOrigin: 'api', catalog: { ...base, routes, digest } }
    }
    const results = [true, false, undefined].map(value => {
      const publications = new ManagedNativeProviderPublications()
      const input = make(value, value !== undefined)
      const result = publications.publish(record(), malformed(input))
      expect(result.status).toBe('accepted')
      return { input, projection: publications.resolve('synthetic')?.projection }
    })
    expect(results[0]?.projection?.catalog.routes[0]).toMatchObject({ supportsImageInput: true })
    expect(results[1]?.projection?.catalog.routes[0]).toMatchObject({ supportsImageInput: false })
    expect(results[2]?.projection?.catalog.routes[0]).not.toHaveProperty('supportsImageInput')
    expect(new Set(results.map(result => result.input.catalog.digest)).size).toBe(3)
    for (const value of [null, 'true', 1, []]) {
      expect(new ManagedNativeProviderPublications().publish(record(), malformed(make(value)))).toMatchObject({
        status: 'rejected',
        diagnostic: { code: 'invalid-catalog' },
      })
    }
    const stale = make(true)
    stale.catalog.routes[0] = { ...stale.catalog.routes[0]!, supportsImageInput: false }
    expect(new ManagedNativeProviderPublications().publish(record(), malformed(stale))).toMatchObject({
      status: 'rejected',
      diagnostic: { code: 'invalid-catalog' },
    })
  })

  it('validates context windows, fences changes by digest, and keeps missing windows unknown', async () => {
    const base = catalog()
    const make = (window: unknown, includeReasoning = false) => {
      const reasoningCapabilities = { efforts: ['low', 'high'] as const }
      const routes = base.routes.map((route, index) =>
        index === 0
          ? { ...route, contextWindow: window, ...(includeReasoning ? { reasoningCapabilities } : {}) }
          : route
      )
      const sorted = [...routes].sort((a, b) =>
        Buffer.compare(
          Buffer.from(JSON.stringify([a.alias, a.gatewayModelId])),
          Buffer.from(JSON.stringify([b.alias, b.gatewayModelId])),
        )
      )
      const digest = `sha256:${
        createHash('sha256').update(JSON.stringify([
          base.generation,
          base.defaultAlias,
          sorted.map(route => [
            route.alias,
            route.gatewayModelId,
            ...('contextWindow' in route
              ? ['reasoningCapabilities' in route ? route.reasoningCapabilities : null, route.contextWindow]
              : []),
          ]),
        ])).digest('hex')
      }`
      return { providerId: 'synthetic', compositionOrigin: 'api', catalog: { ...base, routes, digest } }
    }
    for (const input of [make(64_000), make(64_000, true)]) {
      const result = new ManagedNativeProviderPublications().publish(record(), malformed(input))
      expect(result.status).toBe('accepted')
      if (result.status !== 'accepted') throw new Error('publication rejected')
      expect(result.publication.publication.catalog.routes[0]).toMatchObject({ contextWindow: 64_000 })
      expect(result.publication.publication.catalog.routes[1]).not.toHaveProperty('contextWindow')
      expect(new ManagedNativeProviderPublications().publish(
        record(),
        malformed({
          ...input,
          catalog: { ...input.catalog, digest: base.digest },
        }),
      )).toMatchObject({ status: 'rejected', diagnostic: { code: 'invalid-catalog' } })
    }
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, '64000']) {
      expect(new ManagedNativeProviderPublications().publish(record(), malformed(make(value))))
        .toMatchObject({ status: 'rejected', diagnostic: { code: 'invalid-catalog' } })
    }
    const publications = new ManagedNativeProviderPublications()
    const changes: number[] = []
    publications.subscribe(() => changes.push(publications.revision))
    const original = publications.publish(record(), malformed(make(64_000)))
    if (original.status !== 'accepted') throw new Error('publication rejected')
    await original.publication.dispose()
    const updated = publications.publish(record(), malformed(make(32_000)))
    expect(updated.status).toBe('accepted')
    expect(publications.resolve('synthetic')?.projection.catalog.routes[0]?.contextWindow).toBe(32_000)
    expect(changes).toHaveLength(3)
    expect(new Set(changes).size).toBe(3)
  })

  it('publishes an exact frozen projection while preserving opaque model ids', () => {
    const publications = new ManagedNativeProviderPublications()
    const input = {
      providerId: 'synthetic/provider',
      compositionOrigin: 'api',
      catalog: catalog(),
    }
    const publication = publications.publish(record(), input)
    expect(publication.status).toBe('accepted')
    if (publication.status !== 'accepted') throw new Error('publication was rejected')
    expect(publication.publication.publication).toEqual({
      providerId: 'synthetic/provider',
      owner: { pluginId: 'synthetic-plugin', hostGeneration: 'host-one', pluginGeneration: 'plugin-one' },
      service: { serviceId: 'gateway-service', serviceGeneration: 'service-one' },
      compositionOrigin: 'api',
      catalog: input.catalog,
      state: 'active',
    })
    expect(publication.publication.publication.catalog.routes[1]?.gatewayModelId).toBe(
      'gateway/models/family/model-one',
    )
    expect(Object.isFrozen(publication.publication.publication)).toBe(true)
    expect(Object.isFrozen(publication.publication.publication.catalog)).toBe(true)
    expect(Object.isFrozen(publication.publication.publication.catalog.routes)).toBe(true)
    expect(Object.isFrozen(publication.publication.publication.catalog.routes[0])).toBe(true)
    expect(publications.listProviderIds()).toEqual(['synthetic/provider'])
    expect(publications.resolve('synthetic/provider')).toEqual({
      record: expect.any(Object),
      projection: publication.publication.publication,
    })
    expect(Object.isFrozen(publications.listProviderIds())).toBe(true)
    expect(Object.isFrozen(publications.resolve('synthetic/provider'))).toBe(true)
  })

  it('preserves and fences reasoning metadata with a capability-sensitive digest', () => {
    const value = catalog()
    const reasoningCapabilities = { efforts: ['low', 'high'] as const, defaultEffort: 'high' as const }
    const routes = value.routes.map(route => ({ ...route, reasoningCapabilities }))
    const sorted = [...routes].sort((a, b) =>
      Buffer.compare(
        Buffer.from(JSON.stringify([a.alias, a.gatewayModelId])),
        Buffer.from(JSON.stringify([b.alias, b.gatewayModelId])),
      )
    )
    const digest = `sha256:${
      createHash('sha256').update(
        JSON.stringify([
          value.generation,
          value.defaultAlias,
          sorted.map(route => [route.alias, route.gatewayModelId, route.reasoningCapabilities]),
        ]),
      ).digest('hex')
    }` as const
    const input = { providerId: 'gateway', compositionOrigin: 'api', catalog: { ...value, routes, digest } }
    const result = new ManagedNativeProviderPublications().publish(record(), input)
    expect(result.status).toBe('accepted')
    if (result.status !== 'accepted') throw new Error('publication was rejected')
    const published = result.publication.publication.catalog.routes[0] as typeof routes[number]
    expect(published.reasoningCapabilities).toEqual(reasoningCapabilities)
    expect(Object.isFrozen(published.reasoningCapabilities.efforts)).toBe(true)
    expect(
      new ManagedNativeProviderPublications().publish(record(), {
        ...input,
        catalog: { ...input.catalog, digest: value.digest },
      }),
    ).toMatchObject({ status: 'rejected', diagnostic: { code: 'invalid-catalog' } })
    for (
      const invalid of [
        { efforts: [] },
        { efforts: ['high', 'low'] },
        { efforts: ['low', 'low'] },
        { efforts: ['low'], defaultEffort: 'high' },
        { efforts: ['extreme'] },
        { efforts: ['low'], endpoint: 'forbidden' },
      ]
    ) {
      const invalidRoutes = routes.map(route => ({ ...route, reasoningCapabilities: invalid }))
      const invalidSorted = [...invalidRoutes].sort((a, b) =>
        Buffer.compare(
          Buffer.from(JSON.stringify([a.alias, a.gatewayModelId])),
          Buffer.from(JSON.stringify([b.alias, b.gatewayModelId])),
        )
      )
      const invalidDigest = `sha256:${
        createHash('sha256').update(
          JSON.stringify([
            value.generation,
            value.defaultAlias,
            invalidSorted.map(route => [route.alias, route.gatewayModelId, invalid]),
          ]),
        ).digest('hex')
      }`
      expect(
        new ManagedNativeProviderPublications().publish(
          record(),
          malformed({ ...input, catalog: { ...input.catalog, routes: invalidRoutes, digest: invalidDigest } }),
        ),
      ).toMatchObject({ status: 'rejected', diagnostic: { code: 'invalid-catalog' } })
    }
  })

  it('rejects unknown authority fields at every input boundary', () => {
    const catalogValue = catalog()
    const invalidInputs = [
      { providerId: 'synthetic-input', compositionOrigin: 'api', catalog: catalogValue, owner: { pluginId: 'spoof' } },
      {
        providerId: 'synthetic-catalog',
        compositionOrigin: 'api',
        catalog: { ...catalogValue, materializationHandle: 'msm_spoof' },
      },
      {
        providerId: 'synthetic-route',
        compositionOrigin: 'api',
        catalog: {
          ...catalogValue,
          routes: [{ ...catalogValue.routes[0], endpoint: 'http://127.0.0.1:1' }, catalogValue.routes[1]],
        },
      },
    ]
    for (const input of invalidInputs) {
      expect(new ManagedNativeProviderPublications().publish(record(), malformed(input))).toEqual({
        status: 'rejected',
        diagnostic: { code: 'invalid-catalog', retryable: false },
      })
    }
  })

  it('rejects malformed runtime values with bounded diagnostics', () => {
    const valid = { providerId: 'synthetic-provider', compositionOrigin: 'api', catalog: catalog() }
    const invalidInputs: unknown[] = [
      null,
      [],
      { ...valid, providerId: 1 },
      { ...valid, compositionOrigin: null },
      { ...valid, catalog: null },
      { ...valid, catalog: { ...catalog(), routes: null } },
      { ...valid, catalog: { ...catalog(), routes: [null] } },
      { ...valid, catalog: { ...catalog(), routes: [{ alias: 'primary', gatewayModelId: 1 }] } },
      { ...valid, catalog: { ...catalog(), digest: `sha256:${'A'.repeat(64)}` } },
    ]
    for (const input of invalidInputs) {
      expect(() => new ManagedNativeProviderPublications().publish(record(), malformed(input))).not.toThrow()
      expect(new ManagedNativeProviderPublications().publish(record(), malformed(input))).toMatchObject({
        status: 'rejected',
        diagnostic: { code: 'invalid-catalog' },
      })
    }
  })

  it('keeps explicit disposal idempotent and retirement stale', async () => {
    const publications = new ManagedNativeProviderPublications()
    const registration = record()
    const publication = publications.publish(registration, {
      providerId: 'synthetic-provider',
      compositionOrigin: 'api',
      catalog: catalog(),
    })
    if (publication.status !== 'accepted') throw new Error('publication was rejected')
    expect(await publication.publication.dispose()).toMatchObject({
      status: 'disposed',
      projection: { state: 'revoked' },
    })
    expect(publications.listProviderIds()).toEqual([])
    expect(publications.resolve('synthetic-provider')).toBeUndefined()
    expect(await publication.publication.dispose()).toMatchObject({
      status: 'disposed',
      projection: { state: 'revoked' },
    })
  })

  it('does not let a retired handle delete its replacement', async () => {
    const publications = new ManagedNativeProviderPublications()
    const firstRecord = record({ serviceGeneration: 'service-one' })
    const first = publications.publish(firstRecord, {
      providerId: 'synthetic-provider',
      compositionOrigin: 'api',
      catalog: catalog(),
    })
    if (first.status !== 'accepted') throw new Error('first publication was rejected')

    publications.revoke(firstRecord)
    const replacement = publications.publish(record({ serviceGeneration: 'service-two' }), {
      providerId: 'synthetic-provider',
      compositionOrigin: 'api',
      catalog: catalog(),
    })
    expect(replacement.status).toBe('accepted')
    expect(await first.publication.dispose()).toMatchObject({
      status: 'stale',
      diagnostic: { code: 'stale-generation' },
    })
    expect(publications.publish(record(), {
      providerId: 'synthetic-provider',
      compositionOrigin: 'api',
      catalog: catalog(),
    })).toMatchObject({ status: 'rejected', diagnostic: { code: 'duplicate-provider' } })
  })
})
