import { describe, expect, it } from 'vitest'
import { broker, certification, digest, identity } from './suites/permission-certified-dom.fixtures.js'
import { certifiedPolicyPlanV8 } from '../packages/cli/src/certified-policy-v8.js'
import { bundleDeferredDecision } from '../packages/cli/src/launcher/plugin-bundle-deferred.js'
import {
  deferValidatedV2PermissionPlan,
  noDeferredPermissionDecision,
} from '../packages/cli/src/permission-deferral.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V11, normalizeUsageManifestV11 } from '../packages/cli/src/usage-permissions.js'
import {
  CORDISX_PLUGIN_MANIFEST_SCHEMA_V10,
  normalizeVisualManifestV10,
} from '../packages/cli/src/extension-point-interaction-permissions.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V5 } from '../packages/cli/src/permission-contracts.js'
import { normalizePluginManifestV5 } from '../packages/cli/src/permission-model-v4.js'

const capabilities = [{ name: 'models.read' as const, required: true, scope: { providers: ['codex'] } }]

describe('certified Host policy for runtime plugin capabilities', () => {
  it('grants and revokes a scoped local Agent Session without fabricating remote owner approval', async () => {
    const context = broker({ certified: certification() })
    context.unregister()
    const manifest = normalizePluginManifestV5(
      {
        $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V5,
        schemaVersion: 5,
        id: identity.id,
        services: [],
        capabilities: [{ name: 'agents.create', required: true, scope: {} }],
      },
      identity.id,
      { assertScope() {} },
    )
    context.value.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-1' }, undefined, {
      version: '1.2.3',
      integrity: digest,
    })
    const connection = { connectionId: 'test', generation: 1 }
    context.value.replaceAgentRuntimeConnection(connection)
    const fences: string[] = []
    context.value.subscribeAgentRuntimePermissionFences(fence => fences.push(fence.code))
    const input = {
      identity,
      capability: 'agents.create' as const,
      sessionId: 'reserved',
      scopeSource: { kind: 'host-create' as const, reservedSessionId: 'reserved' },
      connection,
    }
    const grant = await context.value.authorizeAgentRuntime(input)
    expect(grant.authorized).toBe(true)
    expect(context.value.isAgentRuntimeLeaseActive(identity, grant.lease!.leaseId)).toBe(true)
    context.value.replaceCertifiedPermissionSnapshot({ revision: 2, projections: [] })
    expect(context.value.isAgentRuntimeLeaseActive(identity, grant.lease!.leaseId)).toBe(false)
    expect(fences).toContain('permission-revoked')
    expect((await context.value.authorizeAgentRuntime(input)).authorized).toBe(false)
    context.value.dispose()
  })
  it('does not override a bundle denial for a certified plugin', () => {
    const context = broker({
      certified: certification(),
      capabilities: [{ name: 'models.read', required: false, scope: { providers: ['codex'] } }],
    })
    const operationId = `review:${'c'.repeat(64)}`
    const original = context.value.authorizationPlanV2(identity, 'install', undefined, operationId)
    const plan = certifiedPolicyPlanV8(
      deferValidatedV2PermissionPlan(original),
      certification(),
      { version: '1.2.3', integrity: digest },
      new Date('2026-08-30T12:00:00.000Z'),
    )
    const selected = bundleDeferredDecision(plan, () => 'deny')
    expect(selected.decision.schemaVersion).toBe(8)
    expect(selected.decision.decisions).toMatchObject([{ capability: 'models.read', decision: 'deny-persistent' }])
    context.value.dispose()
  })
  it('uses a revocable certified lease for usage while preserving a user denial', async () => {
    const context = broker({ certified: certification() })
    context.unregister()
    const manifest = normalizeUsageManifestV11({
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V11,
      schemaVersion: 11,
      id: identity.id,
      services: [],
      capabilities: [{ name: 'usage.read', required: false, scope: { profile: 'current' } }],
    }, identity.id)
    context.value.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-1' }, undefined, {
      version: '1.2.3',
      integrity: digest,
    })
    expect(await context.value.authorizeUsage(identity)).toBe(true)
    const fence = context.value.usageOperationFence(identity, 'module-1')
    expect(fence()).toBe(true)
    context.value.setUsagePolicy(identity, false)
    expect(await context.value.authorizeUsage(identity)).toBe(false)
    context.value.setUsagePolicy(identity, true)
    expect(await context.value.authorizeUsage(identity)).toBe(true)
    context.value.replaceCertifiedPermissionSnapshot({ revision: 2, projections: [] })
    expect(fence()).toBe(false)
    expect(context.value.usageAllowed(identity)).toBe(false)
    context.value.dispose()
  })

  it('uses a revocable certified lease for visual interaction', () => {
    const context = broker({ certified: certification() })
    context.unregister()
    const point = 'composer.frame.overlay'
    const manifest = normalizeVisualManifestV10({
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V10,
      schemaVersion: 10,
      id: identity.id,
      services: [],
      capabilities: [
        { name: 'ui.extension-points.render', required: true, scope: { extensionPoints: [point] } },
        {
          name: 'ui.extension-points.interact',
          required: false,
          scope: { extensionPoints: [point], events: ['pointer.observe'] },
        },
      ],
    }, identity.id)
    context.value.register(identity, manifest, { pluginId: identity.id, moduleGeneration: 'module-1' }, undefined, {
      version: '1.2.3',
      integrity: digest,
    })
    const authority = context.value.visualAuthority(identity, 'module-1', point, () => true)
    expect(authority.render()).toBe(true)
    expect(authority.observePointer()).toBe(true)
    context.value.setVisualInteractionPolicy(identity, false)
    expect(authority.observePointer()).toBe(false)
    context.value.setVisualInteractionPolicy(identity, true)
    expect(authority.observePointer()).toBe(true)
    context.value.replaceCertifiedPermissionSnapshot({ revision: 2, projections: [] })
    expect(authority.observePointer()).toBe(false)
    context.value.dispose()
  })
  it('allows other UI points through Host policy and removes the lease on revocation', () => {
    const context = broker({ certified: certification() })
    expect(context.value.domAccess(identity, 'example.extension-point')).toMatchObject({
      authorized: true,
      authorizationOrigin: 'certified-policy',
    })
    expect(context.domPrompts()).toBe(0)
    context.value.replaceCertifiedPermissionSnapshot({ revision: 2, projections: [] })
    expect(context.value.domAccess(identity, 'example.extension-point')).toMatchObject({
      authorized: false,
      state: 'pending',
    })
  })

  it('does not prompt when an authorized UI point is requested directly', async () => {
    const context = broker({ certified: certification() })
    expect(await context.value.requestDomAccess(identity, 'example.extension-point')).toMatchObject({
      authorized: true,
      authorizationOrigin: 'certified-policy',
    })
    expect(context.domPrompts()).toBe(0)
    context.value.dispose()
  })
  it('accepts the owner decision in the real permission broker and rejects it after revocation', async () => {
    const context = broker({ certified: certification(), capabilities })
    const operationId = `review:${'c'.repeat(64)}`
    const original = context.value.authorizationPlanV2(identity, 'install', undefined, operationId)
    const plan = certifiedPolicyPlanV8(
      deferValidatedV2PermissionPlan(original),
      certification(),
      { version: '1.2.3', integrity: digest },
      new Date('2026-08-30T12:00:00.000Z'),
    )
    const decision = noDeferredPermissionDecision(plan)
    await expect(context.value.authorizeActivationV7(identity, decision, 'install')).resolves.toBeUndefined()
    context.value.replaceCertifiedPermissionSnapshot({ revision: 2, projections: [] })
    await expect(context.value.authorizeActivationV7(identity, decision, 'install')).rejects.toThrow()
    expect(context.nonDomPrompts()).toBe(0)
  })
  it('authorizes an exact certified artifact without prompting and exposes its origin', async () => {
    const context = broker({ certified: certification(), capabilities })
    const result = await context.value.authorize(identity, 'models.read', { providerId: 'codex' })
    expect(result.ok).toBe(true)
    expect(context.nonDomPrompts()).toBe(0)
    expect(context.value.snapshots().find(item => item.capability === 'models.read')).toMatchObject({
      authorizationOrigin: 'certified-policy',
      certification: { integrity: digest },
    })
    if (!result.ok) throw new Error('expected authorized call')
    expect(result.value.isCurrent()).toBe(true)
    context.value.replaceCertifiedPermissionSnapshot({ revision: 2, projections: [] })
    expect(result.value.isCurrent()).toBe(false)
    expect(context.value.snapshots().find(item => item.capability === 'models.read'))
      .not.toHaveProperty('authorizationOrigin')
    const afterRevocation = await context.value.authorize(identity, 'models.read', { providerId: 'codex' })
    expect(afterRevocation.ok).toBe(true)
    expect(context.nonDomPrompts()).toBe(1)
  })

  it('keeps a user denial and rejects requests beyond the declaration', async () => {
    const context = broker({ certified: certification(), capabilities })
    await context.value.setPolicyV2(identity, 'models.read', 'deny-persistent')
    expect(await context.value.authorize(identity, 'models.read', { providerId: 'codex' })).toMatchObject({ ok: false })
    expect(await context.value.authorize(identity, 'models.read', { providerId: 'other' })).toMatchObject({ ok: false })
    expect(context.nonDomPrompts()).toBe(0)
  })

  it('does not trust a certification for a different artifact', async () => {
    const context = broker({
      certified: certification(),
      capabilities,
      artifact: { version: '1.2.3', integrity: `sha256:${'b'.repeat(64)}` },
    })
    expect((await context.value.authorize(identity, 'models.read', { providerId: 'codex' })).ok).toBe(true)
    expect(context.nonDomPrompts()).toBe(1)
  })
})
