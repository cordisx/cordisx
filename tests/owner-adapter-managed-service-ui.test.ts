import { expect, it, vi } from 'vitest'
import { createManagerManagedServiceUIBridge } from '../packages/cli/src/cli/manager-managed-service-ui.js'
import {
  createOwnerAdapterManagedServiceUI,
  projectOwnerManagedServiceUI,
} from '../packages/cli/src/cli/owner-adapter-managed-service-ui.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { projectInitialManagedServiceUI } from '../packages/cli/src/cli/service-renderer-managed-initial.js'
import {
  createNativeManagedServiceUIBinding,
  parseNativeManagedServiceCapabilities,
} from '../packages/cli/src/cli/owner-adapter-native-managed-ui.js'

it('only omits service UI projection for a native adapter without a UI session', async () => {
  const bridge = {
    hasRendererSession: vi.fn(() => false),
    projectTransition: vi.fn(async () => {
      throw new Error('stage unavailable')
    }),
  }
  const owners = new Map<string, string>()
  const mutation = {} as never
  expect(await projectOwnerManagedServiceUI(bridge, mutation, 'native', owners, true)).toEqual([])
  expect(bridge.projectTransition).not.toHaveBeenCalled()
  await expect(projectOwnerManagedServiceUI(bridge, mutation, 'web', owners, false)).rejects.toThrow(
    'stage unavailable',
  )
  bridge.hasRendererSession.mockReturnValue(true)
  await expect(projectOwnerManagedServiceUI(bridge, mutation, 'native', owners, true)).rejects.toThrow(
    'stage unavailable',
  )
  expect(bridge.projectTransition).toHaveBeenCalledTimes(2)
})

it('lets the attached Codex adapter read only its staged service through the owner reservation', async () => {
  const profileId = 'work', generation = 'launch'
  const active = {
    $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
    schemaVersion: 1 as const,
    recordKind: 'active' as const,
    profileId,
    runtimeGeneration: generation,
    revision: 0,
    lastGoodRevision: 0,
    plugins: [],
  }
  const owner = { pluginId: 'demo', pluginGeneration: 'module-1', token: `private-${'x'.repeat(48)}` }
  const binding = {
    bindingId: 'binding-1',
    identity: { source: 'https://example.test/demo', pluginId: 'demo', serviceId: 'gateway' },
    scope: { profileId, generation },
  }
  let capabilities: (typeof owner)[] = []
  let epoch = 1
  const bridge = createManagerManagedServiceUIBridge({
    profileId,
    runtimeGeneration: generation,
    ownerGeneration: generation,
    ownerCurrent: () => true,
    readLifecycleFence: () => epoch,
    runtime: {
      capabilities: () => capabilities,
      reserveManagedServiceUIContinuity: () => ({ finish: () => ++epoch, cancel: () => true }),
      managedServiceUI: {
        handleBindingValue: async value => {
          const parsed = JSON.parse(value)
          if (parsed.token !== owner.token) throw new Error('unknown owner')
          return {
            requestId: parsed.requestId,
            ok: true,
            value: {
              status: 'available',
              service: {
                $schema: 'https://example.test/service',
                contract: 'cordisx.managed-service/v1',
                schemaVersion: 1,
                binding,
                capabilities: { logout: false, readCatalog: false },
              },
            },
          }
        },
      },
    },
  })
  const handler = createOwnerAdapterManagedServiceUI({
    profileId,
    generation,
    snapshot: () => ({ active }),
    capabilities: () => capabilities,
    bridge,
  })
  const sessions = new OwnerAdapterSessions({
    scope: { homeDigest: 'a'.repeat(64), ownerAppId: 'codex', profileId, generation },
    adapter: { appId: 'codex', adapterId: 'codex-desktop' },
    snapshot: () => ({ active, registryEpoch: 0 }),
    attach: async () => {},
    ownerCurrent: () => true,
    identify: async () => 'alive',
    management: handler,
    isTransitionRead: (raw, rendererId, signal) =>
      bridge.isTransitionRead(
        (raw as { payload: unknown }).payload,
        { profileId, ownerGeneration: generation, rendererId, signal },
      ),
  })
  try {
    const client = (await sessions.open({ pid: 123, processStartedAt: 'start' }))!
    const call = (operation: unknown) => sessions.requestManagement(client.sessionId, client.grant, operation)
    expect(await call({ kind: 'managed-ui-bootstrap' })).toEqual({ available: true, value: [] })
    expect(await sessions.admit(client.sessionId, client.grant)).toBe(true)
    const nativeReservation = await sessions.reserveForLifecycle()
    const held = await bridge.reserveTransition(undefined, { transactionId: 'install', affectedPluginIds: ['demo'] })
    const candidate = {
      ...active,
      recordKind: 'candidate',
      transactionId: 'install',
      revision: 1,
      lastGoodRevision: 0,
      plugins: [{ id: 'demo', enabled: true, moduleGeneration: 'module-1' }],
    }
    const [alias] = await bridge.projectTransition(
      {
        transactionId: 'install',
        operation: 'install',
        previous: active,
        candidate,
        targetId: 'demo',
        affectedPluginIds: ['demo'],
        managedServiceUICapabilities: [owner],
      } as never,
      client.rendererId,
      new Map([['demo', 'module-1']]),
    )
    const read = JSON.stringify({
      version: 1,
      token: alias!.token,
      requestId: 'candidate-read',
      operation: 'get',
      serviceId: 'gateway',
      scope: { profileId, runtimeGeneration: generation, pluginGeneration: 'module-1' },
    })
    expect(await call({ kind: 'managed-ui-read', payload: read })).toMatchObject({
      available: true,
      value: { ok: true },
    })
    expect(
      await call({
        kind: 'managed-ui-read',
        payload: JSON.stringify({
          ...JSON.parse(read),
          operation: 'authenticate',
        }),
      }),
    ).toEqual({ available: false })
    capabilities = [owner]
    expect(held.resume()).toBe(true)
    expect(nativeReservation.release()).toBe(true)
    expect(await call({ kind: 'managed-ui-read', payload: read })).toMatchObject({
      available: true,
      value: { ok: true },
    })
  } finally {
    sessions.close()
    bridge.dispose()
  }
})

