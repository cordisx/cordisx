import { webcrypto } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import {
  buildPermissionAuthorizationPlanV2,
  CapabilityRiskCatalog,
} from '../packages/cli/src/capability-risk-catalog.js'
import { ownerDeclaredRuntimePolicy } from '../packages/cli/src/cli/owner-adapter-runtime-declaration.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V2 } from '../packages/cli/src/permission-contracts.js'
import {
  normalizePermissionPolicyRecordV2,
  permissionSecurityFingerprint,
} from '../packages/cli/src/permission-model-v2.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { prepareStandaloneRuntimePolicyAdoption } from '../packages/cli/src/renderer/standalone-runtime-policy-adoption.js'
import { nativePermissionPrompt } from '../packages/cli/src/renderer/native-permission-prompt.js'
import { standalonePermissionPrompt } from '../packages/cli/src/renderer/standalone-runtime-prompt.js'

const profileId = 'default', generation = 'owner-1', moduleGeneration = 'module-1'
const identity = { id: 'demo', source: 'file:///fixture.js' }
const catalog = new CapabilityRiskCatalog()
const manifest = {
  $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
  schemaVersion: 13,
  id: identity.id,
  services: [],
  capabilities: [{ name: 'tasks.create', required: false, scope: { runtime: 'exact-request' } }],
}
const declaration = {
  name: 'tasks.create' as const,
  required: false,
  scope: { providers: ['codex'], cwdRoots: ['/workspace'] },
}
const record = normalizePermissionPolicyRecordV2({
  $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
  schemaVersion: 2,
  key: {
    profileId,
    identity: { pluginId: identity.id, source: identity.source },
    capability: declaration.name,
    scope: declaration.scope,
    securityFingerprint: permissionSecurityFingerprint(catalog.version, declaration),
  },
  policy: 'allow-persistent',
})

it('offers a saved Web runtime decision only after the service admits the page', async () => {
  const plan = buildPermissionAuthorizationPlanV2({
    planId: 'runtime-web',
    operation: 'runtime',
    profileId,
    identity: { pluginId: identity.id, source: identity.source },
    binding: { operationId: 'runtime-web', runtimeGeneration: generation, moduleGeneration },
    declarations: [declaration],
    policies: [],
    contextFor: () => ({
      operation: 'runtime',
      providerKind: 'current-connection',
      providerTrust: 'configured',
      availability: 'supported',
    }),
  }, catalog)
  const view = new PermissionAuthorizationViewModel(plan)
  view.select('tasks.create', 'allow-persistent')
  const choice = view.confirm()
  if (choice.status !== 'confirmed' || choice.decision.schemaVersion !== 2) throw new Error('fixture failed')
  let admitted = false
  const ordinary = { request: vi.fn(async () => choice.decision) }
  const prompt = standalonePermissionPrompt(ordinary, { dispose() {} } as never, () => admitted)
  const cleanup = vi.fn()
  const authorize = vi.fn(async () => cleanup)
  prompt.bindRuntimeDecision(authorize)
  const artifact = { version: '1.0.0', integrity: `sha256:${'c'.repeat(64)}` as const }
  const context = { ownerReviewEligible: true, ownerReviewArtifact: artifact }
  expect(await prompt.request(plan, identity, context)).toBeUndefined()
  expect(ordinary.request).toHaveBeenLastCalledWith(plan, identity, { ownerReviewEligible: false })
  expect(authorize).not.toHaveBeenCalled()
  admitted = true
  const result = await prompt.request(plan, identity, context)
  expect(result).toEqual(choice.decision)
  expect(ordinary.request).toHaveBeenLastCalledWith(plan, identity, { ownerReviewEligible: true })
  prompt.releaseRuntimeDecision?.(choice.decision)
  expect(cleanup).toHaveBeenCalledOnce()
  prompt.dispose?.()
})

