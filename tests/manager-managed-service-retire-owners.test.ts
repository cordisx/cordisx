import { expect, it, vi } from 'vitest'
import { ManagerManagedServiceWebEntry } from '../packages/cli/src/cli/manager-managed-service-web-entry.js'

it("retires only the selected plugin's pending web entry and console view", async () => {
  const controller = new AbortController()
  const origin = `http://console-${'a'.repeat(32)}.cordisx-console.localhost:12345`
  const pending = new Map<string, (value: Record<string, unknown>) => void>()
  const invoke = vi.fn(async (raw: string): Promise<Record<string, unknown>> => {
    const request = JSON.parse(raw)
    if (request.operation === 'readWebEntry') {
      return await new Promise(resolve => pending.set(request.requestId, resolve))
    }
    if (request.operation === 'cancelWebEntry') {
      const value = {
        contract: 'cordisx.managed-service-web-entry-result/v1',
        binding: request.binding,
        serviceGeneration: 'service-1',
        status: 'unavailable',
        code: 'cancelled',
      }
      pending.get(request.targetRequestId)?.({ requestId: request.targetRequestId, ok: true, value })
      return { requestId: request.requestId, ok: true, value }
    }
    if (request.operation === 'consoleBrowser' && request.request.action === 'issue') {
      return {
        requestId: request.requestId,
        ok: true,
        value: {
          status: 'available',
          binding: request.binding,
          serviceGeneration: 'service-1',
          origin,
          url: `${origin}/auth/browser?ticket=${'b'.repeat(32)}`,
        },
      }
    }
    return { requestId: request.requestId, ok: true, value: { status: 'unavailable', reason: 'cancelled' } }
  })
  let nextId = 0
  const web = new ManagerManagedServiceWebEntry({
    context: {
      profileId: 'work',
      rendererId: '1'.repeat(64),
      ownerGeneration: 'owner',
      signal: controller.signal,
      admitted: true,
    },
    runtimeGeneration: 'runtime',
    consoleOrigins: [origin],
    allocateId: () => `allocated-${++nextId}`,
    assertCurrent: () => {},
    onUncertain: () => {},
    invoke,
    sanitize: value => value as Record<string, unknown>,
  })
  const make = async (pluginId: string) => {
    const alias = {
      public: { pluginId, pluginGeneration: 'plugin-1', token: `${pluginId}-public` },
      ownerToken: `${pluginId}-private`,
    }
    const binding = {
      bindingId: `${pluginId}-service`,
      identity: { source: 'https://example.test/plugins', pluginId, serviceId: 'gateway' },
      scope: { profileId: 'work', generation: 'runtime' },
    }
    const ownerBinding = { ...binding, bindingId: `${pluginId}-web` }
    const entry = web.project(alias, 'gateway', binding, {
      contract: 'cordisx.managed-service-web-entry/v1',
      binding: ownerBinding,
      serviceGeneration: 'service-1',
      timeoutMs: 5_000,
    }, {
      contract: 'cordisx.managed-service-console/v1',
      serviceGeneration: 'service-1',
      nativeMount: false,
      browserEntry: true,
    }).webEntry!
    await web.prepareBrowser(alias, {
      operation: 'consoleBrowser',
      requestId: `${pluginId}-issue`,
      serviceId: 'gateway',
      binding,
      request: { action: 'issue', viewId: `${pluginId}-view`, serviceGeneration: 'service-1' },
    } as never).dispatch()
    const read = web.prepareWeb(alias, {
      operation: 'readWebEntry',
      requestId: `${pluginId}-read`,
      serviceId: 'gateway',
      binding: entry.binding,
      request: {
        contract: 'cordisx.managed-service-web-entry-read/v1',
        binding: entry.binding,
        serviceGeneration: 'service-1',
      },
    } as never).dispatch()
    return { alias, binding, entry, read }
  }
  const first = await make('first')
  const second = await make('second')
  const firstRead = first.read.then(() => true, () => false)
  try {
    expect(await web.retireOwners(new Set(['first']))).toBe(true)
    expect(await firstRead).toBe(false)
    const cleanup = invoke.mock.calls.map(([raw]) => JSON.parse(raw)).filter(request =>
      request.operation === 'cancelWebEntry'
      || request.operation === 'consoleBrowser' && request.request.action === 'retire'
    )
    expect(cleanup).toHaveLength(2)
    expect(cleanup.every(request => request.token === first.alias.ownerToken)).toBe(true)
    expect(() =>
      web.prepareWeb(first.alias, {
        operation: 'readWebEntry',
        requestId: 'again',
        serviceId: 'gateway',
        binding: first.entry.binding,
        request: { binding: first.entry.binding, serviceGeneration: 'service-1' },
      } as never)
    ).toThrow('MANAGED_SERVICE_UI_UNAVAILABLE')
    const ownerRequest = invoke.mock.calls.map(([raw]) => JSON.parse(raw)).find(request =>
      request.operation === 'readWebEntry' && request.token === second.alias.ownerToken
    )
    pending.get(ownerRequest.requestId)?.({
      requestId: ownerRequest.requestId,
      ok: true,
      value: {
        contract: 'cordisx.managed-service-web-entry-result/v1',
        binding: ownerRequest.binding,
        serviceGeneration: 'service-1',
        status: 'unavailable',
        code: 'cancelled',
      },
    })
    expect(await second.read).toMatchObject({ ok: true, value: { status: 'unavailable' } })
    expect(await web.retire()).toBe(true)
  } finally {
    controller.abort()
  }
})
