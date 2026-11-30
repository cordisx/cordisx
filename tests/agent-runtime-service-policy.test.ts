import { expect, it, vi } from 'vitest'
import { agentRuntimePolicyRecord } from '../packages/cli/src/agent-runtime-policy.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V6 } from '../packages/cli/src/permission-contracts.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V12 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'

it('synchronizes route-bound approval authority policies without granting an inactive route', async () => {
  const identity = { source: 'file:///fixture', id: 'plugin' }
  const routeSelector = { kind: 'host-route-param', routeId: 'room', param: 'sessionId' }
  const manifest = normalizePluginManifest({
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V12,
    schemaVersion: 12,
    id: identity.id,
    services: [],
    capabilities: [{
      name: 'approvals.answer',
      required: false,
      scope: {
        authorityRequester: { kind: 'approval-authority-requester-route', requester: routeSelector },
        taskRequester: { kind: 'agent-task-command', commandId: 'send' },
      },
    }],
  }, identity.id)
  const native = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: async () => 'allow-once' })
  const web = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: async () => 'deny' })
  const artifact = { version: '1.0.0', integrity: `sha256:${'c'.repeat(64)}` as const }
  for (const broker of [native, web]) {
    broker.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-1' }, undefined, artifact)
    broker.observeOwnerAgentSessions(identity, ['requester', 'authority'])
  }
  const route = {
    kind: 'host-route' as const,
    active: true as const,
    owner: { pluginId: identity.id, source: identity.source },
    routeId: 'room',
    routeInstanceId: 'route-1',
    path: '/room/requester',
    params: { sessionId: 'requester' },
  }
  const connection = { connectionId: 'fixture', generation: 1 }
  const request = {
    identity,
    capability: 'approvals.answer' as const,
    sessionId: 'authority',
    scopeSource: route,
    connection,
  }
  const once = vi.fn(async () => true)
  native.bindOwnerAgentRuntimeOnce(once)
  native.replaceAgentRuntimeConnection(connection)
  native.replaceAgentRuntimeRouteScope(route)
  const lease = (await native.authorizeAgentRuntime(request)).lease!
  expect(lease).toBeDefined()
  expect(once).toHaveBeenCalledWith(expect.objectContaining({
    record: expect.objectContaining({ key: expect.objectContaining({ scope: { sessionIds: ['authority'] } }) }),
  }))
  const denied = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { pluginId: identity.id, source: identity.source },
    capability: 'approvals.answer',
    sessionId: 'authority',
    policy: 'deny-persistent',
  })
  for (const broker of [native, web]) {
    expect(
      await broker.adoptOwnerScopedAgentRuntimePolicy({
        requestId: 'authority-policy',
        origin: false,
        identity,
        moduleGeneration: 'module-1',
        expected: [],
        updates: [denied],
        candidate: [denied],
      }),
    ).toBe(true)
    expect(broker.snapshots()).toContainEqual(expect.objectContaining({
      capability: 'approvals.answer',
      scope: { sessionIds: ['authority'] },
      policy: 'deny',
    }))
  }
  expect(native.isAgentRuntimeLeaseActive(identity, lease.leaseId)).toBe(false)
  expect((await native.authorizeAgentRuntime(request)).authorized).toBe(false)
  expect((await web.authorizeAgentRuntime(request)).authorized).toBe(false)
  native.dispose()
  web.dispose()
})

it('adopts an owner-confirmed exact Session approval policy and fences older leases', async () => {
  const identity = { source: 'file:///fixture', id: 'plugin' }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
    schemaVersion: 6 as const,
    id: identity.id,
    services: [],
    capabilities: [{ name: 'approvals.answer' as const, required: false, scope: { sessionIds: ['session-a'] } }],
  }
  const prompt = vi.fn(async () => 'allow-once' as const)
  const broker = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: prompt })
  broker.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'generation-1' })
  const connection = { connectionId: 'fixture', generation: 1 }
  broker.replaceAgentRuntimeConnection(connection)
  const request = {
    identity,
    capability: 'approvals.answer' as const,
    sessionId: 'session-a',
    scopeSource: { kind: 'host-exact' as const, exactSessionId: 'session-a' },
    connection,
  }
  const lease = (await broker.authorizeAgentRuntime(request)).lease!
  expect(broker.isAgentRuntimeLeaseActive(identity, lease.leaseId)).toBe(true)
  const denied = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { pluginId: identity.id, source: identity.source },
    capability: 'approvals.answer',
    sessionId: 'session-a',
    policy: 'deny-persistent',
  })
  expect(broker.snapshots()).toContainEqual(expect.objectContaining({
    capability: 'approvals.answer',
    scope: { sessionIds: ['session-a'] },
    policy: 'ask',
    fingerprint: denied.key.securityFingerprint,
  }))
  const transition = {
    requestId: 'policy-1',
    origin: false,
    identity,
    moduleGeneration: 'generation-1',
    expected: [],
    updates: [denied],
    candidate: [denied],
  }
  expect(await broker.adoptOwnerScopedAgentRuntimePolicy(transition)).toBe(true)
  expect(broker.snapshots()).toContainEqual(expect.objectContaining({
    capability: 'approvals.answer',
    scope: { sessionIds: ['session-a'] },
    policy: 'deny',
  }))
  expect(broker.isAgentRuntimeLeaseActive(identity, lease.leaseId)).toBe(false)
  expect(await broker.authorizeAgentRuntime(request)).toEqual({ authorized: false })
  expect(prompt).toHaveBeenCalledOnce()
  expect(await broker.adoptOwnerScopedAgentRuntimePolicy(transition)).toBe(false)
  const other = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { pluginId: identity.id, source: identity.source },
    capability: 'approvals.answer',
    sessionId: 'session-b',
    policy: 'allow-persistent',
  })
  expect(
    await broker.adoptOwnerScopedAgentRuntimePolicy({
      ...transition,
      requestId: 'policy-2',
      updates: [other],
      candidate: [other],
    }),
  ).toBe(false)
})