it('synchronizes only a declared exact target and makes it available for settings', async () => {
  expect(ownerDeclaredRuntimePolicy({ manifest, pluginId: identity.id, record })).toBe(true)
  const broadened = { ...record, key: { ...record.key, scope: { ...record.key.scope, providers: ['codex', 'other'] } } }
  expect(ownerDeclaredRuntimePolicy({ manifest, pluginId: identity.id, record: broadened })).toBe(false)
  const input = {
    profileId,
    identity,
    declarations: new Map(),
    exactCapabilities: new Set(['tasks.create']),
    catalog,
    current: [],
    expected: [],
    updates: [record],
    candidate: [record],
  }
  expect(prepareStandaloneRuntimePolicyAdoption(input)).toEqual([record])
  expect(prepareStandaloneRuntimePolicyAdoption({ ...input, updates: [broadened], candidate: [broadened] }))
    .toBeUndefined()
  expect(prepareStandaloneRuntimePolicyAdoption({ ...input, exactCapabilities: new Set() })).toBeUndefined()

  const store = new MemoryPermissionPolicyStore()
  const broker = new PermissionBroker(
    store,
    { request: async () => 'deny' },
    () => new Date(),
    30_000,
    profileId,
    generation,
  )
  broker.register(identity, normalizePluginManifest(manifest, identity.id), { pluginId: identity.id, moduleGeneration })
  expect(
    await broker.adoptOwnerRuntimePolicies({
      requestId: 'request-1',
      origin: false,
      identity,
      moduleGeneration,
      expected: [],
      updates: [record],
      candidate: [record],
    }),
  ).toBe(true)
  expect(broker.snapshots()).toContainEqual(expect.objectContaining({
    identity,
    capability: 'tasks.create',
    scope: declaration.scope,
    policy: 'allow',
    fingerprint: record.key.securityFingerprint,
  }))
  expect(broker.reviewPolicyV2(identity, 'tasks.create', 'deny-persistent', record.key.securityFingerprint).observed)
    .toBe('allow-persistent')
  expect(() => broker.reviewPolicyV2(identity, 'tasks.create', 'ask', 'wrong')).toThrow()
  await broker.setPolicyV2(identity, 'tasks.create', 'ask', record.key.securityFingerprint)
  expect(broker.policyV2(identity, 'tasks.create', undefined, record.key.securityFingerprint)).toBe('ask')
  broker.dispose()
})

it('binds a persistent runtime choice to the exact target, artifact, and service owner', async () => {
  const rendererId = 'a'.repeat(64), keyId = 'b'.repeat(64)
  const artifact = { version: '1.0.0', integrity: `sha256:${'c'.repeat(64)}` as const }
  const signal = new AbortController()
  const context = { rendererId, signal: signal.signal, current: () => true, live: () => true } as never
  const signer = await createStandalonePermissionSigner({ rendererId, profileId, generation }, {
    crypto: webcrypto as unknown as Crypto,
    target: 'native',
  })
  const proof = new OwnerAdapterPermissionProof({ profileId, generation })
  try {
    proof.register(context, keyId, signer.publicKey)
    const plan = buildPermissionAuthorizationPlanV2({
      planId: 'runtime-1',
      operation: 'runtime',
      profileId,
      identity: { pluginId: identity.id, source: identity.source },
      binding: { operationId: 'runtime-1', runtimeGeneration: generation, moduleGeneration },
      declarations: [declaration],
      policies: [],
      contextFor: () => ({
        operation: 'runtime',
        providerKind: 'current-connection',
        providerTrust: 'configured',
        availability: 'supported',
      }),
    }, catalog)
    const view = new PermissionAuthorizationViewModel(plan)
    view.select('tasks.create', 'allow-persistent')
    const selection = view.confirm()
    if (selection.status !== 'confirmed' || selection.decision.schemaVersion !== 2) throw new Error('fixture failed')
    const cancel = signer.noteRuntimeDecision(plan, selection.decision, artifact)
    expect(cancel).toBeTypeOf('function')
    const signed = await signer.sign('request-1', [record])
    const payload = {
      context,
      requestId: 'request-1',
      records: [record],
      expected: [],
      moduleGeneration,
      artifact,
      proof: { keyId, proof: signed },
    }
    expect(proof.authorize({ ...payload, records: [{ ...record, key: { ...record.key, scope: {} } }] })).toBe(false)
    expect(proof.authorize(payload)).toBe(true)
    expect(proof.authorize(payload)).toBe(false)
    cancel?.()

    let resolveApproval!: (value: () => void) => void
    let started!: () => void
    const approving = new Promise<() => void>(resolve => {
      resolveApproval = resolve
    })
    const entered = new Promise<void>(resolve => {
      started = resolve
    })
    const cleanup = vi.fn()
    const prompt = nativePermissionPrompt({ request: async () => selection.decision }, { dispose() {} } as never)
    prompt.bindRuntimeDecision(async () => {
      started()
      return await approving
    })
    const pending = prompt.request(plan, identity, { ownerReviewEligible: true, ownerReviewArtifact: artifact })
    await entered
    prompt.cancelV2?.(plan.planId, plan.binding)
    resolveApproval(cleanup)
    expect(await pending).toBeUndefined()
    expect(cleanup).toHaveBeenCalledOnce()
    prompt.dispose?.()
  } finally {
    signal.abort()
    proof.close()
    signer.close()
  }
})
