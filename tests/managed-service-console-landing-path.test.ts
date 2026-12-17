import { describe, expect, it, vi } from 'vitest'
import {
  isValidManagedConsoleLandingPath,
  validateManagedConsoleLandingPath,
} from '../packages/cli/src/launcher/managed-console-landing-path.js'
import {
  createManagedServiceBrowserConsoleBroker,
  MANAGED_BROWSER_CONSOLE_RESULT_SCHEMA,
  type ManagedBrowserConsoleBoundary,
} from '../packages/cli/src/launcher/managed-service-browser-console-broker.js'
import {
  createManagedServiceConsoleBroker,
  MANAGED_CONSOLE_RESULT_SCHEMA,
} from '../packages/cli/src/launcher/managed-service-console-broker.js'
import type { ManagedServiceRecord } from '../packages/cli/src/launcher/managed-service-runtime-record.js'
import { ManagedServiceSchemaRegistry } from '../packages/cli/src/launcher/managed-service-schema.js'
import { parseManagedServiceUIBindingRequest } from '../packages/cli/src/launcher/managed-service-ui-request.js'
import type { ManagedServiceUIBridgeHandler } from '../packages/cli/src/launcher/managed-service-ui-rpc.js'

const schemas = 'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/'
const backend = 'http://127.0.0.1:18300'
const webOrigin = 'http://127.0.0.1:18301'
const browserOrigin = 'http://example.cordisx-console.localhost:18302'
const ticket = 'b'.repeat(32)
const generation = 'service-one'
const owner = { pluginId: 'model-services', pluginGeneration: 'plugin-one' }
const binding = {
  bindingId: 'binding-1',
  identity: { source: 'https://example.test/source', pluginId: owner.pluginId, serviceId: 'gateway' },
  scope: { profileId: 'profile-1', generation: 'host-one' },
} as const

