import { describe, expect, it } from 'vitest'
import { certifiedPolicyPlanV8, noCertifiedPolicyDecisionV8 } from '../packages/cli/src/certified-policy-v8.js'
import { buildDeferredPermissionPlan } from '../packages/cli/src/permission-deferral.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V2 } from '../packages/cli/src/permission-contracts.js'
import { certification, digest, identity } from './suites/permission-certified-dom.fixtures.js'

const now = new Date('2026-09-01T00:00:00Z')
const artifact = { version: '1.2.3', integrity: digest } as const
const input = {
  planId: 'install-1',
  operation: 'install' as const,
  profileId: 'personal',
  identity: { source: identity.source, pluginId: identity.id },
  binding: { operationId: 'install-1', runtimeGeneration: 'runtime-1', moduleGeneration: 'module-1' },
  declarations: [
    { name: 'models.read' as const, required: false, scope: {} },
    { name: 'tasks.catalog.read' as const, required: true, scope: {} },
  ],
  policiesV2: [],
  policiesV4: [],
}

describe('certified Host policy plan v8', () => {
  it('covers required and optional non-DOM declarations without claiming an explicit user decision', () => {
    const original = buildDeferredPermissionPlan(input)
    expect(original.declarations.map(item => item.authorizationMode)).toEqual(['deferred', 'explicit-user'])
    const candidate = certifiedPolicyPlanV8(original, certification(), artifact, now)
    expect(candidate.schemaVersion).toBe(8)
    expect(candidate.declarations.map(item => item.authorizationMode)).toEqual(['certified-policy', 'certified-policy'])
    for (const item of candidate.declarations) {
      expect(item.decisionRequired).toBe(false)
      expect(item.policy).toBe('ask')
      expect(item.certification?.integrity).toBe(digest)
    }
    expect(original.declarations.map(item => item.authorizationMode)).toEqual(['deferred', 'explicit-user'])
  })

  it('issues a Host decision only when the exact plan does not need review', () => {
    const unverified = certifiedPolicyPlanV8(buildDeferredPermissionPlan(input), undefined, artifact, now)
    expect(() => noCertifiedPolicyDecisionV8(unverified)).toThrow()
    const verified = certifiedPolicyPlanV8(buildDeferredPermissionPlan(input), certification(), artifact, now)
    expect(noCertifiedPolicyDecisionV8(verified)).toMatchObject({
      schemaVersion: 8,
      origin: 'host-no-decision',
      decisions: [],
    })
    const { certification: _certification, ...withoutCertification } = verified.declarations[1]!
    const denied = {
      ...verified,
      declarations: [{
        ...withoutCertification,
        authorizationMode: 'persistent-policy' as const,
        policy: 'deny-persistent' as const,
      }],
    }
    expect(() => noCertifiedPolicyDecisionV8(denied)).toThrow()
    const disguised = {
      ...verified,
      declarations: [{ ...withoutCertification, authorizationMode: 'explicit-user' as const, decisionRequired: false }],
    }
    expect(() => noCertifiedPolicyDecisionV8(disguised)).toThrow()
  })

  it('does not promote missing, mismatched or expired evidence', () => {
    const plan = buildDeferredPermissionPlan(input)
    for (
      const [projection, candidate, time] of [
        [undefined, artifact, now],
        [certification(), { ...artifact, version: '1.2.4' }, now],
        [certification(), { ...artifact, integrity: `sha256:${'b'.repeat(64)}` as const }, now],
        [certification(), artifact, new Date('2026-10-01T00:00:00Z')],
        [certification({ source: 'https://plugins.example/other' }), artifact, now],
      ] as const
    ) {
      expect(certifiedPolicyPlanV8(plan, projection, candidate, time).declarations.map(item => item.authorizationMode))
        .toEqual(['deferred', 'explicit-user'])
    }
  })

  it('retains an explicit denial rather than treating certification as a user allow', () => {
    const initial = buildDeferredPermissionPlan(input)
    const item = initial.declarations[0]!
    const plan = buildDeferredPermissionPlan({
      ...input,
      policiesV2: [{
        $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
        schemaVersion: 2,
        key: {
          profileId: input.profileId,
          identity: input.identity,
          capability: item.capability,
          scope: item.scope,
          securityFingerprint: item.securityFingerprint,
        },
        policy: 'deny-persistent',
      }],
    })
    const candidate = certifiedPolicyPlanV8(plan, certification(), artifact, now)
    expect(candidate.declarations[0]).toMatchObject({
      policy: 'deny-persistent',
      authorizationMode: 'persistent-policy',
    })
    expect(candidate.declarations[1]).toMatchObject({ authorizationMode: 'certified-policy' })
  })

  it('does not preserve a stale implicit grant after certification disappears', () => {
    const plan = buildDeferredPermissionPlan(input)
    const stale = {
      ...plan,
      declarations: [{
        ...plan.declarations[1]!,
        authorizationMode: 'certified-implicit' as const,
        decisionRequired: false,
        certification: certification(),
      }],
    }
    const candidate = certifiedPolicyPlanV8(stale, undefined, artifact, now)
    expect(candidate.declarations[0]).toMatchObject({ authorizationMode: 'explicit-user', decisionRequired: true })
    expect(candidate.declarations[0]?.certification).toBeUndefined()
  })
})