it('issues per-adapter aliases for active packages and reads through the owner', async () => {
  const token = 'owner-private-' + 'a'.repeat(64)
  const capabilities = [{ pluginId: 'demo', pluginGeneration: 'module-1', token, startup: true as const }]
  const active = {
    profileId: 'work',
    runtimeGeneration: 'launch',
    plugins: [{ id: 'demo', enabled: true, moduleGeneration: 'module-1' }],
  } as never
  const binding = {
    bindingId: 'binding-1',
    identity: { source: 'https://example.test/demo', pluginId: 'demo', serviceId: 'gateway' },
    scope: { profileId: 'work', generation: 'launch' },
  }
  const read = vi.fn(async (value: string) => ({
    requestId: (JSON.parse(value) as { requestId: string }).requestId,
    ok: true,
    value: {
      status: 'available',
      service: {
        $schema: 'https://example.test/service',
        contract: 'cordisx.managed-service/v1',
        schemaVersion: 1,
        binding,
        capabilities: { logout: false, readCatalog: true },
      },
    },
  }))
  const bridge = createManagerManagedServiceUIBridge({
    profileId: 'work',
    runtimeGeneration: 'launch',
    ownerGeneration: 'launch',
    ownerCurrent: () => true,
    readLifecycleFence: () => 1,
    runtime: { capabilities: () => capabilities, managedServiceUI: { handleBindingValue: read } },
  })
  const handler = createOwnerAdapterManagedServiceUI({
    profileId: 'work',
    generation: 'launch',
    snapshot: () => ({ active }),
    capabilities: () => capabilities,
    bridge,
  })
  const context = (id: string, signal = new AbortController().signal) => ({
    rendererId: id.repeat(64),
    signal,
    secret: 'unused',
    current: () => true,
    live: () => true,
  })
  const firstController = new AbortController()
  const first = context('1', firstController.signal), second = context('2')
  try {
    const a = parseNativeManagedServiceCapabilities(await handler({ kind: 'managed-ui-bootstrap' }, first), active)
    const b = parseNativeManagedServiceCapabilities(await handler({ kind: 'managed-ui-bootstrap' }, second), active)
    expect(a).toHaveLength(1)
    expect(a[0]!.token).not.toBe(token)
    expect(a[0]!.token).not.toBe(b[0]!.token)
    const payload = JSON.stringify({
      version: 1,
      token: a[0]!.token,
      requestId: 'read-1',
      operation: 'get',
      scope: { profileId: 'work', runtimeGeneration: 'launch', pluginGeneration: 'module-1' },
      serviceId: 'gateway',
    })
    expect(await handler({ kind: 'managed-ui-read', payload }, first)).toMatchObject({ requestId: 'read-1', ok: true })
    expect(JSON.parse(read.mock.calls[0]![0]).token).toBe(token)
    await expect(handler({ kind: 'managed-ui-read', payload }, second)).rejects.toThrow()
    firstController.abort()
    await expect(handler({ kind: 'managed-ui-read', payload }, first)).rejects.toThrow()
    const replacement = parseNativeManagedServiceCapabilities(
      await handler({ kind: 'managed-ui-bootstrap' }, context('3')),
      active,
    )
    expect(replacement[0]!.token).not.toBe(a[0]!.token)
    expect(() => parseNativeManagedServiceCapabilities([{ ...a[0], pluginGeneration: 'stale' }], active)).toThrow()
    expect(() => parseNativeManagedServiceCapabilities([{ ...a[0], token }], active)).toThrow()
  } finally {
    bridge.dispose()
  }
})

