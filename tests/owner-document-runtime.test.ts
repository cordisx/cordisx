import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { CORDISX_OWNER_DOCUMENT_SERVICE_V1 } from '../packages/cli/src/durable-document-contracts.js'
import { OwnerDocumentStore } from '../packages/cli/src/launcher/owner-document-store.js'
import {
  createOwnerDocumentBridgeHandler,
  OwnerDocumentLeaseRegistry,
  parseOwnerDocumentBindingRequest,
} from '../packages/cli/src/launcher/owner-document-rpc.js'
import { BrowserOwnerDocumentBridge, CordisXOwnerDocumentBroker } from '../packages/cli/src/renderer/owner-documents.js'

const roots: string[] = []
const identity = { source: 'https://plugins.example/chatroom', id: 'chatroom' }
const other = { source: 'https://plugins.example/other', id: 'other' }

async function setup(generation = 'runtime-1') {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cordisx-owner-document-runtime-'))
  roots.push(home)
  const secret = 'd'.repeat(64)
  const store = new OwnerDocumentStore(home)
  let live = true
  const handler = createOwnerDocumentBridgeHandler({
    secret,
    profileId: 'work',
    generation,
    store,
    principalAllowed: principal =>
      live
      && ((principal.identity.source === identity.source && principal.identity.pluginId === identity.id)
        || (principal.identity.source === other.source && principal.identity.pluginId === other.id)),
  })
  globalThis.__cordisxOwnerDocumentRequestV1 = payload => {
    void (async () => {
      const request = parseOwnerDocumentBindingRequest(JSON.parse(payload))
      const value = request.operation === 'load' ? await handler.load(request) : await handler.replace(request)
      globalThis.__cordisxOwnerDocumentReceiveV1?.(JSON.stringify({ requestId: request.requestId, ok: true, value }))
    })()
  }
  const bridge = new BrowserOwnerDocumentBridge()
  const broker = new CordisXOwnerDocumentBroker(bridge, [
    handler.issue({ source: identity.source, pluginId: identity.id }, 'module-one'),
    handler.issue({ source: other.source, pluginId: other.id }, 'module-other'),
  ])
  return {
    home,
    store,
    broker,
    handler,
    retire: () => {
      live = false
    },
  }
}

afterEach(async () => {
  delete globalThis.__cordisxOwnerDocumentRequestV1
  delete globalThis.__cordisxOwnerDocumentReceiveV1
  await Promise.all(roots.splice(0).map(item => rm(item, { recursive: true, force: true })))
})

