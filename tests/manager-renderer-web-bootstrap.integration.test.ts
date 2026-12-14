import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { brotliDecompressSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { startManagerWeb } from '../packages/cli/src/cli/manager-web.js'
import { ManagerRendererSessions } from '../packages/cli/src/cli/manager-renderer-sessions.js'
import { ManagerRendererCommandPeer } from '../packages/cli/src/cli/manager-renderer-peer.js'
import { dispatchManagerRendererOperation } from '../packages/cli/src/cli/manager-renderer-rpc.js'
import { encodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { managerRendererGraphFixture } from './fixtures/manager-renderer-graph.js'

const secret = () => randomBytes(32).toString('hex')

it.each(['execute', 'plugin-review-apply'])(
  'retires a Web session when a dispatched %s result is unknown',
  async kind => {
    const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
    const authority = new ManagerRendererSessions({
      profileId: 'fixture',
      ownerGeneration: 'generation',
      ownerCurrent: () => true,
      authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
      channels: new Map([['plugin-management', {
        prepare: payload => {
          const operation = JSON.parse(String(payload)) as { operation: { kind: string }; requestId: string }
          return operation.operation.kind === 'query'
            ? { mode: 'read' as const, dispatch: async () => ({ requestId: operation.requestId, ok: true, value: {} }) }
            : {
              mode: 'write' as const,
              dispatch: async () => {
                throw new Error('lost after dispatch')
              },
            }
        },
      }]]),
    })
    const web = await startManagerWeb({
      appId: 'codisx',
      profileId: 'fixture',
      generation: 'generation',
      isCurrent: async () => true,
      request: async operation => await dispatchManagerRendererOperation(authority, operation),
    }, { rendererGateway: gateway })
    const origin = new URL(web.url).origin
    const post = async (route: string, data: unknown, token?: string) =>
      await fetch(origin + route, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(data),
      })
    try {
      const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
      const token = (await session.json() as { token: string }).token
      expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
      const send = async (operation: string) =>
        await post('/api/renderer/binding', {
          channel: 'plugin-management',
          payload: JSON.stringify({ requestId: 'fixture', operation: { kind: operation } }),
        }, token)
      expect((await send('query')).status).toBe(200)
      const unknown = await send(kind)
      expect(unknown.status).toBe(503)
      expect(await unknown.json()).toEqual({ error: 'OPERATION_RESULT_UNKNOWN' })
      expect((await send('query')).status).toBe(401)
    } finally {
      authority.dispose()
      await web.close()
    }
  },
  15_000,
)

it('admits the owner document channel and forwards only valid document operations', async () => {
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([
      ['plugin-management', {
        prepare: () => {
          throw new Error('unused')
        },
      }],
      ['owner-document', {
        prepare: payload => {
          const request = JSON.parse(String(payload)) as { requestId: string; operation: string }
          return {
            mode: request.operation === 'load' ? 'read' as const : 'write' as const,
            dispatch: async () => ({ requestId: request.requestId, ok: true, value: request.operation }),
          }
        },
      }],
    ]),
  })
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => true,
    request: async operation => await dispatchManagerRendererOperation(authority, operation),
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string) =>
    await fetch(origin + route, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(data),
    })
  try {
    const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
    const token = (await session.json() as { token: string }).token
    const opened = await post('/api/renderer/open', {}, token)
    expect(opened.status).toBe(200)
    expect((await opened.json() as { channels: string[] }).channels).toContain('owner-document')
    for (const operation of ['load', 'replace']) {
      const response = await post('/api/renderer/binding', {
        channel: 'owner-document',
        payload: JSON.stringify({ requestId: 'document-1', operation }),
      }, token)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ ok: true, value: operation })
    }
    expect(
      (await post('/api/renderer/binding', {
        channel: 'owner-document',
        payload: JSON.stringify({ requestId: 'document-1', operation: 'delete' }),
      }, token)).status,
    ).toBe(400)
  } finally {
    authority.dispose()
    await web.close()
  }
})