it('commits the originating client only after the owner handoff', async () => {
  const identity = { source: 'file:///fixture', id: 'plugin' }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
    schemaVersion: 6 as const,
    id: identity.id,
    services: [],
    capabilities: [{ name: 'sessions.read' as const, required: false, scope: { sessionIds: ['session-a'] } }],
  }
  const record = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { pluginId: identity.id, source: identity.source },
    capability: 'sessions.read',
    sessionId: 'session-a',
    policy: 'allow-persistent',
  })
  const store = new MemoryPermissionPolicyStore()
  let broker!: PermissionBroker
  Object.assign(store, {
    canAdoptStandaloneV4: () => true,
    markAdoptedStandaloneV4: () => true,
    writeV4: async (records: readonly unknown[]) => {
      expect(records).toEqual([record])
      expect(
        await broker.adoptOwnerScopedAgentRuntimePolicy({
          requestId: 'policy-1',
          origin: true,
          identity,
          moduleGeneration: 'module-1',
          expected: [],
          updates: [record],
          candidate: [record],
          onUnknown: () => {},
        }),
      ).toBe(true)
    },
  })
  broker = new PermissionBroker(store, { request: async () => 'deny' })
  broker.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-1' })
  await broker.setScopedAgentRuntimePolicy(
    identity,
    'sessions.read',
    record.key.securityFingerprint,
    'allow-persistent',
  )
  expect(
    broker.reviewScopedAgentRuntimePolicy(identity, 'sessions.read', record.key.securityFingerprint, 'ask').observed,
  )
    .toBe('allow-persistent')
  broker.dispose()
})

it('shows an observed route Session and applies a received policy without reviving its route lease', async () => {
  const identity = { source: 'file:///fixture', id: 'plugin' }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
    schemaVersion: 6 as const,
    id: identity.id,
    services: [],
    capabilities: [{
      name: 'approvals.answer' as const,
      required: false,
      scope: { sessionIds: { kind: 'host-route-param' as const, routeId: 'room', param: 'sessionId' as const } },
    }],
  }
  const broker = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: async () => 'deny' })
  broker.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-1' })
  broker.observeOwnerAgentSessions(identity, ['session-a'])
  const route = {
    kind: 'host-route' as const,
    active: true as const,
    owner: { pluginId: identity.id, source: identity.source },
    routeId: 'room',
    routeInstanceId: 'room-one',
    path: '/room/session-a',
    params: { sessionId: 'session-a' },
  }
  const update = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { pluginId: identity.id, source: identity.source },
    capability: 'approvals.answer',
    sessionId: 'session-a',
    policy: 'allow-persistent',
  })
  expect(broker.snapshots()).toContainEqual(expect.objectContaining({
    capability: 'approvals.answer',
    scope: { sessionIds: ['session-a'] },
    policy: 'ask',
  }))
  const connection = { connectionId: 'fixture', generation: 1 }
  broker.replaceAgentRuntimeConnection(connection)
  expect(
    await broker.authorizeAgentRuntime({
      identity,
      capability: 'approvals.answer',
      sessionId: 'session-a',
      connection,
      scopeSource: route,
    }),
  ).toEqual({ authorized: false })
  broker.replaceAgentRuntimeRouteScope(route)
  broker.revokeAgentRuntimeRoute(route.routeInstanceId)
  expect(
    broker.reviewScopedAgentRuntimePolicy(identity, 'approvals.answer', update.key.securityFingerprint, 'ask').observed,
  )
    .toBe('ask')
  expect(
    await broker.adoptOwnerScopedAgentRuntimePolicy({
      requestId: 'policy-route',
      origin: false,
      identity,
      moduleGeneration: 'module-1',
      expected: [],
      updates: [update],
      candidate: [update],
    }),
  ).toBe(true)
  expect(
    await broker.authorizeAgentRuntime({
      identity,
      capability: 'approvals.answer',
      sessionId: 'session-a',
      connection,
      scopeSource: route,
    }),
  ).toEqual({ authorized: false })
  broker.replaceAgentRuntimeRouteScope(route)
  expect(
    (await broker.authorizeAgentRuntime({
      identity,
      capability: 'approvals.answer',
      sessionId: 'session-a',
      connection,
      scopeSource: route,
    })).authorized,
  ).toBe(true)
  broker.dispose()
})