it('never dispatches a service action through the native read bridge', async () => {
  const dispatch = vi.fn(async () => ({}))
  const handler = createOwnerAdapterManagedServiceUI({
    profileId: 'work',
    generation: 'launch',
    snapshot: () => ({ active: {} as never }),
    capabilities: () => [],
    bridge: { channel: { prepare: () => ({ mode: 'write', dispatch }) } } as never,
  })
  await expect(handler({ kind: 'managed-ui-read', payload: '{}' }, {
    rendererId: '1'.repeat(64),
    signal: new AbortController().signal,
    secret: 'unused',
    current: () => true,
    live: () => true,
  })).rejects.toThrow('adapter-managed-ui-unavailable')
  expect(dispatch).not.toHaveBeenCalled()
})

it('keeps an empty adapter-scoped bridge ready before any service plugin is enabled', async () => {
  const controller = new AbortController()
  const bridge = createManagerManagedServiceUIBridge({
    profileId: 'work',
    runtimeGeneration: 'launch',
    ownerGeneration: 'launch',
    ownerCurrent: () => true,
    readLifecycleFence: () => 1,
    runtime: { capabilities: () => [], managedServiceUI: { handleBindingValue: async () => ({}) } },
  })
  const handler = createOwnerAdapterManagedServiceUI({
    profileId: 'work',
    generation: 'launch',
    snapshot: () => ({ active: { profileId: 'work', runtimeGeneration: 'launch', plugins: [] } as never }),
    capabilities: () => [],
    bridge,
  })
  const context = {
    rendererId: '1'.repeat(64),
    signal: controller.signal,
    secret: 'unused',
    current: () => true,
    live: () => true,
  }
  try {
    expect(bridge.hasRendererSession(context.rendererId)).toBe(false)
    expect(await handler({ kind: 'managed-ui-bootstrap' }, context)).toEqual([])
    expect(bridge.hasSessions()).toBe(true)
    expect(bridge.hasRendererSession(context.rendererId)).toBe(true)
    controller.abort()
    expect(bridge.hasSessions()).toBe(false)
    expect(bridge.hasRendererSession(context.rendererId)).toBe(false)
  } finally {
    bridge.dispose()
  }
})

it('keeps unrelated Web content available when an unused service bridge is unavailable', () => {
  const bridge = {
    projectInitial: () => {
      throw new Error('not ready')
    },
  } as never
  expect(projectInitialManagedServiceUI(bridge, {} as never, new Map())).toBeUndefined()
  expect(() => projectInitialManagedServiceUI(bridge, {} as never, new Map([['plugin', 'generation']]))).toThrow(
    'not ready',
  )
  expect(() => projectInitialManagedServiceUI(undefined, {} as never, new Map([['plugin', 'generation']]))).toThrow()
})

it('returns a matching unavailable receipt when a managed UI read or action fails', async () => {
  const binding = createNativeManagedServiceUIBinding({
    managedServiceUI: async () => {
      throw new Error('private')
    },
  })
  expect(await binding.handleBindingValue(JSON.stringify({ requestId: 'request-1' }))).toEqual({
    requestId: 'request-1',
    ok: false,
    code: 'owner-unavailable',
  })
  expect(await binding.handleBindingValue('{')).toEqual({ requestId: 'invalid', ok: false, code: 'owner-unavailable' })
})