it('opens a new Manager after earlier retired sessions filled the legacy owner limit', async () => {
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([['plugin-management', {
      prepare: () => {
        throw new Error('unused')
      },
    }]]),
  })
  for (let index = 0; index < 4096; index++) {
    expect(await authority.revoke(gateway, 'f' + index.toString(16).padStart(63, '0'))).toBe(true)
  }
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => true,
    request: async operation => await dispatchManagerRendererOperation(authority, operation),
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string) =>
    await fetch(origin + route, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(data),
    })
  try {
    const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
    const token = (await session.json() as { token: string }).token
    expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
  } finally {
    authority.dispose()
    await web.close()
  }
})

it('rejects a refresh while an owner permission write is still in flight', async () => {
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => entered = resolve)
  const pending = new Promise<void>(resolve => release = resolve)
  let writes = 0
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([
      ['plugin-management', {
        prepare: () => {
          throw new Error('unused')
        },
      }],
      ['permission-policy', {
        prepare: payload => ({
          mode: 'write' as const,
          dispatch: async () => {
            writes++
            entered()
            await pending
            return { requestId: JSON.parse(String(payload)).requestId, ok: true, value: 'saved' }
          },
        }),
      }],
    ]),
  })
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => true,
    request: async operation => await dispatchManagerRendererOperation(authority, operation),
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string, cookie?: string) =>
    await fetch(origin + route, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(data),
    })
  try {
    const opened = await post('/api/session', { token: new URL(web.url).hash.slice(1), resume: true })
    const session = await opened.json() as { token: string; resumeId: string }
    const cookie = opened.headers.get('set-cookie')!.split(';')[0]!
    expect((await post('/api/renderer/open', {}, session.token)).status).toBe(200)
    const write = post('/api/renderer/binding', {
      channel: 'permission-policy',
      payload: JSON.stringify({ requestId: 'pending-policy' }),
    }, session.token)
    await started
    const closing = post('/api/renderer/close', { preserveResume: true }, session.token)
    let resumed = false
    const recovery = post(`/api/session/resume/${session.resumeId}`, { attempt: secret() }, undefined, cookie)
      .then(response => {
        resumed = true
        return response
      })
    await vi.waitFor(() => expect(authority.mutationAvailability()).not.toBe('available'))
    expect(resumed).toBe(false)
    release()
    expect((await closing).status).toBe(503)
    expect((await recovery).status).toBe(401)
    await write
    expect(writes).toBe(1)
    expect(await authority.open(gateway, secret())).toBeUndefined()
  } finally {
    release()
    authority.dispose()
    await web.close()
  }
}, 15_000)

it('yields observation HTTP requests while retaining one authenticated owner call', async () => {
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  let release!: () => void
  const pending = new Promise<void>(resolve => {
    release = resolve
  })
  let calls = 0
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([
      ['plugin-management', {
        prepare: () => {
          throw new Error('unused')
        },
      }],
      ['managed-service-ui', {
        prepare(payload) {
          const request = JSON.parse(String(payload)) as { requestId: string }
          return {
            mode: 'read',
            longLivedRead: true,
            dispatch: async () => {
              calls++
              await pending
              return { requestId: request.requestId, ok: true, value: 'event' }
            },
          }
        },
      }],
    ]),
  })
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => true,
    request: async operation => await dispatchManagerRendererOperation(authority, operation),
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string) =>
    await fetch(origin + route, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(data),
    })
  try {
    const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
    const token = (await session.json() as { token: string }).token
    expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
    const input = { channel: 'managed-service-ui', payload: JSON.stringify({ requestId: 'watch', operation: 'next' }) }
    expect((await post('/api/renderer/binding', input, token)).status).toBe(202)
    expect((await post('/api/renderer/binding', input, token)).status).toBe(202)
    expect(calls).toBe(1)
    expect(
      (await post('/api/renderer/binding', {
        ...input,
        payload: JSON.stringify({ requestId: 'watch', operation: 'closed' }),
      }, token)).status,
    ).toBe(503)
    release()
    const completed = await post('/api/renderer/binding', input, token)
    expect(completed.status).toBe(200)
    expect(await completed.json()).toEqual({ requestId: 'watch', ok: true, value: 'event' })
    expect(calls).toBe(1)
  } finally {
    release()
    authority.dispose()
    await web.close()
  }
}, 15_000)

