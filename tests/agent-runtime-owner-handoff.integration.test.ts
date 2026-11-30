import { expect, it } from 'vitest'
import { agentRuntimePolicyRecord } from '../packages/cli/src/agent-runtime-policy.js'
import { ownerDeclaredAgentRuntimePolicy } from '../packages/cli/src/cli/owner-agent-runtime-policy.js'
import { fenceManagerOrigin } from '../packages/cli/src/cli/manager-origin-fence.js'
import { ManagerRendererCommandPeer } from '../packages/cli/src/cli/manager-renderer-peer.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { ServiceOwnerPermissionConsumers } from '../packages/cli/src/cli/service-owner-permission-consumers.js'
import { synchronizeServiceRendererPolicies } from '../packages/cli/src/cli/service-renderer-permission-fleet.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V8,
} from '../packages/cli/src/permission-contracts.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V12 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { verifyOwnerPolicyPacket } from '../packages/cli/src/renderer/owner-policy-verification.js'

// dprint-ignore
it.each(['literal', 'owned', 'authority', 'task-route', 'task-authority', 'task-request-policy', 'task-answer-policy'] as const)('synchronizes an owner-approved %s Session policy to both clients', async policyKind => {
  const profileId = 'default', generation = 'owner-1'
  const scope = { homeDigest: 'a'.repeat(64), ownerAppId: 'codex', profileId, generation }
  const identity = { id: 'plugin', source: 'file:///fixture' }
  const webIdentity = { id: identity.id, source: `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}` }
  const capability = policyKind === 'owned' ? 'sessions.read' as const
    : policyKind === 'task-route' || policyKind === 'task-request-policy' ? 'approvals.request' as const : 'approvals.answer' as const
  const route = { kind: 'host-route-param', routeId: 'room', param: 'sessionId' }
  const authorityRequester = { kind: 'approval-authority-requester-route', requester: route }
  const declarationScope = policyKind === 'owned' ? {} : policyKind === 'literal' ? { sessionIds: ['session-a'] }
    : policyKind === 'authority' ? { authorityRequester }
    : policyKind === 'task-route' ? { sessionIds: route, task: { kind: 'agent-task-command', commandId: 'send' } }
    : policyKind === 'task-request-policy' ? { task: { kind: 'agent-task-command', commandId: 'send' } }
    : policyKind === 'task-answer-policy' ? { taskRequester: { kind: 'agent-task-command', commandId: 'send' } }
    : { authorityRequester, taskRequester: { kind: 'agent-task-command', commandId: 'send' } }
  const task = policyKind.startsWith('task-')
  const manifest = {
    $schema: task ? CORDISX_PLUGIN_MANIFEST_SCHEMA_V12 : policyKind === 'authority'
      ? CORDISX_PLUGIN_MANIFEST_SCHEMA_V8 : CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
    schemaVersion: task ? 12 : policyKind === 'authority' ? 8 : 6,
    id: identity.id,
    services: [],
    capabilities: [{ name: capability, required: policyKind === 'owned', scope: declarationScope }],
  }
  const taskPolicy = policyKind === 'task-request-policy' || policyKind === 'task-answer-policy'
    ? { kind: 'agent-task-command' as const, commandId: 'send' } : undefined
  const normalized = normalizePluginManifest(manifest, identity.id)
  const update = agentRuntimePolicyRecord({
    profileId,
    identity: { pluginId: identity.id, source: identity.source },
    capability,
    sessionId: 'session-a',
    policy: 'deny-persistent',
    ...(taskPolicy === undefined ? {} : {
      taskPolicy,
      manifestScope: { declaration: normalized.capabilities[0] },
    }),
  })
  const active = {
    $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
    schemaVersion: 1,
    recordKind: 'active' as const,
    profileId,
    runtimeGeneration: generation,
    revision: 0,
    lastGoodRevision: 0,
    plugins: [],
  }
  const native = new OwnerAdapterSessions({
    scope,
    adapter: { appId: 'codex', adapterId: 'codex-desktop' },
    snapshot: () => ({ active, registryEpoch: 0 }),
    attach: async () => {},
    ownerCurrent: () => true,
    identify: async () => 'alive',
  })
  const manager = new ManagerRendererCommandPeer({
    scope,
    identity: {
      appId: 'manager',
      adapterId: 'independent-manager',
      rendererId: 'd'.repeat(64),
      pid: 42,
      processStartedAt: 'fixture',
    },
    sessionId: 'e'.repeat(64),
  })
  const lifecycle = {
    snapshot: () => ({ active, registryEpoch: 0 }),
    reserveExternalMutation: () => ({ isCurrent: () => true, release: () => true, fence: () => {} }),
    terminal: () => {},
  }
  const participants = { isBoundTo: () => true, ownerPeers: () => [manager], peer: () => manager, isLive: () => true }
  const writes = {
    rendererId: manager.identity.rendererId,
    isCurrent: () => true,
    release: () => true,
    fence: () => {},
  }
  const sessions = { suspendMutationsForCurrentWrite: async () => writes, hasAdmittedPeer: () => true }
  const nativeBroker = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: async () => 'deny' })
  const webBroker = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: async () => 'deny' })
  nativeBroker.register(identity, normalizePluginManifest(manifest, identity.id), { pluginId: identity.id, moduleGeneration: 'module-1' })
  webBroker.register(webIdentity, normalizePluginManifest(manifest, identity.id), { pluginId: identity.id, moduleGeneration: 'module-1' })
  try {
    const opened = (await native.open({ pid: 123, processStartedAt: 'fixture' }))!
    expect(await native.admit(opened.sessionId, opened.grant)).toBe(true)
    const origin = await fenceManagerOrigin({
      sessions: sessions as never,
      participants: participants as never,
      lifecycle: lifecycle as never,
      reserveAdditionalPeers: async () => await native.reserveForLifecycle(),
    })
    const consumers = new ServiceOwnerPermissionConsumers({
      profileId,
      generation,
      participants: participants as never,
      lifecycle: lifecycle as never,
      nativeAdapters: native,
      ownerCurrent: () => true,
      loadPolicies: async () => [update],
    })
    const fence = consumers.reserve(origin, {
      identity,
      moduleGeneration: 'module-1',
      kind: 'installed',
      isCurrent: () => true,
      validateAgentRuntime: record =>
        ownerDeclaredAgentRuntimePolicy({ manifest, pluginId: identity.id, record: record as typeof update }),
    })
    const pending = fence.adopt({
      profileId,
      ownerGeneration: generation,
      requestId: 'policy-1',
      expected: [],
      updates: [update],
      candidate: [update],
    }, new AbortController().signal)
    const command = (await native.poll(opened.sessionId, opened.grant, 1_000))!.command!
    const transition = (await verifyOwnerPolicyPacket(command.payload, {
      profileId,
      generation,
      rendererId: opened.rendererId,
      key: opened.policyPublicKey,
    }))!
    expect(await nativeBroker.adoptOwnerScopedAgentRuntimePolicy(transition)).toBe(true)
    expect(
      await native.acknowledge(opened.sessionId, opened.grant, {
        id: command.id,
        sequence: command.sequence,
        ok: true,
        value: {
          rendererId: opened.rendererId,
          ownerGeneration: generation,
          handoffId: transition.handoffId,
          requestId: 'policy-1',
          moduleGeneration: 'module-1',
          adopted: true,
        },
      }),
    ).toBe(true)
    expect(await pending).toMatchObject({ adopted: true })
    const toWeb = synchronizeServiceRendererPolicies({
      scope,
      peers: [{
        peer: manager,
        origin: false,
        project: records => ({
          identity: webIdentity,
          moduleGeneration: 'module-1',
          policies: records.map(record => ({
            ...record,
            key: { ...record.key, identity: { ...record.key.identity, source: webIdentity.source } },
          })),
        }),
      }],
      requestId: 'policy-1',
      expected: [],
      updates: [update],
      candidate: [update],
      isCurrent: () => true,
      fence: () => {},
    })
    const webCommand = (await manager.next())!
    expect(JSON.stringify(webCommand)).not.toContain(identity.source)
    const webTransition = webCommand.payload as Parameters<typeof webBroker.adoptOwnerScopedAgentRuntimePolicy>[0] & {
      handoffId: string
    }
    expect(await webBroker.adoptOwnerScopedAgentRuntimePolicy(webTransition)).toBe(true)
    expect(manager.acknowledge({
      id: webCommand.id,
      sequence: webCommand.sequence,
      ok: true,
      value: {
        rendererId: manager.identity.rendererId,
        ownerGeneration: generation,
        handoffId: webTransition.handoffId,
        requestId: 'policy-1',
        moduleGeneration: 'module-1',
        adopted: true,
      },
    })).toBe(true)
    expect(await toWeb).toBe(true)
    expect(nativeBroker.snapshots()).toContainEqual(
      expect.objectContaining({ capability, policy: 'deny' }),
    )
    expect(webBroker.snapshots()).toContainEqual(
      expect.objectContaining({ capability, policy: 'deny' }),
    )
    expect(origin.release()).toBe(true)
    expect(fence.release()).toBe(true)
    consumers.close()
  } finally {
    nativeBroker.dispose()
    webBroker.dispose()
    native.close()
    manager.close()
  }
})
