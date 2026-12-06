import { Context } from '@deepseek-ai/cordis'
import {
  broker as certifiedBroker,
  certification,
  digest,
  identity as certifiedIdentity,
} from './suites/permission-certified-dom.fixtures.js'
import { expect, it, vi } from 'vitest'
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

it('reads in the background only with a matching persistent grant, without prompting or consuming a one-time grant', async () => {
  const identity = { id: 'demo', source: 'https://example.test/plugin' }
  let selected: 'allow-once' | 'allow-persistent' = 'allow-once'
  const prompt = vi.fn(async plan => ({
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
      decision: selected,
    })),
  }))
  const broker = new PermissionBroker(
    new MemoryPermissionPolicyStore(),
    { request: async () => 'deny' },
    () => new Date(),
    100,
    'default',
    'runtime-1',
    undefined,
    undefined,
    { request: prompt },
  )
  broker.register(
    identity,
    normalizePluginManifestV13({
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
      schemaVersion: 13,
      id: identity.id,
      services: [],
      capabilities: [{ name: 'tasks.content.read', required: false, scope: { runtime: 'exact-request' } }],
    }, identity.id),
    { pluginId: identity.id, moduleGeneration: 'graph-1' },
  )
  const root = new Context()
  const ref = { providerId: 'provider-a', remoteSessionId: 'session-a' }
  const session = {
    contract: 'cordisx.platform-session/v1' as const,
    schemaVersion: 1 as const,
    ref,
    hostId: 'host',
    model: { providerId: ref.providerId, modelId: 'model' },
    cwd: '/workspace',
    state: 'active' as const,
    turns: [],
  }
  const ownerRead = vi.fn(async () => ({ ok: true as const, value: session }))
  const fiber = root.plugin(CordisXPlatformService, {
    adapter: new UnavailablePlatformAdapter(),
    broker,
    executionPlatform: 'posix',
    readOwnerTask: ownerRead,
  })
  await fiber
  const plugin = root.extend({ [CORDISX_PLUGIN_ID]: identity.id, [CORDISX_PLUGIN_SOURCE]: identity.source })
  try {
    const background = () => plugin.platform.tasks.readIfAuthorized!({ session: ref })
    await expect(background()).resolves.toMatchObject({ ok: false, error: { code: 'permission-denied' } })
    expect(prompt).not.toHaveBeenCalled()
    expect(ownerRead).not.toHaveBeenCalled()

    await expect(plugin.platform.tasks.read({ session: ref })).resolves.toMatchObject({ ok: true })
    await expect(background()).resolves.toMatchObject({ ok: false, error: { code: 'permission-denied' } })
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(ownerRead).toHaveBeenCalledTimes(1)

    selected = 'allow-persistent'
    await expect(plugin.platform.tasks.read({ session: ref })).resolves.toMatchObject({ ok: true })
    await expect(background()).resolves.toMatchObject({ ok: true })
    await expect(plugin.platform.tasks.readIfAuthorized!({
      session: { providerId: 'provider-a', remoteSessionId: 'different-session' },
    })).resolves.toMatchObject({ ok: false, error: { code: 'permission-denied' } })
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(ownerRead).toHaveBeenCalledTimes(3)
  } finally {
    await fiber.dispose()
    broker.dispose()
  }
})

it('keeps a certified foreground decision separate from a persistent background session grant', async () => {
  const owner = certifiedBroker({ certified: certification() })
  owner.unregister()
  owner.value.register(
    certifiedIdentity,
    normalizePluginManifestV13({
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
      schemaVersion: 13,
      id: certifiedIdentity.id,
      services: [],
      capabilities: [{ name: 'tasks.content.read', required: false, scope: { runtime: 'exact-request' } }],
    }, certifiedIdentity.id),
    { pluginId: certifiedIdentity.id, moduleGeneration: 'module-1' },
    undefined,
    { version: '1.2.3', integrity: digest },
  )
  const session = { providerId: 'provider-a', remoteSessionId: 'session-a' }
  const requested = { providerId: session.providerId, session }
  const read = (mode: 'interactive' | 'silent') =>
    owner.value.authorize(certifiedIdentity, 'tasks.content.read', requested, undefined, mode)
  try {
    await expect(read('silent')).resolves.toMatchObject({ ok: false, error: { code: 'permission-denied' } })
    await expect(read('interactive')).resolves.toMatchObject({ ok: true })
    await expect(read('silent')).resolves.toMatchObject({ ok: false, error: { code: 'permission-denied' } })
    expect(owner.nonDomPrompts()).toBe(0)
  } finally {
    owner.value.dispose()
  }
})
