import { expect, it } from 'vitest'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V2 } from '../packages/cli/src/permission-contracts.js'
import { normalizePermissionPolicyRecordV2 } from '../packages/cli/src/permission-model-v2.js'
import {
  runtimeGrantPolicyRevision,
  ServiceRendererRuntimeGrants,
} from '../packages/cli/src/cli/service-renderer-runtime-grants.js'

it('keeps installation write grants unavailable until commit and revokes them after a policy change', () => {
  const grants = new ServiceRendererRuntimeGrants()
  const record = normalizePermissionPolicyRecordV2({
    $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
    schemaVersion: 2,
    key: {
      profileId: 'default',
      identity: { pluginId: 'fixture', source: 'https://example.test/fixture' },
      capability: 'tasks.create',
      scope: { providers: ['codex'], cwdRoots: ['/workspace'] },
      securityFingerprint: `sha256:${'a'.repeat(64)}`,
    },
    policy: 'ask',
  })
  const base = { record, digest: `sha256:${'b'.repeat(64)}`, moduleGeneration: 'generation' }
  const first = grants.issueActivation({ ...base, transactionId: 'first' })
  const use = { ...base, rendererId: 'c'.repeat(64) }
  expect(grants.consumeActivation({ ...use, transactionId: 'first' })).toBe(false)
  const initial = runtimeGrantPolicyRevision([])
  first.finish(true, initial)
  const changed = runtimeGrantPolicyRevision([{ ...record, policy: 'deny-persistent' }])
  expect(grants.consumeActivation({ ...use, policyRevision: changed })).toBe(false)
  expect(grants.consumeActivation({ ...use, policyRevision: initial })).toBe(false)

  const second = grants.issueActivation({ ...base, transactionId: 'second' })
  second.finish(true, initial)
  expect(grants.consumeActivation({ ...use, policyRevision: initial })).toBe(true)
  expect(grants.consumeActivation({ ...use, policyRevision: initial })).toBe(false)

  const unverified = grants.issueActivation({ ...base, transactionId: 'third' })
  unverified.finish(true)
  expect(grants.consumeActivation({ ...use, policyRevision: initial })).toBe(false)
})
