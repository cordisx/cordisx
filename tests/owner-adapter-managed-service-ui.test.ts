import { expect, it, vi } from 'vitest'
import { createManagerManagedServiceUIBridge } from '../packages/cli/src/cli/manager-managed-service-ui.js'
import { createOwnerAdapterManagedServiceUI } from '../packages/cli/src/cli/owner-adapter-managed-service-ui.js'
import { projectInitialManagedServiceUI } from '../packages/cli/src/cli/service-renderer-managed-initial.js'
import {
  createNativeManagedServiceUIBinding,
  parseNativeManagedServiceCapabilities,
} from '../packages/cli/src/cli/owner-adapter-native-managed-ui.js'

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
    expect(await handler({ kind: 'managed-ui-bootstrap' }, context)).toEqual([])
    expect(bridge.hasSessions()).toBe(true)
    controller.abort()
    expect(bridge.hasSessions()).toBe(false)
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
