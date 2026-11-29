import { expect, it, vi } from 'vitest'
import { agentRuntimePolicyRecord } from '../packages/cli/src/agent-runtime-policy.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V6 } from '../packages/cli/src/permission-contracts.js'
import { MemoryPermissionPolicyStore, PermissionBroker } from '../packages/cli/src/renderer/platform.js'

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
  expect(await broker.adoptOwnerStaticAgentRuntimePolicy(transition)).toBe(true)
  expect(broker.snapshots()).toContainEqual(expect.objectContaining({
    capability: 'approvals.answer',
    scope: { sessionIds: ['session-a'] },
    policy: 'deny',
  }))
  expect(broker.isAgentRuntimeLeaseActive(identity, lease.leaseId)).toBe(false)
  expect(await broker.authorizeAgentRuntime(request)).toEqual({ authorized: false })
  expect(prompt).toHaveBeenCalledOnce()
  expect(await broker.adoptOwnerStaticAgentRuntimePolicy(transition)).toBe(false)
  const other = agentRuntimePolicyRecord({
    profileId: 'default',
    identity: { pluginId: identity.id, source: identity.source },
    capability: 'approvals.answer',
    sessionId: 'session-b',
    policy: 'allow-persistent',
  })
  expect(
    await broker.adoptOwnerStaticAgentRuntimePolicy({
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
        await broker.adoptOwnerStaticAgentRuntimePolicy({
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
  await broker.setStaticAgentRuntimePolicy(
    identity,
    'sessions.read',
    record.key.securityFingerprint,
    'allow-persistent',
  )
  expect(
    broker.reviewStaticAgentRuntimePolicy(identity, 'sessions.read', record.key.securityFingerprint, 'ask').observed,
  )
    .toBe('allow-persistent')
  broker.dispose()
})
