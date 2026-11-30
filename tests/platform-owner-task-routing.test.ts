import { Context } from '@deepseek-ai/cordis'
import { expect, it } from 'vitest'
import { CORDISX_PERMISSION_AUTHORIZATION_DECISION_SCHEMA_V2 } from '../packages/cli/src/permission-contracts.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
  normalizePluginManifestV13,
} from '../packages/cli/src/runtime-exact-request-permissions.js'
import {
  CordisXPlatformService,
  MemoryPermissionPolicyStore,
  PermissionBroker,
  UnavailablePlatformAdapter,
} from '../packages/cli/src/renderer/platform.js'
import { CORDISX_PLUGIN_ID, CORDISX_PLUGIN_SOURCE } from '../packages/cli/src/renderer/service.js'

it('routes authorized exact task and turn actions to the owner', async () => {
  const identity = { id: 'demo', source: 'https://example.test/plugin' }
  const broker = new PermissionBroker(
    new MemoryPermissionPolicyStore(),
    { request: async () => 'deny' },
    () => new Date(),
    100,
    'default',
    'runtime-1',
    undefined,
    undefined,
    {
      request: async plan => ({
        $schema: CORDISX_PERMISSION_AUTHORIZATION_DECISION_SCHEMA_V2,
        schemaVersion: 2 as const,
        planId: plan.planId,
        operation: plan.operation,
        profileId: plan.profileId,
        identity: plan.identity,
        binding: plan.binding,
        decisions: plan.declarations.map(item => ({
          capability: item.capability,
          scope: item.scope,
          securityFingerprint: item.securityFingerprint,
          decision: 'allow-once' as const,
        })),
      }),
    },
  )
  broker.register(
    identity,
    normalizePluginManifestV13({
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
      schemaVersion: 13,
      id: identity.id,
      services: [],
      capabilities: ['tasks.create', 'tasks.content.read', 'tasks.control', 'turns.submit', 'turns.control']
        .map(name => ({ name, required: false, scope: { runtime: 'exact-request' } })),
    }, identity.id),
    { pluginId: identity.id, moduleGeneration: 'graph-1' },
  )
  const root = new Context()
  const ref = { providerId: 'codex', remoteSessionId: 'session-1' }
  const model = { providerId: 'codex', modelId: 'model-1' }
  const session = {
    contract: 'cordisx.platform-session/v1' as const,
    schemaVersion: 1 as const,
    ref,
    hostId: 'service',
    model,
    cwd: '/workspace',
    state: 'active' as const,
  }
  const calls: Array<{ operation: string; requestId: string }> = []
  const fiber = root.plugin(CordisXPlatformService, {
    adapter: new UnavailablePlatformAdapter(),
    broker,
    executionPlatform: 'posix',
    createOwnerTask: async (_owner, generation, requestId, input) => {
      expect(generation).toBe('graph-1')
      expect(input.cwd).toBe('/workspace')
      calls.push({ operation: 'create', requestId })
      return { ok: true, value: { status: 'created', session } }
    },
    readOwnerTask: async (_owner, _generation, requestId) => {
      calls.push({ operation: 'read', requestId })
      return { ok: true, value: { ...session, turns: [] } }
    },
    controlOwnerTask: async (_owner, _generation, requestId, input) => {
      expect(input).toEqual({ session: ref, action: 'archive' })
      calls.push({ operation: 'control-task', requestId })
      return { ok: true, value: { action: 'archive', session: { ...session, state: 'archived' } } }
    },
    submitOwnerTurn: async (_owner, _generation, requestId) => {
      calls.push({ operation: 'submit', requestId })
      return { ok: true, value: { session: ref, turnId: 'turn-1' } }
    },
    controlOwnerTurn: async (_owner, _generation, requestId) => {
      calls.push({ operation: 'control-turn', requestId })
      return { ok: true, value: { session: ref, action: 'interrupt', turnId: 'turn-1' } }
    },
  })
  await fiber
  const plugin = root.extend({ [CORDISX_PLUGIN_ID]: identity.id, [CORDISX_PLUGIN_SOURCE]: identity.source })
  try {
    expect(await plugin.platform.tasks.create({ model, cwd: '/workspace/sub/..' })).toMatchObject({ ok: true })
    expect(await plugin.platform.tasks.read({ session: ref })).toMatchObject({ ok: true })
    expect(await plugin.platform.tasks.control({ session: ref, action: 'archive' })).toMatchObject({ ok: true })
    expect(await plugin.platform.turns.submit({ session: ref, message: 'hello' })).toMatchObject({ ok: true })
    expect(await plugin.platform.turns.control({ session: ref, action: 'interrupt' })).toMatchObject({ ok: true })
    expect(calls.map(call => call.operation)).toEqual(['create', 'read', 'control-task', 'submit', 'control-turn'])
    expect(new Set(calls.map(call => call.requestId)).size).toBe(5)
  } finally {
    await fiber.dispose()
    broker.dispose()
  }
})
