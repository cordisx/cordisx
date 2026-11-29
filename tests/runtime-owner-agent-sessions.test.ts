import { expect, it, vi } from 'vitest'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V6 } from '../packages/cli/src/permission-contracts.js'
import { MemoryPermissionPolicyStore, PermissionBroker } from '../packages/cli/src/renderer/platform.js'
import { runtimeOwnerAgentSessions } from '../packages/cli/src/renderer/runtime-owner-agent-sessions.js'

it('updates Web Session policy targets without granting a route and ignores stale generations', async () => {
  const identity = { id: 'plugin', source: 'https://renderer.cordisx.invalid/plugin/alias' }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V6,
    schemaVersion: 6 as const,
    id: identity.id,
    services: [],
    capabilities: [{
      name: 'sessions.read' as const,
      required: false,
      scope: { sessionIds: { kind: 'host-route-param' as const, routeId: 'room', param: 'sessionId' as const } },
    }, { name: 'sessions.get' as const, required: true, scope: {} }],
  }
  const prompt = vi.fn(async () => 'allow-once' as const)
  const broker = new PermissionBroker(new MemoryPermissionPolicyStore(), { request: prompt })
  broker.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'generation-1' })
  const controller = {
    identity,
    principalLive: true,
    status: 'active',
    item: { enabled: true, package: { moduleGeneration: 'generation-1' } },
  }
  const refresh = runtimeOwnerAgentSessions({
    metadata: () => ({ hostKind: 'standalone', standaloneInstalledPolicyReview: true }),
    activeController: () => (id: string) => id === identity.id ? controller : undefined,
    moduleGenerationOf: () => () => 'generation-1',
    broker: () => broker,
    disposed: false,
  } as never).observeOwnerAgentPolicySessions!
  try {
    refresh([{ pluginId: identity.id, moduleGeneration: 'stale', sessionIds: ['not-visible'] }])
    expect(broker.snapshots().some(item => item.scope.sessionIds?.includes('not-visible'))).toBe(false)
    refresh([{ pluginId: identity.id, moduleGeneration: 'generation-1', sessionIds: ['new-session'] }])
    expect(broker.snapshots()).toContainEqual(
      expect.objectContaining({ capability: 'sessions.read', scope: { sessionIds: ['new-session'] }, policy: 'ask' }),
    )
    expect(broker.snapshots()).toContainEqual(
      expect.objectContaining({ capability: 'sessions.get', scope: { sessionIds: ['new-session'] }, policy: 'ask' }),
    )
    const connection = { connectionId: 'test', generation: 1 }
    broker.replaceAgentRuntimeConnection(connection)
    expect(
      await broker.authorizeAgentRuntime({
        identity,
        capability: 'sessions.read',
        sessionId: 'new-session',
        connection,
        scopeSource: {
          kind: 'host-route',
          active: true,
          owner: { pluginId: identity.id, source: identity.source },
          routeId: 'room',
          routeInstanceId: 'room-1',
          path: '/room/new-session',
          params: { sessionId: 'new-session' },
        },
      }),
    ).toEqual({ authorized: false })
    expect(prompt).not.toHaveBeenCalled()
  } finally {
    broker.dispose()
  }
})