describe('managed console landingPath validation and forwarding', () => {
  it('accepts safe relative paths and rejects traversal, schemes, query/hash, and control chars', () => {
    for (const valid of ['/', '/providers', '/providers/aiden', '/providers/aiden-fengzili.4188', '/pools']) {
      expect(isValidManagedConsoleLandingPath(valid)).toBe(true)
      expect(validateManagedConsoleLandingPath(valid, 'landingPath')).toBe(valid)
    }
    expect(validateManagedConsoleLandingPath(undefined, 'landingPath')).toBeUndefined()

    for (
      const invalid of [
        '',
        'providers',
        '//evil.invalid/providers',
        '/providers/',
        '/.',
        '/..',
        '/providers/..',
        '/a/../b',
        '/providers/a..b',
        '/providers?x=1',
        '/providers#hash',
        'http://127.0.0.1/providers',
        '/providers\\x',
        '/providers\nnext',
        '/' + 'a'.repeat(256),
        123,
      ]
    ) {
      expect(isValidManagedConsoleLandingPath(invalid)).toBe(false)
      expect(() => validateManagedConsoleLandingPath(invalid, 'landingPath')).toThrow()
    }
  })

  it('parses optional landingPath on consoleBrowser issue and consoleView mount, rejecting invalid actions/values', () => {
    const handler = {
      token: 'secret-token',
      profileId: 'profile-1',
      generation: 'host-one',
    } as unknown as ManagedServiceUIBridgeHandler
    const base = {
      version: 1,
      token: handler.token,
      requestId: 'req-1',
      scope: { profileId: 'profile-1', runtimeGeneration: 'host-one', pluginGeneration: 'plugin-one' },
      serviceId: 'gateway',
      binding,
    }

    expect(
      parseManagedServiceUIBindingRequest(
        {
          ...base,
          operation: 'consoleBrowser',
          request: {
            action: 'issue',
            viewId: 'view-1',
            serviceGeneration: generation,
            landingPath: '/providers/aiden',
          },
        },
        handler,
        owner,
      ),
    ).toMatchObject({
      operation: 'consoleBrowser',
      request: { action: 'issue', landingPath: '/providers/aiden' },
    })

    expect(() =>
      parseManagedServiceUIBindingRequest(
        {
          ...base,
          operation: 'consoleBrowser',
          request: {
            action: 'retire',
            viewId: 'view-1',
            serviceGeneration: generation,
            landingPath: '/providers/aiden',
          },
        },
        handler,
        owner,
      )
    ).toThrow()

    expect(
      parseManagedServiceUIBindingRequest(
        {
          ...base,
          operation: 'consoleView',
          request: { action: 'mount', viewId: 'view-1', serviceGeneration: generation, landingPath: '/pools' },
        },
        handler,
        owner,
      ),
    ).toMatchObject({
      operation: 'consoleView',
      request: { action: 'mount', landingPath: '/pools' },
    })

    expect(() =>
      parseManagedServiceUIBindingRequest(
        {
          ...base,
          operation: 'consoleView',
          request: { action: 'mount', viewId: 'view-1', serviceGeneration: generation, landingPath: '/escape/../etc' },
        },
        handler,
        owner,
      )
    ).toThrow()

    expect(() =>
      parseManagedServiceUIBindingRequest(
        {
          ...base,
          operation: 'consoleView',
          request: { action: 'dispose', viewId: 'view-1', serviceGeneration: generation, landingPath: '/pools' },
        },
        handler,
        owner,
      )
    ).toThrow()
  })

  it('uses validated landingPath override in Electron managed-service-console-broker', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        contract: 'cordisx.managed-service-console-result/v1',
        status: 'prepared',
        cookie: { name: '__Host-console', value: 'c'.repeat(32), maxAgeSeconds: 600 },
      })
    )
    const record = {
      binding: {
        identity: binding.identity,
        registrationHandle: 'msr_one',
        serviceHandle: 'mss_one',
        hostGeneration: 'host-one',
        serviceGeneration: generation,
      },
      definition: {
        serviceId: 'gateway',
        httpAuthentication: { mode: 'authorization-header', scheme: 'Bearer', slot: 'key' },
        operations: [{
          operationId: 'console.session',
          method: 'POST',
          path: '/private/session',
          requestSchema: schemas + 'managed-service-console-request.v1.schema.json',
          responseSchema: MANAGED_CONSOLE_RESULT_SCHEMA,
          timeoutMs: 2000,
        }],
      },
      state: 'ready',
      health: 'ready',
      origin: backend,
      brokerHandle: 'msb_one',
      disposed: false,
      processOwnership: 'host-owned',
      child: { exitCode: null, signalCode: null },
      lifecycle: new AbortController(),
      secrets: new Map([['key', 'private-key']]),
      schemas: new ManagedServiceSchemaRegistry(),
    } as unknown as ManagedServiceRecord
    const broker = createManagedServiceConsoleBroker({
      record,
      declaration: {
        contract: 'cordisx.managed-service-console-source/v1',
        serviceId: 'gateway',
        operationId: 'console.session',
        landingPath: '/providers',
      },
      entry: {
        serviceGeneration: generation,
        timeoutMs: 100,
        read: async () => ({ status: 'available', origin: webOrigin } as const),
      },
      ownerSignal: new AbortController().signal,
      current: () => true,
      endpointOwned: origin => origin === backend,
      fetch,
      subscribe: () => () => {},
    })

    const custom = await broker.prepare(generation, new AbortController().signal, '/providers/aiden-fengzili-4188')
    expect(custom).toMatchObject({
      status: 'prepared',
      url: `${webOrigin}/providers/aiden-fengzili-4188`,
    })
    if (custom.status === 'prepared') await custom.revoke()

    const invalid = await broker.prepare(generation, new AbortController().signal, '//evil.test/providers')
    expect(invalid).toEqual({ status: 'unavailable' })
  })

  it('forwards validated landingPath in console.browser-ticket request payload', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ status: 'issued', ticket }))
    const record = {
      binding: {
        identity: binding.identity,
        registrationHandle: 'msr_one',
        serviceHandle: 'mss_one',
        hostGeneration: 'host-one',
        serviceGeneration: generation,
      },
      definition: {
        serviceId: 'gateway',
        httpAuthentication: { mode: 'authorization-header', scheme: 'Bearer', slot: 'key' },
        operations: [{
          operationId: 'console.browser-ticket',
          method: 'POST',
          path: '/private/issue',
          requestSchema: schemas + 'managed-service-browser-console-request.v1.schema.json',
          responseSchema: MANAGED_BROWSER_CONSOLE_RESULT_SCHEMA,
          timeoutMs: 2000,
        }],
      },
      state: 'ready',
      health: 'ready',
      origin: backend,
      brokerHandle: 'msb_one',
      disposed: false,
      processOwnership: 'host-owned',
      child: { exitCode: null, signalCode: null },
      lifecycle: new AbortController(),
      secrets: new Map([['key', 'private-key']]),
      schemas: new ManagedServiceSchemaRegistry(),
    } as unknown as ManagedServiceRecord
    const route = { origin: browserOrigin, admit: vi.fn(() => true), dispose: vi.fn() } as const
    const boundary = { open: vi.fn<ManagedBrowserConsoleBoundary['open']>(() => route) }
    const broker = createManagedServiceBrowserConsoleBroker({
      record,
      declaration: {
        contract: 'cordisx.managed-service-browser-console-source/v1',
        serviceId: 'gateway',
        operationId: 'console.browser-ticket',
        redeemPath: '/auth/managed-console/browser',
      },
      entry: {
        serviceGeneration: generation,
        timeoutMs: 100,
        read: async () => ({ status: 'available', origin: webOrigin } as const),
      },
      ownerSignal: new AbortController().signal,
      current: () => true,
      endpointOwned: origin => origin === backend,
      fetch,
    })

    const result = await broker.read(generation, new AbortController().signal, boundary, '/providers/aiden')
    expect(result).toMatchObject({ status: 'available' })
    const [[, init]] = fetch.mock.calls
    expect(JSON.parse(String(init?.body))).toEqual({
      binding: expect.stringMatching(/^[a-f0-9]{64}$/u),
      origin: webOrigin,
      landingPath: '/providers/aiden',
    })

    const rejected = await broker.read(generation, new AbortController().signal, boundary, '/providers/../secret')
    expect(rejected).toEqual({ status: 'unavailable', reason: 'failed' })
  })
})