it.each(['authenticate', 'logout', 'toggleAccount'] as const)(
  'retires a browser session when a managed-service %s result is unknown',
  async operation => {
    const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
    const authority = new ManagerRendererSessions({
      profileId: 'fixture',
      ownerGeneration: 'generation',
      ownerCurrent: () => true,
      authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
      channels: new Map([['plugin-management', {
        prepare: () => {
          throw new Error('unused')
        },
      }], ['managed-service-ui', {
        prepare: () => ({
          mode: 'write' as const,
          dispatch: async () => {
            throw new Error('response lost after dispatch')
          },
        }),
      }]]),
    })
    const web = await startManagerWeb({
      appId: 'codex',
      profileId: 'fixture',
      generation: 'generation',
      isCurrent: async () => true,
      request: async operation => await dispatchManagerRendererOperation(authority, operation),
    }, { rendererGateway: gateway })
    const origin = new URL(web.url).origin
    const post = async (route: string, data: unknown, token?: string) =>
      await fetch(origin + route, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(data),
      })
    try {
      const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
      const token = (await session.json() as { token: string }).token
      expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
      const input = {
        channel: 'managed-service-ui',
        payload: JSON.stringify({ requestId: 'action', operation }),
      }
      const result = await post('/api/renderer/binding', input, token)
      expect(result.status).toBe(503)
      expect(await result.json()).toEqual({ error: 'OPERATION_RESULT_UNKNOWN' })
      expect((await post('/api/renderer/binding', input, token)).status).toBe(401)
    } finally {
      authority.dispose()
      await web.close()
    }
  },
)

it('returns a definite busy response when an account toggle has not been dispatched', async () => {
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  let writes = 0
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([['plugin-management', {
      prepare: () => {
        throw new Error('unused')
      },
    }], ['managed-service-ui', {
      prepare: payload => ({
        mode: 'write' as const,
        dispatch: async () => {
          writes++
          const request = JSON.parse(String(payload)) as { requestId: string }
          return { requestId: request.requestId, ok: true, value: { status: 'accepted' } }
        },
      }),
    }]]),
  })
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => true,
    request: async operation => await dispatchManagerRendererOperation(authority, operation),
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string) =>
    await fetch(origin + route, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(data),
    })
  try {
    const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
    const token = (await session.json() as { token: string }).token
    expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
    const fence = await authority.suspendMutations()
    const payload = {
      channel: 'managed-service-ui',
      payload: JSON.stringify({ requestId: 'toggle-1', operation: 'toggleAccount' }),
    }
    const blocked = await post('/api/renderer/binding', payload, token)
    expect(blocked.status).toBe(200)
    expect(await blocked.json()).toEqual({ requestId: 'toggle-1', ok: false, code: 'owner-unavailable' })
    expect(writes).toBe(0)
    expect(fence.release()).toBe(true)
    const retried = await post('/api/renderer/binding', payload, token)
    expect(retried.status).toBe(200)
    expect(writes).toBe(1)
  } finally {
    authority.dispose()
    await web.close()
  }
}, 15_000)

