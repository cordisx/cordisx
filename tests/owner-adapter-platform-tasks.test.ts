import { webcrypto } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  buildPermissionAuthorizationPlanV2,
  CapabilityRiskCatalog,
} from '../packages/cli/src/capability-risk-catalog.js'
import { createOwnerAdapterPermissionPolicy } from '../packages/cli/src/cli/owner-adapter-permission-policy.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { createOwnerAdapterPlatformTasks } from '../packages/cli/src/cli/owner-adapter-platform-tasks.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import {
  runtimeGrantPolicyRevision,
  ServiceRendererRuntimeGrants,
} from '../packages/cli/src/cli/service-renderer-runtime-grants.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { exactCertification } from './suites/plugin-lifecycle.fixtures.js'

it('consumes a signed native task authorization in the service for the approved plugin and target', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-native-task-owner-'))
  const profileId = 'default', generation = 'owner-1', moduleGeneration = 'module-1'
  const rendererId = 'a'.repeat(64), keyId = 'b'.repeat(64), secret = 'c'.repeat(64)
  const digest = `sha256:${'d'.repeat(64)}` as const
  const identity = { id: 'demo', source: 'https://example.test/plugin' }
  const manifest = {
    $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
    schemaVersion: 13,
    id: identity.id,
    services: [],
    capabilities: [{ name: 'tasks.create', required: false, scope: { runtime: 'exact-request' } }, {
      name: 'models.read',
      required: false,
      scope: { providers: ['codex'] },
    }, {
      name: 'tasks.control',
      required: false,
      scope: { runtime: 'exact-request' },
    }],
  }
  const staged = {
    digest,
    identitySource: identity.source,
    artifactIntegrity: digest,
    browserArtifact: {},
    manifest: { id: identity.id, version: '1.0.0', dependencies: [], runtimeManifest: manifest },
  }
  const active = {
    recordKind: 'active',
    profileId,
    runtimeGeneration: generation,
    plugins: [{ id: identity.id, version: '1.0.0', digest, moduleGeneration, enabled: true, dependencies: [] }],
  }
  const lifecycle = { snapshot: () => ({ active, registryEpoch: 1 }) }
  const controller = new AbortController()
  const context = { secret, rendererId, signal: controller.signal, current: () => true, live: () => true }
  const grants = new ServiceRendererRuntimeGrants()
  const proof = new OwnerAdapterPermissionProof({ profileId, generation })
  const signer = await createStandalonePermissionSigner({ rendererId, profileId, generation }, {
    crypto: webcrypto as unknown as Crypto,
    target: 'native',
  })
  const loadPackage = (async () => staged) as never
  const permission = createOwnerAdapterPermissionPolicy({
    homeDir,
    configPath: path.join(homeDir, 'config.json'),
    profileId,
    generation,
    lifecycle: lifecycle as never,
    loadPolicies: async () => [],
    journal: new PermissionDecisionJournal({ homeDir, profileId }),
    proof,
    loadPackage,
    runtime: () => ({
      bootstrap: { permissionAccess: { runtimeOnceGrants: grants } } as never,
      consumers: {} as never,
      fence: async () => ({} as never),
    }),
  })
  const model = { providerId: 'codex', modelId: 'model-1' }
  const ref = { providerId: 'codex', remoteSessionId: 'session-1' }
  const create = vi.fn(async () => ({ ok: true as const, value: { ref, model, cwd: '/work' } }))
  const control = vi.fn(async () => ({
    ok: true as const,
    value: { action: 'archive' as const, session: { ref, model, cwd: '/work', state: 'archived' as const } },
  }))
  const adapter = {
    listModels: async () => ({ ok: true, value: { models: [{ ref: model }] } }),
    createTask: create,
    readTask: async () => ({ ok: true, value: { ref, model, cwd: '/work', turns: [] } }),
    controlTask: control,
  }
  const platform = {
    listModels: adapter.listModels,
    withExactProviderGeneration: async (_id: string, operation: (value: unknown) => unknown) =>
      await operation(adapter),
  }
  const tasks = createOwnerAdapterPlatformTasks({
    homeDir,
    profileId,
    generation,
    lifecycle: lifecycle as never,
    loadPolicies: async () => [],
    configured: () => undefined,
    loadPackage,
    runtime: () => ({ platform: platform as never, grants }),
  })
  const plan = buildPermissionAuthorizationPlanV2({
    planId: 'auth-1',
    operation: 'runtime',
    profileId,
    identity: { pluginId: identity.id, source: identity.source },
    binding: { operationId: 'auth-1', requestId: 'auth-1', runtimeGeneration: generation, moduleGeneration },
    declarations: [{ name: 'tasks.create', required: false, scope: { providers: ['codex'], cwdRoots: ['/work'] } }],
    policies: [],
    contextFor: () => ({
      operation: 'runtime',
      providerKind: 'current-connection',
      providerTrust: 'configured',
      availability: 'supported',
    }),
  }, new CapabilityRiskCatalog())
  const view = new PermissionAuthorizationViewModel(plan)
  view.select('tasks.create', 'allow-once')
  const choice = view.confirm()
  if (choice.status !== 'confirmed' || choice.decision.schemaVersion !== 2) throw new Error('fixture failed')
  try {
    await permission({ kind: 'permission-key-register', keyId, key: signer.publicKey }, context)
    const signed = await signer.signRuntimeOnce('auth-1', plan, choice.decision)
    await permission({
      kind: 'permission-once',
      requestId: 'auth-1',
      record: signed.record,
      decision: signed.decision,
      proof: { keyId, proof: signed.proof },
    }, context)
    const token = issueOwnerDocumentPrincipalToken(secret, {
      profileId,
      generation,
      moduleGeneration,
      identity: { pluginId: identity.id, source: identity.source },
    })
    const payload = JSON.stringify({
      version: 1,
      requestId: 'call-1',
      authorizationRequestId: 'auth-1',
      token,
      operation: 'create',
      input: { model, cwd: '/work' },
    })
    expect(await tasks(payload, { ...context, secret: 'f'.repeat(64) })).toMatchObject({ ok: false })
    expect(await tasks(payload, context)).toMatchObject({ ok: true, value: { status: 'created', session: { ref } } })
    expect(await tasks(payload, context)).toMatchObject({ ok: false })
    expect(create).toHaveBeenCalledOnce()
    const installedTasks = createOwnerAdapterPlatformTasks({
      homeDir,
      profileId,
      generation,
      lifecycle: lifecycle as never,
      loadPolicies: async () => [],
      configured: () => undefined,
      loadPackage: (async () => ({
        ...staged,
        manifest: {
          ...staged.manifest,
          runtimeManifest: {
            ...manifest,
            capabilities: [{
              name: 'tasks.create',
              required: true,
              scope: { providers: ['codex'], cwdRoots: ['/work'] },
            }],
          },
        },
      })) as never,
      runtime: () => ({ platform: platform as never, grants }),
    })
    const installGrant = grants.issueActivation({
      transactionId: 'install-1',
      issuerRendererId: rendererId,
      record: signed.record,
      moduleGeneration,
      digest,
    })
    installGrant.finish(true, runtimeGrantPolicyRevision([]))
    expect(await installedTasks(payload, { ...context, rendererId: 'e'.repeat(64) })).toMatchObject({ ok: false })
    expect(await installedTasks(payload, context)).toMatchObject({ ok: true, value: { status: 'created' } })
    expect(await installedTasks(payload, context)).toMatchObject({ ok: false })
    expect(create).toHaveBeenCalledTimes(2)
    const superseded = grants.issueActivation({
      transactionId: 'install-2',
      issuerRendererId: rendererId,
      record: signed.record,
      moduleGeneration,
      digest,
    })
    superseded.finish(true, runtimeGrantPolicyRevision([]))
    grants.invalidateForPolicyMutation()
    expect(await installedTasks(payload, context)).toMatchObject({ ok: false })
    const modelPlan = buildPermissionAuthorizationPlanV2({
      planId: 'models-1',
      operation: 'runtime',
      profileId,
      identity: { pluginId: identity.id, source: identity.source },
      binding: { operationId: 'models-1', requestId: 'models-1', runtimeGeneration: generation, moduleGeneration },
      declarations: [{ name: 'models.read', required: false, scope: { providers: ['codex'] } }],
      policies: [],
      contextFor: () => ({
        operation: 'runtime',
        providerKind: 'current-connection',
        providerTrust: 'configured',
        availability: 'supported',
      }),
    }, new CapabilityRiskCatalog())
    const modelView = new PermissionAuthorizationViewModel(modelPlan)
    modelView.select('models.read', 'allow-once')
    const modelChoice = modelView.confirm()
    if (modelChoice.status !== 'confirmed' || modelChoice.decision.schemaVersion !== 2) {
      throw new Error('fixture failed')
    }
    const modelSigned = await signer.signRuntimeOnce('models-1', modelPlan, modelChoice.decision)
    await permission({
      kind: 'permission-once',
      requestId: 'models-1',
      record: modelSigned.record,
      decision: modelSigned.decision,
      proof: { keyId, proof: modelSigned.proof },
    }, context)
    expect(
      await tasks(
        JSON.stringify({
          version: 1,
          requestId: 'model-call',
          authorizationRequestId: 'models-1',
          token,
          operation: 'models',
          input: { providerIds: ['codex'] },
        }),
        context,
      ),
    )
      .toMatchObject({ ok: true, value: { models: [{ ref: model }] } })
    const controlPlan = buildPermissionAuthorizationPlanV2({
      planId: 'control-1',
      operation: 'runtime',
      profileId,
      identity: { pluginId: identity.id, source: identity.source },
      binding: { operationId: 'control-1', requestId: 'control-1', runtimeGeneration: generation, moduleGeneration },
      declarations: [{ name: 'tasks.control', required: false, scope: { sessions: [ref] } }],
      policies: [],
      contextFor: () => ({
        operation: 'runtime',
        providerKind: 'current-connection',
        providerTrust: 'configured',
        availability: 'supported',
      }),
    }, new CapabilityRiskCatalog())
    const controlView = new PermissionAuthorizationViewModel(controlPlan)
    controlView.select('tasks.control', 'allow-once')
    const controlChoice = controlView.confirm()
    if (controlChoice.status !== 'confirmed' || controlChoice.decision.schemaVersion !== 2) {
      throw new Error('fixture failed')
    }
    const controlSigned = await signer.signRuntimeOnce('control-1', controlPlan, controlChoice.decision)
    await permission({
      kind: 'permission-once',
      requestId: 'control-1',
      record: controlSigned.record,
      decision: controlSigned.decision,
      proof: { keyId, proof: controlSigned.proof },
    }, context)
    const controlPayload = JSON.stringify({
      version: 1,
      requestId: 'control-call',
      authorizationRequestId: 'control-1',
      token,
      operation: 'control-task',
      input: { action: 'archive', session: ref },
    })
    expect(await tasks(controlPayload, context)).toMatchObject({ ok: true, value: { action: 'archive' } })
    expect(await tasks(controlPayload, context)).toMatchObject({ ok: false })
    expect(control).toHaveBeenCalledOnce()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
    let certified = true
    const certifiedTasks = createOwnerAdapterPlatformTasks({
      homeDir,
      profileId,
      generation,
      lifecycle: lifecycle as never,
      loadPolicies: async () => [],
      configured: () => undefined,
      loadPackage,
      runtime: () => ({ platform: platform as never, grants }),
      certifiedPermissionForArtifact: async artifact => certified ? exactCertification(artifact) : undefined,
    })
    expect(await certifiedTasks(payload, context)).toMatchObject({ ok: true, value: { status: 'created' } })
    certified = false
    expect(await certifiedTasks(payload, context)).toMatchObject({ ok: false })
  } finally {
    vi.useRealTimers()
    controller.abort()
    signer.close()
    proof.close()
    await rm(homeDir, { recursive: true, force: true })
  }
})
