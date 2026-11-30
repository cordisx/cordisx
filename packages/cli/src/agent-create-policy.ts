import { normalizePermissionIdentityV2, normalizePermissionLocalIdV2, sha256Hex } from './permission-model-v2.js'

export const AGENT_CREATE_POLICY_SCHEMA =
  'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-policy.v6.schema.json'

/** A policy for new Sessions, never an authority over an existing Session. */
export interface AgentCreatePolicy {
  readonly $schema: typeof AGENT_CREATE_POLICY_SCHEMA
  readonly schemaVersion: 6
  readonly key: {
    readonly profileId: string
    readonly identity: { readonly source: string; readonly pluginId: string }
    readonly capability: 'agents.create'
    readonly scope: { readonly newSessions: true }
    readonly securityFingerprint: `sha256:${string}`
  }
  readonly policy: 'ask' | 'allow-persistent' | 'deny-persistent'
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} is invalid`)
  return value as Record<string, unknown>
}

function exact(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  if (Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error(`${label} contains invalid fields`)
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => [key, canonical(item)]),
  )
}

export function normalizeAgentCreatePolicy(value: unknown, label = 'Agent creation policy'): AgentCreatePolicy {
  const record = object(value, label)
  exact(record, ['$schema', 'schemaVersion', 'key', 'policy'], label)
  if (record.$schema !== AGENT_CREATE_POLICY_SCHEMA || record.schemaVersion !== 6) throw new Error(`${label} schema`)
  const key = object(record.key, `${label}.key`)
  exact(key, ['profileId', 'identity', 'capability', 'scope', 'securityFingerprint'], `${label}.key`)
  const scope = object(key.scope, `${label}.key.scope`)
  exact(scope, ['newSessions'], `${label}.key.scope`)
  if (
    key.capability !== 'agents.create' || scope.newSessions !== true
    || typeof key.securityFingerprint !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(key.securityFingerprint)
    || record.policy !== 'ask' && record.policy !== 'allow-persistent' && record.policy !== 'deny-persistent'
  ) throw new Error(`${label} is invalid`)
  return Object.freeze({
    $schema: AGENT_CREATE_POLICY_SCHEMA,
    schemaVersion: 6,
    key: Object.freeze({
      profileId: normalizePermissionLocalIdV2(key.profileId, `${label}.key.profileId`),
      identity: normalizePermissionIdentityV2(key.identity, `${label}.key.identity`),
      capability: 'agents.create',
      scope: Object.freeze({ newSessions: true }),
      securityFingerprint: key.securityFingerprint as `sha256:${string}`,
    }),
    policy: record.policy,
  })
}

/** Bind the policy to the complete owner-verified declaration. */
export function agentCreatePolicyRecord(input: {
  readonly profileId: string
  readonly identity: { readonly source: string; readonly pluginId: string }
  readonly declaration: { readonly name: string; readonly scope: object }
  readonly policy: AgentCreatePolicy['policy']
}): AgentCreatePolicy {
  if (input.declaration.name !== 'agents.create' || Object.keys(input.declaration.scope).length !== 0) {
    throw new Error('Agent creation declaration is not unbound')
  }
  return normalizeAgentCreatePolicy({
    $schema: AGENT_CREATE_POLICY_SCHEMA,
    schemaVersion: 6,
    key: {
      profileId: input.profileId,
      identity: input.identity,
      capability: 'agents.create',
      scope: { newSessions: true },
      securityFingerprint: `sha256:${sha256Hex(JSON.stringify(canonical(input.declaration)))}`,
    },
    policy: input.policy,
  })
}

/** Return the future-creation policy only for an unbound creation declaration. */
export function agentCreatePolicyForRequest(
  profileId: string,
  identity: { readonly source: string; readonly id: string },
  declaration: { readonly name: string; readonly scope: object } | undefined,
  scopeKind: string,
  policy: AgentCreatePolicy['policy'] = 'ask',
): AgentCreatePolicy | undefined {
  if (scopeKind !== 'host-create' || declaration?.name !== 'agents.create' || Object.keys(declaration.scope).length) {
    return undefined
  }
  return agentCreatePolicyRecord({
    profileId,
    identity: { source: identity.source, pluginId: identity.id },
    declaration,
    policy,
  })
}

export function agentCreatePolicyKey(record: AgentCreatePolicy): string {
  const item = normalizeAgentCreatePolicy(record)
  return JSON.stringify([
    item.key.profileId,
    item.key.identity.source,
    item.key.identity.pluginId,
    item.key.capability,
    item.key.scope,
    item.key.securityFingerprint,
  ])
}