it('distinguishes an undispatched permission decision from an uncertain write', async () => {
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  let writes = 0
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([['plugin-management', {
      prepare: () => {
        throw new Error('unused')
      },
    }], ['permission-policy', {
      prepare: payload => ({
        mode: 'write' as const,
        dispatch: async () => {
          writes++
          const request = JSON.parse(String(payload)) as { requestId: string }
          if (request.requestId === 'unknown') throw new Error('lost after dispatch')
          return { requestId: request.requestId, ok: true, value: [] }
        },
      }),
    }]]),
  })
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => true,
    request: async operation => await dispatchManagerRendererOperation(authority, operation),
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string) =>
    await fetch(origin + route, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(data),
    })
  try {
    const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
    const token = (await session.json() as { token: string }).token
    expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
    const fence = await authority.suspendMutations()
    const payload = { channel: 'permission-policy', payload: JSON.stringify({ requestId: 'policy' }) }
    const blocked = await post('/api/renderer/binding', payload, token)
    expect(blocked.status).toBe(503)
    expect(await blocked.json()).toEqual({ error: 'PERMISSION_WRITE_NOT_DISPATCHED' })
    expect(writes).toBe(0)
    expect(fence.release()).toBe(true)
    expect((await post('/api/renderer/binding', payload, token)).status).toBe(200)
    expect(writes).toBe(1)
    const uncertain = await post('/api/renderer/binding', {
      channel: 'permission-policy',
      payload: JSON.stringify({ requestId: 'unknown' }),
    }, token)
    expect(uncertain.status).toBe(503)
    expect(await uncertain.json()).toEqual({ error: 'OPERATION_RESULT_UNKNOWN' })
    expect((await post('/api/renderer/binding', payload, token)).status).toBe(401)
  } finally {
    authority.dispose()
    await web.close()
  }
}, 15_000)

it('returns a known Desktop configuration rejection when the owner blocks a write before dispatch', async () => {
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  let writes = 0
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([['plugin-management', {
      prepare: () => {
        throw new Error('unused')
      },
    }], ['desktop-package-config', {
      prepare: payload => ({
        mode: 'write' as const,
        dispatch: async () => {
          writes++
          const request = JSON.parse(String(payload)) as { requestId: string }
          return { requestId: request.requestId, ok: true, value: { status: 'applied', revision: 2 } }
        },
      }),
    }]]),
  })
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => true,
    request: async operation => await dispatchManagerRendererOperation(authority, operation),
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string) =>
    await fetch(origin + route, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(data),
    })
  try {
    const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
    const token = (await session.json() as { token: string }).token
    expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
    const fence = await authority.suspendMutations()
    const payload = { channel: 'desktop-package-config', payload: JSON.stringify({ requestId: 'config-1' }) }
    const blocked = await post('/api/renderer/binding', payload, token)
    expect(blocked.status).toBe(200)
    expect(await blocked.json()).toEqual({
      requestId: 'config-1',
      ok: true,
      value: { status: 'rejected', reason: 'busy' },
    })
    expect(writes).toBe(0)
    expect(fence.release()).toBe(true)
    const retried = await post('/api/renderer/binding', payload, token)
    expect(retried.status).toBe(200)
    expect(writes).toBe(1)
  } finally {
    authority.dispose()
    await web.close()
  }
}, 15_000)

