import { normalizeCertifiedPermissionProjectionV1 } from './permission-model-v4.js'
import type { CordisXCertifiedPermissionProjectionV1 } from './permission-contracts.js'
import type { DeferredPermissionItem, DeferredPermissionPlan } from './permission-deferral.js'

export const CERTIFIED_POLICY_PLAN_SCHEMA_V8 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-plan.v8.schema.json'
export const CERTIFIED_POLICY_DECISION_SCHEMA_V8 =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-decision.v8.schema.json'

/** Opaque owner reference; it does not claim that a reviewer approved every operation. */
export interface HostCertifiedArtifactReferenceV1 {
  readonly kind: 'host-verified-certified-artifact'
  readonly pluginId: string
  readonly version: string
  readonly integrity: `sha256:${string}`
  readonly fingerprint: `sha256:${string}`
  readonly revision: string
  readonly expiresAt: string
}

export type CertifiedPolicyItemV8 = Omit<DeferredPermissionItem, 'authorizationMode'> & {
  readonly authorizationMode: DeferredPermissionItem['authorizationMode'] | 'certified-policy'
}

export interface CertifiedPolicyPlanV8
  extends Omit<DeferredPermissionPlan, '$schema' | 'schemaVersion' | 'declarations'>
{
  readonly $schema: typeof CERTIFIED_POLICY_PLAN_SCHEMA_V8
  readonly schemaVersion: 8
  readonly declarations: readonly CertifiedPolicyItemV8[]
}

/** A Host-origin decision is valid only when the plan has no remaining review. */
export function noCertifiedPolicyDecisionV8(plan: CertifiedPolicyPlanV8) {
  if (
    plan.$schema !== CERTIFIED_POLICY_PLAN_SCHEMA_V8 || plan.schemaVersion !== 8
    || plan.declarations.some(item =>
      item.decisionRequired
      || item.authorizationMode === 'explicit-user'
      || item.required && item.policy === 'deny-persistent'
      || item.authorizationMode === 'deferred'
        && (item.required || plan.operation === 'runtime' || item.policy !== 'ask')
      || (item.authorizationMode === 'certified-policy' || item.authorizationMode === 'certified-implicit')
        && (item.policy !== 'ask' || item.certification === undefined)
      || item.authorizationMode === 'certified-policy'
        && (item.certification?.kind !== 'host-verified-certified-artifact'
          || item.certification.pluginId !== plan.identity.pluginId
          || !/^sha256:[a-f0-9]{64}$/u.test(item.certification.integrity)
          || !/^sha256:[a-f0-9]{64}$/u.test(item.certification.fingerprint))
      || item.authorizationMode === 'persistent-policy' && item.policy === 'ask'
    )
  ) throw new Error('certified policy plan still requires a decision or denies required authority')
  return Object.freeze({
    $schema: CERTIFIED_POLICY_DECISION_SCHEMA_V8,
    schemaVersion: 8 as const,
    origin: 'host-no-decision' as const,
    planId: plan.planId,
    operation: plan.operation,
    profileId: plan.profileId,
    identity: plan.identity,
    binding: plan.binding,
    decisions: Object.freeze([]),
  })
}

/**
 * Project a Host-validated v7 plan into the v8 Host trust policy.
 *
 * The caller must obtain `projection` from the current Host-owned certification
 * authority. Structural validation here does not turn plugin-supplied metadata
 * into authority. The caller must also fence dispatch against subsequent trust,
 * generation and policy changes; this function does not create a runtime lease.
 */
export function certifiedPolicyPlanV8(
  plan: DeferredPermissionPlan,
  projection: CordisXCertifiedPermissionProjectionV1 | undefined,
  artifact: Readonly<{ version: string; integrity: `sha256:${string}` }>,
  now: Date,
): CertifiedPolicyPlanV8 {
  const current = normalizeCertifiedPermissionProjectionV1(projection, plan.identity, artifact, now)
  return certifiedPolicyPlanFromReferenceV8(
    plan,
    current && {
      kind: 'host-verified-certified-artifact',
      pluginId: current.pluginId,
      version: current.version,
      integrity: current.integrity,
      fingerprint: current.fingerprint,
      revision: current.revision,
      expiresAt: current.expiresAt,
    },
    artifact,
    now,
  )
}

/** Caller must already have authenticated this owner-issued reference. */
export function certifiedPolicyPlanFromReferenceV8(
  plan: DeferredPermissionPlan,
  reference: HostCertifiedArtifactReferenceV1 | undefined,
  artifact: Readonly<{ version: string; integrity: `sha256:${string}` }>,
  now: Date,
): CertifiedPolicyPlanV8 {
  const current = reference?.kind === 'host-verified-certified-artifact'
      && reference.pluginId === plan.identity.pluginId && reference.version === artifact.version
      && reference.integrity === artifact.integrity && /^sha256:[a-f0-9]{64}$/u.test(reference.fingerprint)
      && Number.isFinite(Date.parse(reference.revision)) && Date.parse(reference.expiresAt) > now.getTime()
    ? reference
    : undefined
  const declarations = plan.declarations.map((item): CertifiedPolicyItemV8 => {
    if (item.policy !== 'ask' || item.reviewIntent !== undefined) return item
    if (current === undefined) {
      if (item.authorizationMode !== 'certified-implicit') return item
      const { certification: _stale, ...withoutCertification } = item
      const deferred = plan.operation !== 'runtime' && !item.required
      return Object.freeze({
        ...withoutCertification,
        authorizationMode: deferred ? 'deferred' : 'explicit-user',
        decisionRequired: !deferred,
      })
    }
    return Object.freeze({
      ...item,
      authorizationMode: 'certified-policy',
      decisionRequired: false,
      certification: Object.freeze({ ...current }),
    })
  })
  return Object.freeze({
    ...plan,
    $schema: CERTIFIED_POLICY_PLAN_SCHEMA_V8,
    schemaVersion: 8,
    declarations: Object.freeze(declarations),
  })
}