describe('owner document renderer client', () => {
  it('binds a narrow principal token and wire callers cannot choose owner identity or scope', async () => {
    const { broker } = await setup('runtime-fence')
    const client = broker.bind({ identity, moduleGeneration: 'module-one', active: () => true })
    expect(Object.keys(client)).toEqual([])
    expect(JSON.stringify(client)).toBe('{}')
    expect(() =>
      parseOwnerDocumentBindingRequest({
        version: 1,
        requestId: 'spoof',
        token: 'x'.repeat(64),
        operation: 'load',
        documentId: 'rooms',
        identity: { source: other.source, pluginId: other.id },
      })
    ).toThrow('identity is not supported')
    const accepted = await client.replace({
      contract: CORDISX_OWNER_DOCUMENT_SERVICE_V1,
      documentId: 'rooms',
      expectedRevision: 0,
      schemaVersion: 1,
      value: { owner: 'chatroom' },
    })
    expect(accepted.status).toBe('accepted')
    const otherClient = broker.bind({ identity: other, moduleGeneration: 'module-other', active: () => true })
    await expect(otherClient.load('rooms')).resolves.toEqual({ status: 'missing', revision: 0 })
    broker.dispose()
  })

  it('revokes exact module leases on reload and disable while rollback restores the predecessor', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'cordisx-owner-document-lease-'))
    roots.push(home)
    const leaseIdentity = { source: identity.source, pluginId: identity.id }
    const leases = new OwnerDocumentLeaseRegistry({ active: [{ ...leaseIdentity, moduleGeneration: 'module-one' }] })
    const handler = createOwnerDocumentBridgeHandler({
      secret: 'l'.repeat(64),
      profileId: 'work',
      generation: 'runtime',
      store: new OwnerDocumentStore(home),
      principalAllowed: principal => leases.allowed(principal),
    })
    const request = (token: string, requestId: string) =>
      parseOwnerDocumentBindingRequest({
        version: 1,
        requestId,
        token,
        operation: 'load',
        documentId: 'rooms',
      })
    const first = handler.issue(leaseIdentity, 'module-one')
    await expect(handler.load(request(first.token, 'first-live'))).resolves.toEqual({ status: 'missing', revision: 0 })
    leases.stage('reload', [{ ...leaseIdentity, moduleGeneration: 'module-two' }])
    await expect(handler.load(request(first.token, 'first-retired'))).resolves.toMatchObject({
      status: 'unavailable',
      code: 'stale-generation',
    })
    const second = handler.issue(leaseIdentity, 'module-two')
    await expect(handler.load(request(second.token, 'second-live'))).resolves.toEqual({
      status: 'missing',
      revision: 0,
    })
    leases.abort('reload')
    await expect(handler.load(request(first.token, 'first-restored'))).resolves.toEqual({
      status: 'missing',
      revision: 0,
    })
    await expect(handler.load(request(second.token, 'second-aborted'))).resolves.toMatchObject({
      status: 'unavailable',
      code: 'stale-generation',
    })
    leases.stage('disable', [])
    leases.commit('disable')
    await expect(handler.load(request(first.token, 'disabled'))).resolves.toMatchObject({
      status: 'unavailable',
      code: 'stale-generation',
    })
  })

  it('deep-freezes snapshots and preserves accepted after renderer retirement races the response', async () => {
    const { broker } = await setup()
    let active = true
    const client = broker.bind({ identity, moduleGeneration: 'module-one', active: () => active })
    const pending = client.transaction({
      contract: CORDISX_OWNER_DOCUMENT_SERVICE_V1,
      documentId: 'rooms',
      expectedRevision: 0,
      schemaVersion: 2,
      value: { rooms: [{ id: 'room-1' }] },
    })
    // Authority already owns linearization; renderer activity after dispatch
    // cannot turn a committed result into stale.
    await Promise.resolve()
    active = false
    const accepted = await pending
    expect(accepted).toMatchObject({ status: 'accepted', snapshot: { revision: 1 } })
    expect(Object.isFrozen(accepted)).toBe(true)
    broker.dispose()
  })

  it('reports a lost write receipt as unknown and allows the owner revision to be reloaded', async () => {
    const { broker, handler } = await setup()
    const client = broker.bind({ identity, moduleGeneration: 'module-one', active: () => true })
    globalThis.__cordisxOwnerDocumentRequestV1 = payload => {
      void (async () => {
        const request = parseOwnerDocumentBindingRequest(JSON.parse(payload))
        const value = request.operation === 'load' ? await handler.load(request) : await handler.replace(request)
        globalThis.__cordisxOwnerDocumentReceiveV1?.(JSON.stringify(
          request.operation === 'replace'
            ? { requestId: request.requestId, ok: false, error: 'receipt lost' }
            : { requestId: request.requestId, ok: true, value },
        ))
      })()
    }
    await expect(client.replace({
      contract: CORDISX_OWNER_DOCUMENT_SERVICE_V1,
      documentId: 'rooms',
      expectedRevision: 0,
      schemaVersion: 1,
      value: { committed: true },
    })).resolves.toEqual({
      status: 'unavailable',
      code: 'host-unavailable',
      diagnostic: 'owner document write result is unknown; reload before retrying',
      recoverable: false,
    })
    await expect(client.load('rooms')).resolves.toMatchObject({
      status: 'loaded',
      snapshot: { revision: 1, value: { committed: true } },
    })
    broker.dispose()
  })

  it('fences authority retirement at commit but never rewrites a completed commit to stale', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'cordisx-owner-document-fence-'))
    roots.push(home)
    let allowed = true
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    class DelayedStore extends OwnerDocumentStore {
      override async replace(input: Parameters<OwnerDocumentStore['replace']>[0]) {
        await gate
        return await super.replace(input)
      }
    }
    const delayed = new DelayedStore(home)
    const handler = createOwnerDocumentBridgeHandler({
      secret: 'f'.repeat(64),
      profileId: 'work',
      generation: 'generation-one',
      store: delayed,
      principalAllowed: principal =>
        allowed && principal.identity.source === identity.source && principal.identity.pluginId === identity.id,
    })
    const binding = handler.issue({ source: identity.source, pluginId: identity.id }, 'module-one')
    const request = parseOwnerDocumentBindingRequest({
      version: 1,
      requestId: 'retire-before-commit',
      token: binding.token,
      operation: 'replace',
      documentId: 'rooms',
      expectedRevision: 0,
      schemaVersion: 1,
      value: { state: 'planned' },
    })
    const pending = handler.replace(request)
    allowed = false
    release()
    await expect(pending).resolves.toMatchObject({ status: 'unavailable', code: 'stale-generation' })
    await expect(
      delayed.load({ profileId: 'work', identity: { source: identity.source, pluginId: identity.id } }, 'rooms'),
    )
      .resolves.toEqual({ status: 'missing', revision: 0 })

    allowed = true
    class RetireAfterCommitStore extends OwnerDocumentStore {
      override async replace(input: Parameters<OwnerDocumentStore['replace']>[0]) {
        const result = await super.replace(input)
        allowed = false
        return result
      }
    }
    const committing = new RetireAfterCommitStore(home)
    const committedHandler = createOwnerDocumentBridgeHandler({
      secret: 'a'.repeat(64),
      profileId: 'work',
      generation: 'generation-two',
      store: committing,
      principalAllowed: principal =>
        allowed && principal.identity.source === identity.source && principal.identity.pluginId === identity.id,
    })
    const committedBinding = committedHandler.issue({ source: identity.source, pluginId: identity.id }, 'module-two')
    const committedRequest = parseOwnerDocumentBindingRequest({
      ...request,
      requestId: 'retire-after-commit',
      token: committedBinding.token,
    })
    await expect(committedHandler.replace(committedRequest)).resolves.toMatchObject({
      status: 'accepted',
      snapshot: { revision: 1 },
    })
  })

  it('shares one polling watch per document and fences unsubscribe/dispose with zero late delivery', async () => {
    const { store, broker } = await setup()
    const client = broker.bind({ identity, moduleGeneration: 'module-one', active: () => true })
    const first: string[] = []
    const second: string[] = []
    const a = client.subscribe('rooms', result => first.push(result.status))
    const b = client.subscribe('rooms', result => second.push(result.status))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(first).toEqual(['missing'])
    expect(second).toEqual(['missing'])
    await store.replace({
      scope: { profileId: 'work', identity: { source: identity.source, pluginId: identity.id } },
      documentId: 'rooms',
      expectedRevision: 0,
      schemaVersion: 1,
      value: { roomId: 'one' },
    })
    await new Promise(resolve => setTimeout(resolve, 320))
    expect(first).toEqual(['missing', 'loaded'])
    expect(second).toEqual(['missing', 'loaded'])
    a()
    b()
    broker.dispose()
    await new Promise(resolve => setTimeout(resolve, 280))
    expect(first).toHaveLength(2)
    expect(second).toHaveLength(2)
  })

  it('returns typed unavailable when bridge or principal binding is absent', async () => {
    const broker = new CordisXOwnerDocumentBroker()
    const client = broker.bind({ identity, moduleGeneration: 'module-one', active: () => true })
    await expect(client.load('rooms')).resolves.toMatchObject({ status: 'unavailable', code: 'bridge-unavailable' })
    broker.dispose()
  })

  it('uses the task provider catalog when available and falls back for model-only renderers', async () => {
    const taskCatalog = { ok: true, value: { models: [{ ref: { providerId: 'openai', modelId: 'test' } }] } }
    const modelCatalog = { ok: true, value: { models: [{ ref: { providerId: 'gateway', modelId: 'test' } }] } }
    const tasks = { run: vi.fn().mockResolvedValue(taskCatalog), dispose: vi.fn() }
    const models = { list: vi.fn().mockResolvedValue(modelCatalog), dispose: vi.fn() }
    const broker = new CordisXOwnerDocumentBroker(
      undefined,
      [{
        source: identity.source,
        pluginId: identity.id,
        moduleGeneration: 'module-one',
        token: 'fixture-token',
      }],
      models as never,
      tasks as never,
    )
    expect(await broker.listModels(identity, 'module-one', 'request', {})).toEqual(taskCatalog)
    expect(models.list).not.toHaveBeenCalled()
    tasks.run.mockResolvedValueOnce({ ok: false, error: { code: 'adapter-unavailable' } })
    expect(await broker.listModels(identity, 'module-one', 'request', {})).toEqual(modelCatalog)
    tasks.run.mockResolvedValueOnce({ ok: false, error: { code: 'permission-denied' } })
    expect(await broker.listModels(identity, 'module-one', 'request', {})).toMatchObject({
      ok: false,
      error: { code: 'permission-denied' },
    })
    expect(models.list).toHaveBeenCalledTimes(1)
    broker.dispose()
  })

  it('keeps a slow shared watch single-flight', async () => {
    let requests = 0
    globalThis.__cordisxOwnerDocumentRequestV1 = () => {
      requests += 1
    }
    const bridge = new BrowserOwnerDocumentBridge()
    const broker = new CordisXOwnerDocumentBroker(bridge, [{
      source: identity.source,
      pluginId: identity.id,
      moduleGeneration: 'module-one',
      token: 'slow-token'.repeat(8),
    }])
    const firstClient = broker.bind({ identity, moduleGeneration: 'module-one', active: () => true })
    const secondClient = broker.bind({ identity, moduleGeneration: 'module-one', active: () => true })
    const a = firstClient.subscribe('rooms', () => undefined)
    const b = secondClient.subscribe('rooms', () => undefined)
    await new Promise(resolve => setTimeout(resolve, 700))
    expect(requests).toBe(1)
    a()
    b()
    broker.dispose()
  })

  it('retains a known snapshot across a short handoff but reports a sustained outage', async () => {
    vi.useFakeTimers()
    let available = true
    globalThis.__cordisxOwnerDocumentRequestV1 = payload => {
      const request = JSON.parse(payload) as { requestId: string }
      queueMicrotask(() =>
        globalThis.__cordisxOwnerDocumentReceiveV1?.(JSON.stringify({
          requestId: request.requestId,
          ok: true,
          value: available
            ? { status: 'missing', revision: 0 }
            : {
              status: 'unavailable',
              code: 'host-unavailable',
              recoverable: true,
              diagnostic: 'owner document request was rejected',
            },
        }))
      )
    }
    const bridge = new BrowserOwnerDocumentBridge(1_000)
    const statuses: string[] = []
    try {
      bridge.watch('a'.repeat(64), 'rooms', result => statuses.push(result.status), () => true)
      await vi.advanceTimersByTimeAsync(1)
      expect(statuses).toEqual(['missing'])
      available = false
      await vi.advanceTimersByTimeAsync(4_000)
      expect(statuses).toEqual(['missing'])
      available = true
      await vi.advanceTimersByTimeAsync(1_000)
      expect(statuses).toEqual(['missing'])
      available = false
      await vi.advanceTimersByTimeAsync(12_000)
      expect(statuses).toEqual(['missing', 'unavailable'])
    } finally {
      bridge.dispose()
      vi.useRealTimers()
    }
  })

  it('also waits for a fresh watch created during a handoff, then reports a lasting failure', async () => {
    vi.useFakeTimers()
    globalThis.__cordisxOwnerDocumentRequestV1 = payload => {
      const request = JSON.parse(payload) as { requestId: string }
      queueMicrotask(() =>
        globalThis.__cordisxOwnerDocumentReceiveV1?.(JSON.stringify({
          requestId: request.requestId,
          ok: true,
          value: {
            status: 'unavailable',
            code: 'host-unavailable',
            recoverable: true,
            diagnostic: 'owner document request was rejected',
          },
        }))
      )
    }
    const bridge = new BrowserOwnerDocumentBridge(1_000)
    const statuses: string[] = []
    try {
      bridge.watch('a'.repeat(64), 'rooms', result => statuses.push(result.status), () => true)
      await vi.advanceTimersByTimeAsync(9_999)
      expect(statuses).toEqual([])
      await vi.advanceTimersByTimeAsync(1_001)
      expect(statuses).toEqual(['unavailable'])
    } finally {
      bridge.dispose()
      vi.useRealTimers()
    }
  })

  it('bounds standalone document polling while still loading immediately', async () => {
    vi.useFakeTimers()
    let requests = 0
    globalThis.__cordisxOwnerDocumentRequestV1 = payload => {
      requests++
      const request = JSON.parse(payload) as { requestId: string }
      queueMicrotask(() =>
        globalThis.__cordisxOwnerDocumentReceiveV1?.(JSON.stringify({
          requestId: request.requestId,
          ok: true,
          value: { status: 'missing', revision: 0 },
        }))
      )
    }
    const bridge = new BrowserOwnerDocumentBridge(1_000)
    try {
      bridge.watch('a'.repeat(64), 'rooms', () => undefined, () => true)
      await vi.advanceTimersByTimeAsync(999)
      expect(requests).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(requests).toBe(2)
    } finally {
      bridge.dispose()
      vi.useRealTimers()
    }
  })
})