it('bootstraps two authenticated renderer sessions without exposing private graphs or grants', async () => {
  const fixture = await managerRendererGraphFixture()
  const lease = await fixture.lease('generation')
  const privateGraph = {
    leaseId: lease.leaseId,
    pluginId: lease.pluginId,
    moduleGeneration: lease.moduleGeneration,
    baseUrl: lease.baseUrl,
    entryUrl: lease.entryUrl,
    initialStyleUrls: lease.initialStyleUrls,
  }
  const bundle = await encodeManagerRendererBundle(Buffer.from('export const ready = true'))
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  let ownerCurrent = true
  let interruptNextStatus = false
  let interruptedStatuses = 0
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => ownerCurrent,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([
      ['plugin-management', {
        prepare: () => {
          throw new Error('unused')
        },
      }],
      ['channel-credentials', {
        prepare(payload) {
          const request = JSON.parse(String(payload)) as { requestId: string; operation: string }
          return {
            mode: 'write',
            dispatch: async () => {
              if (request.operation === 'commit') throw new Error('synthetic unknown result')
              return { requestId: request.requestId, ok: true, value: { status: 'applied', code: 'CAPTURED' } }
            },
          }
        },
      }],
      ['manager-bootstrap', {
        prepare(payload) {
          const input = payload as { action: string; graphs?: unknown[] }
          return {
            mode: 'read',
            dispatch: async () =>
              input.action === 'status'
                ? { status: 'ok', current: true }
                : input.action === 'prepare'
                ? { status: 'ok', snapshot: {}, privateGraphs: [privateGraph] }
                : { status: 'ok', bundle, initialGraphs: input.graphs },
          }
        },
      }],
    ]),
    participant: {
      create({ handle, browserSessionId }) {
        return new ManagerRendererCommandPeer({
          scope: { homeDigest: 'a'.repeat(64), ownerAppId: 'codex', profileId: 'fixture', generation: 'generation' },
          identity: {
            appId: 'codex',
            adapterId: 'manager',
            rendererId: handle.rendererId,
            pid: gateway.pid,
            processStartedAt: gateway.processStartedAt,
          },
          sessionId: browserSessionId,
        })
      },
      attach: async () => {},
    },
  })
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => ownerCurrent,
    request: async operation => {
      if (
        interruptNextStatus && operation.kind === 'manager-renderer' && operation.action === 'call'
        && operation.channel === 'manager-bootstrap' && operation.payload !== null
        && typeof operation.payload === 'object' && 'action' in operation.payload
        && operation.payload.action === 'status'
      ) {
        interruptNextStatus = false
        interruptedStatuses++
        throw new Error('temporary owner RPC transport failure')
      }
      return await dispatchManagerRendererOperation(authority, operation)
    },
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string) => {
    const response = await fetch(`${origin}${route}`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(data),
    })
    return { status: response.status, body: await response.json() }
  }
  const open = async (url: string) => {
    const token = (await post('/api/session', { token: new URL(url).hash.slice(1) })).body.token as string
    const opened = await post('/api/renderer/open', {}, token)
    expect(opened.body).toMatchObject({ status: 'ok', commands: true })
    expect(await post('/api/renderer/session', {}, token)).toMatchObject({
      status: 200,
      body: { current: true, rendererId: opened.body.rendererId },
    })
    return token
  }
  try {
    const html = await (await fetch(`${origin}/?host=1`)).text()
    expect(html).toContain('/manager-standalone.js')
    expect(html).not.toContain('/manager.js')
    expect((await fetch(`${origin}/manager-resource-worker.js`)).status).toBe(200)
    const first = await open(web.url)
    const second = await open(web.issueUrl())
    expect(await post('/api/renderer/bootstrap', { graphs: [privateGraph] }, first)).toMatchObject({ status: 400 })
    const firstBootstrap = await post('/api/renderer/bootstrap', {}, first)
    const secondBootstrap = await post('/api/renderer/bootstrap', {}, second)
    expect(firstBootstrap.status).toBe(200)
    expect(secondBootstrap.status).toBe(200)
    const firstGraph = firstBootstrap.body.initialGraphs[0]
    const secondGraph = secondBootstrap.body.initialGraphs[0]
    expect(firstGraph.baseUrl).toBe(secondGraph.baseUrl)
    expect(firstGraph.leaseId).not.toBe(secondGraph.leaseId)
    for (const hidden of [lease.baseUrl, lease.leaseId, gateway.instanceToken, first]) {
      expect(JSON.stringify(firstBootstrap.body)).not.toContain(hidden)
    }
    const fetchResource = (token: string, url: string) => fetch(url, { headers: { authorization: `Bearer ${token}` } })
    expect(await (await fetchResource(first, `${origin}/api/renderer/bundle.js`)).text())
      .toBe('export const ready = true')
    const rawBundle = async (headers: Record<string, string>, method = 'GET') =>
      await new Promise<{ status?: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }>(
        (resolve, reject) => {
          const request = httpRequest(`${origin}/api/renderer/bundle.js`, {
            method,
            headers: { authorization: `Bearer ${first}`, ...headers },
          }, response => {
            const chunks: Buffer[] = []
            response.on('data', chunk => chunks.push(Buffer.from(chunk)))
            response.on(
              'end',
              () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }),
            )
          })
          request.on('error', reject).end()
        },
      )
    const legacy = await rawBundle({ 'accept-encoding': 'br' })
    expect(legacy.headers['content-encoding']).toBeUndefined()
    expect(legacy.body.toString()).toBe('export const ready = true')
    const compressed = await rawBundle({ 'accept-encoding': 'gzip, br', 'x-cordisx-resource-encoding': 'br-v1' })
    expect(compressed.status).toBe(200)
    expect(compressed.headers['content-encoding']).toBe('br')
    expect(compressed.headers['x-cordisx-decoded-length']).toBe(String(Buffer.byteLength('export const ready = true')))
    expect(Number(compressed.headers['content-length'])).toBe(compressed.body.length)
    expect(brotliDecompressSync(compressed.body).toString()).toBe('export const ready = true')
    const rejectedEncoding = await rawBundle({ 'accept-encoding': 'br;q=0', 'x-cordisx-resource-encoding': 'br-v1' })
    expect(rejectedEncoding.headers['content-encoding']).toBeUndefined()
    expect(rejectedEncoding.body.toString()).toBe('export const ready = true')
    const head = await rawBundle({ 'accept-encoding': 'br', 'x-cordisx-resource-encoding': 'br-v1' }, 'HEAD')
    expect(head.headers['content-encoding']).toBe('br')
    expect(Number(head.headers['content-length'])).toBe(compressed.body.length)
    expect(head.body.length).toBe(0)
    expect(await (await fetchResource(first, firstGraph.entryUrl)).text()).toBe(fixture.source)
    expect((await fetchResource(second, `${origin}/api/renderer/graphs/${'f'.repeat(64)}/module.js`)).status).toBe(404)
    interruptNextStatus = true
    expect(await post('/api/renderer/session', {}, second)).toMatchObject({
      status: 200,
      body: { current: true },
    })
    expect(interruptedStatuses).toBe(1)
    expect((await fetchResource(second, secondGraph.entryUrl)).status).toBe(200)
    expect((await fetch(`${origin}/api/renderer/bundle.js`)).status).toBe(401)
    expect(await post('/api/renderer/close', {}, first)).toMatchObject({ status: 200, body: { closed: true } })
    expect(await post('/api/renderer/close', {}, first)).toMatchObject({ status: 200, body: { closed: true } })
    expect((await fetchResource(first, firstGraph.entryUrl)).status).toBe(401)
    expect((await fetchResource(second, secondGraph.entryUrl)).status).toBe(200)
    const credentialSession = await open(web.issueUrl())
    expect(
      await post('/api/renderer/binding', {
        channel: 'channel-credentials',
        payload: JSON.stringify({ requestId: 'capture', operation: 'capture' }),
      }, credentialSession),
    ).toMatchObject({ status: 200, body: { value: { status: 'applied' } } })
    expect(
      await post('/api/renderer/binding', {
        channel: 'channel-credentials',
        payload: JSON.stringify({ requestId: 'commit', operation: 'commit' }),
      }, credentialSession),
    ).toMatchObject({ status: 503, body: { error: 'OPERATION_RESULT_UNKNOWN' } })
    expect((await post('/api/renderer/session', {}, credentialSession)).status).toBe(401)
    ownerCurrent = false
    expect((await fetchResource(second, `${origin}/api/renderer/bundle.js`)).status).toBe(401)
  } finally {
    authority.dispose()
    await web.close()
    await fixture.close()
  }
}, 30_000)

