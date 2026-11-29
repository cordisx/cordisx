import { webcrypto } from 'node:crypto'
import { expect, it } from 'vitest'
import { buildHostDomPermissionAuthorizationPlanV4 } from '../packages/cli/src/capability-risk-catalog.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V4 } from '../packages/cli/src/permission-contracts.js'

it.each(['native', 'standalone'] as const)(
  'verifies a %s Host DOM runtime decision against the service artifact and policy',
  async target => {
    const scope = { rendererId: 'a'.repeat(64), profileId: 'default', generation: 'owner-1' }
    const identity = {
      id: 'demo',
      source: target === 'native'
        ? 'https://example.test/plugin'
        : `https://renderer.cordisx.invalid/plugin/${'b'.repeat(64)}`,
    }
    const artifact = { version: '1.0.0', integrity: `sha256:${'c'.repeat(64)}` as const }
    const declaration = {
      name: 'ui.host-dom.read' as const,
      required: false,
      scope: { rootIds: ['app.shell'], operations: ['read-text'] },
      rationale: {
        title: { key: 'title', fallback: 'Read page' },
        description: { key: 'description', fallback: 'Read page' },
        feature: { key: 'feature', fallback: 'Feature' },
        deniedBehavior: { key: 'denied', fallback: 'Unavailable' },
      },
      security: { dataUse: 'ephemeral' as const, retention: 'runtime' as const, externalTransfer: false },
    }
    const plan = buildHostDomPermissionAuthorizationPlanV4({
      planId: 'host-dom-1',
      profileId: scope.profileId,
      identity: { pluginId: identity.id, source: identity.source },
      binding: {
        operationId: 'host-dom-1',
        requestId: 'host-dom-1',
        runtimeGeneration: scope.generation,
        moduleGeneration: 'graph-1',
      },
      declaration,
      policies: [],
    })
    const signer = await createStandalonePermissionSigner(scope, { crypto: webcrypto as unknown as Crypto, target })
    const controller = new AbortController()
    const context = {
      profileId: scope.profileId,
      rendererId: scope.rendererId,
      ownerGeneration: scope.generation,
      signal: controller.signal,
    }
    const authority = new ManagerPermissionProofAuthority({
      profileId: scope.profileId,
      generation: scope.generation,
      isCurrent: () => true,
      target,
    })
    try {
      authority.register(context, signer.publicKey)
      const view = new PermissionAuthorizationViewModel(plan)
      view.select('ui.host-dom.read', 'allow-once')
      const selected = view.confirm()
      if (selected.status !== 'confirmed' || selected.decision.schemaVersion !== 4) throw new Error('fixture failed')
      const signed = await signer.signHostDomOnce('request-1', artifact, plan, selected.decision)
      const input = {
        context: { ...context, admitted: true },
        requestId: 'request-1',
        ...signed,
        expected: [],
        moduleGeneration: 'graph-1',
        artifact,
      }
      expect(authority.authorizeHostDomOnce({ ...input, artifact: { ...artifact, version: 'other' } })).toBe(false)
      expect(authority.authorizeHostDomOnce({ ...input, expected: [{ ...signed.record, policy: 'deny-persistent' }] }))
        .toBe(false)
      expect(authority.authorizeHostDomOnce(input)).toBe(true)
      expect(authority.authorizeHostDomOnce(input)).toBe(false)
      const persistent = new PermissionAuthorizationViewModel(plan)
      persistent.select('ui.host-dom.read', 'allow-persistent')
      const saved = persistent.confirm()
      if (saved.status !== 'confirmed' || saved.decision.schemaVersion !== 4) throw new Error('fixture failed')
      const release = signer.noteHostDomRuntimeDecision(plan, saved.decision, artifact)
      expect(release).toBeTypeOf('function')
      const item = plan.declarations[0]!
      const record = {
        $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V4,
        schemaVersion: 4 as const,
        key: {
          profileId: plan.profileId,
          identity: plan.identity,
          capability: item.capability,
          scope: item.scope,
          securityFingerprint: item.securityFingerprint,
        },
        policy: 'allow-persistent' as const,
      }
      const proof = await signer.sign('save-1', [record])
      expect(
        authority.authorize({
          context: { ...context, admitted: true },
          requestId: 'save-1',
          records: [record],
          expected: [],
          moduleGeneration: 'graph-1',
          artifact,
          proof,
        }),
      ).toBe(true)
      release?.()
    } finally {
      signer.close()
      controller.abort()
      authority.close()
    }
  },
)
