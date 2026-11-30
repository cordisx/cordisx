import { webcrypto } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createOwnerAdapterPermissionPolicy } from '../packages/cli/src/cli/owner-adapter-permission-policy.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { prepareNativePermissionBootstrap } from '../packages/cli/src/renderer/native-permission-bootstrap.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V5 } from '../packages/cli/src/permission-contracts.js'
import { nativePermissionPrompt } from '../packages/cli/src/renderer/native-permission-prompt.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'

it('requires the service to confirm and record a native Host DOM one-time grant', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-native-host-dom-owner-'))
  const profileId = 'default', generation = 'owner-1', moduleGeneration = 'module-1'
  const rendererId = 'a'.repeat(64), digest = `sha256:${'c'.repeat(64)}` as const
  const identity = { id: 'demo', source: 'https://example.test/plugin' }
  const declaration = {
    name: 'ui.host-dom.read',
    required: false,
    scope: { rootIds: ['app.shell'], operations: ['read-text'] },
    rationale: {
      title: { key: 'title', fallback: 'Read page' },
      description: { key: 'description', fallback: 'Read page' },
      feature: { key: 'feature', fallback: 'Feature' },
      deniedBehavior: { key: 'denied', fallback: 'Unavailable' },
    },
    security: { dataUse: 'ephemeral', retention: 'runtime', externalTransfer: false },
  }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V5,
    schemaVersion: 5,
    id: identity.id,
    services: [],
    capabilities: [declaration],
  }
  const active = {
    recordKind: 'active',
    profileId,
    runtimeGeneration: generation,
    plugins: [{ id: identity.id, version: '1.0.0', digest, moduleGeneration, enabled: true, dependencies: [] }],
  }
  const controller = new AbortController()
  const context = { rendererId, signal: controller.signal, current: () => true, live: () => true } as never
  const proof = new OwnerAdapterPermissionProof({ profileId, generation })
  const journal = new PermissionDecisionJournal({ homeDir, profileId })
  const handler = createOwnerAdapterPermissionPolicy({
    homeDir,
    configPath: path.join(homeDir, 'config.json'),
    profileId,
    generation,
    lifecycle: { snapshot: () => ({ active, registryEpoch: 1 }) } as never,
    loadPolicies: async () => [],
    journal,
    proof,
    loadPackage: (async () => ({
      digest,
      identitySource: identity.source,
      artifactIntegrity: digest,
      browserArtifact: {},
      manifest: { id: identity.id, version: '1.0.0', dependencies: [], runtimeManifest: manifest },
    })) as never,
    runtime: () => ({ bootstrap: {} as never, consumers: {} as never, fence: async () => ({} as never) }),
  })
  vi.stubGlobal('crypto', webcrypto)
  globalThis.__cordisxPermissionPolicyRequestV1 = payload => {
    const request = JSON.parse(payload) as { kind: string; requestId: string; keyId: string; key: unknown }
    void handler({ kind: 'permission-key-register', keyId: request.keyId, key: request.key }, context).then(
      () =>
        globalThis.__cordisxPermissionPolicyReceiveV1?.(
          JSON.stringify({ requestId: request.requestId, ok: true, value: true }),
        ),
      () =>
        globalThis.__cordisxPermissionPolicyReceiveV1?.(JSON.stringify({ requestId: request.requestId, ok: false })),
    )
  }
  const prepared = await prepareNativePermissionBootstrap({
    profileId,
    generation,
    ownerPermissionSnapshot: true,
    nativeOwnerPermissionReview: true,
    permissionBridgeToken: 'd'.repeat(64),
    ownerPolicyVerification: { rendererId, publicKey: 'test' },
  } as never)
  const signer = prepared.standalonePermissionSigner!
  const ordinary = {
    request: async () => undefined,
    requestV4: async (plan: any) => {
      const view = new PermissionAuthorizationViewModel(plan)
      view.select('ui.host-dom.read', 'allow-once')
      const selected = view.confirm()
      return selected.status === 'confirmed' && selected.decision.schemaVersion === 4 ? selected.decision : undefined
    },
  }
  const prompt = nativePermissionPrompt(
    ordinary,
    { dispose() {}, isReviewing: () => false, isDomLeaseVisible: () => true } as never,
  )
  let issued: any
  prompt.bindHostDomDecision(async (plan, decision, artifact) => {
    issued = await signer.signHostDomOnce('request-1', artifact, plan, decision)
    return await handler({
      kind: 'permission-once',
      requestId: 'request-1',
      record: issued.record,
      decision: issued.decision,
      proof: issued.proof,
    }, context) === true
  })
  const broker = new PermissionBroker(
    new MemoryPermissionPolicyStore(),
    { request: async () => 'deny' },
    () => new Date(),
    1_000,
    profileId,
    generation,
    undefined,
    undefined,
    prompt,
  )
  broker.register(
    identity,
    normalizePluginManifest(manifest, identity.id),
    { pluginId: identity.id, moduleGeneration },
    undefined,
    { version: '1.0.0', integrity: digest },
  )
  try {
    expect(await broker.authorizeHostDom(identity, 'ui.host-dom.read', 'app.shell', ['read-text']))
      .toMatchObject({ authorized: true })
    expect(await journal.recent([issued.record])).toMatchObject([{
      entry: { client: 'codex', changes: [{ capability: 'ui.host-dom.read', policy: 'allow-once' }] },
      committedAt: expect.any(String),
    }])
    await expect(
      handler({
        kind: 'permission-once',
        requestId: 'request-1',
        record: issued.record,
        decision: issued.decision,
        proof: issued.proof,
      }, context),
    ).rejects.toThrow()
  } finally {
    broker.dispose()
    prompt.dispose?.()
    signer.close()
    proof.close()
    controller.abort()
    globalThis.__cordisxPermissionPolicyRequestV1 = undefined
    globalThis.__cordisxPermissionPolicyReceiveV1 = undefined
    vi.unstubAllGlobals()
    await rm(homeDir, { recursive: true, force: true })
  }
})