it('retires a Manager when a credential write loses its browser response', async () => {
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>(resolve => entered = resolve)
  const finished = new Promise<void>(resolve => release = resolve)
  const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
  const authority = new ManagerRendererSessions({
    profileId: 'fixture',
    ownerGeneration: 'generation',
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    channels: new Map([
      ['plugin-management', {
        prepare: () => {
          throw new Error('unused')
        },
      }],
      ['channel-credentials', {
        prepare: () => ({
          mode: 'write' as const,
          dispatch: async () => {
            entered()
            await finished
            return { requestId: 'capture', ok: true }
          },
        }),
      }],
    ]),
  })
  const web = await startManagerWeb({
    appId: 'codex',
    profileId: 'fixture',
    generation: 'generation',
    isCurrent: async () => true,
    request: async operation => await dispatchManagerRendererOperation(authority, operation),
  }, { rendererGateway: gateway })
  const origin = new URL(web.url).origin
  const post = async (route: string, data: unknown, token?: string, signal?: AbortSignal) =>
    await fetch(`${origin}${route}`, {
      method: 'POST',
      signal,
      headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(data),
    })
  try {
    const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
    const token = (await session.json() as { token: string }).token
    expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
    const abort = new AbortController()
    const pending = post(
      '/api/renderer/binding',
      {
        channel: 'channel-credentials',
        payload: JSON.stringify({ requestId: 'capture', operation: 'capture' }),
      },
      token,
      abort.signal,
    ).catch(() => undefined)
    await started
    abort.abort()
    await pending
    await expect.poll(() => authority.mutationAvailability(), { timeout: 5_000 }).not.toBe('available')
    release()
    expect((await post('/api/renderer/session', {}, token)).status).toBe(401)
  } finally {
    release()
    authority.dispose()
    await web.close()
  }
}, 15_000)

it.each(['channel-credentials', 'desktop-package-config'] as const)(
  'retires a Manager when the owner transport fails during a %s write',
  async channel => {
    const gateway = { pid: 42, processStartedAt: 'fixture', instanceToken: secret() }
    const authority = new ManagerRendererSessions({
      profileId: 'fixture',
      ownerGeneration: 'generation',
      ownerCurrent: () => true,
      authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
      channels: new Map([
        ['plugin-management', {
          prepare: () => {
            throw new Error('unused')
          },
        }],
        [channel, { prepare: () => ({ mode: 'write' as const, dispatch: async () => ({}) }) }],
      ]),
    })
    const web = await startManagerWeb({
      appId: 'codex',
      profileId: 'fixture',
      generation: 'generation',
      isCurrent: async () => true,
      request: async operation => {
        if (operation.kind === 'manager-renderer' && operation.action === 'call') {
          throw new Error('synthetic transport failure')
        }
        return await dispatchManagerRendererOperation(authority, operation)
      },
    }, { rendererGateway: gateway })
    const origin = new URL(web.url).origin
    const post = async (route: string, data: unknown, token?: string) =>
      await fetch(`${origin}${route}`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(data),
      })
    try {
      const session = await post('/api/session', { token: new URL(web.url).hash.slice(1) })
      const token = (await session.json() as { token: string }).token
      expect((await post('/api/renderer/open', {}, token)).status).toBe(200)
      const result = await post('/api/renderer/binding', {
        channel,
        payload: JSON.stringify({ requestId: 'commit', operation: 'commit' }),
      }, token)
      expect(result.status).toBe(503)
      expect(await result.json()).toEqual({ error: 'OPERATION_RESULT_UNKNOWN' })
      expect((await post('/api/renderer/session', {}, token)).status).toBe(401)
    } finally {
      authority.dispose()
      await web.close()
    }
  },
  15_000,
)
