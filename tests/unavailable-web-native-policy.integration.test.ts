import { webcrypto } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { decodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { fenceAdapterOrigin } from '../packages/cli/src/cli/manager-origin-fence.js'
import { createOwnerAdapterPermissionPolicy } from '../packages/cli/src/cli/owner-adapter-permission-policy.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { withDeclaredRuntimeAskPolicies } from '../packages/cli/src/cli/permission-decision-history.js'
import { ServiceRendererIdentityProjection } from '../packages/cli/src/cli/service-renderer-identity.js'
import { createServiceRendererPermissionChannel } from '../packages/cli/src/cli/service-renderer-permission-channel.js'
import { ServiceOwnerPermissionConsumers } from '../packages/cli/src/cli/service-owner-permission-consumers.js'
import { loadHomeConfig } from '../packages/cli/src/config/home-config.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { attachmentHomeDigest } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import { PluginActivationStore } from '../packages/cli/src/launcher/plugin-activation.js'
import { loadPluginComposition } from '../packages/cli/src/launcher/plugin-composition.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V4 } from '../packages/cli/src/permission-contracts.js'
import { BindingPermissionPolicyStore } from '../packages/cli/src/renderer/permission-binding.js'
import { verifyOwnerPolicyPacket } from '../packages/cli/src/renderer/owner-policy-verification.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../packages/cli/src/standalone-permission-contract.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'
import { localPackageV5 } from './suites/plugin-lifecycle.fixtures.js'

it('synchronizes Web and native placeholder policies in both directions without loading its code', async () => {
  let f!: Awaited<ReturnType<typeof fixture>>
  let channel!: ReturnType<typeof createServiceRendererPermissionChannel>
  const proof = new ManagerPermissionProofAuthority({
    profileId: 'default',
    generation: 'fixture-owner',
    isCurrent: context => f.participants.peer(context.rendererId) !== undefined,
  })
  f = await fixture({
    protectProfileInputs: true,
    installedPermissionPolicy: true,
    browserManagement: true,
    permissionProof: proof,
    writeDispatch: async (context, payload) => await channel.prepare(payload, context).dispatch(),
    extraChannels: () => [['fixture-policy-evidence', {
      prepare: (_payload, context) => ({
        mode: 'read',
        dispatch: () => {
          const evidence = f.bootstrap.permissionAccess.evidence(context, 'permission-v5')
          return { policyOnly: evidence.policyOnly, identity: evidence.identity }
        },
      }),
    }]],
  })
  const signer = await createStandalonePermissionSigner({
    rendererId: f.handle.rendererId,
    profileId: f.profileId,
    generation: f.generation,
  }, { crypto: webcrypto as unknown as Crypto })
  let native: OwnerAdapterSessions | undefined
  let store: BindingPermissionPolicyStore | undefined
  let nativeBroker: PermissionBroker | undefined
  let webBroker: PermissionBroker | undefined
  let consumers: ServiceOwnerPermissionConsumers | undefined
  let nativeSigner: Awaited<ReturnType<typeof createStandalonePermissionSigner>> | undefined
  let nativeProof: OwnerAdapterPermissionProof | undefined
  try {
    const staged = await f.coordinator.stagePackageSource({
      kind: 'local-directory',
      location: pathToFileURL(await localPackageV5(f.root)).href,
    })
    const inspected = await f.coordinator.inspectStagedPackage(staged, 'inspect-placeholder')
    const plan = (await f.coordinator.permissionReviewPlanV7({
      requestId: 'review-placeholder',
      profileId: f.profileId,
      runtimeGeneration: f.generation,
      expectedRevision: 0,
      target: { kind: 'candidate', candidateId: inspected.candidateId! },
    }))!
    const required = plan.declarations.find(item => item.decisionRequired)!
    expect(
      await f.coordinator.applyPermissionReviewV7({
        requestId: 'install-placeholder',
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        expectedRevision: 0,
        decision: {
          $schema:
            'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-decision.v7.schema.json',
          schemaVersion: 7,
          origin: 'explicit-user',
          planId: plan.planId,
          operation: plan.operation,
          profileId: plan.profileId,
          identity: plan.identity,
          binding: plan.binding,
          decisions: [{
            capability: required.capability,
            scope: required.scope,
            securityFingerprint: required.securityFingerprint,
            decision: 'allow-once',
          }],
        },
      }),
    ).toMatchObject({ outcome: 'applied' })
    const active = f.lifecycle.snapshot().active
    const item = active.plugins.find(plugin => plugin.id === staged.manifest.id)!
    const plugin = (await loadPluginComposition(
      new PluginActivationStore(f.homeDir, f.profileId, f.generation),
      active,
    )).find(value => value.id === item.id)!
    const binding = {
      profileId: f.profileId,
      ownerGeneration: f.generation,
      rendererId: 'f'.repeat(64),
      signal: new AbortController().signal,
      admitted: true,
    }
    const projection = new ServiceRendererIdentityProjection({
      homeDir: f.homeDir,
      context: binding,
      isCurrent: () => true,
    })
    try {
      const projectedAlias = await projection.issueInstalled(binding, plugin, item, { unavailable: true })
      const projectedManifest = projection.unavailablePolicyManifest(binding, projectedAlias, item)
      expect(projectedManifest.capabilities.map(value => value.name)).toEqual(['models.read'])
      expect(projectedManifest.services).toEqual([])
      const records = withDeclaredRuntimeAskPolicies([], f.profileId, {
        id: item.id,
        source: staged.identitySource,
      }, staged.manifest.runtimeManifest)
      const visible = projection.projectManagerPolicies(binding, projectedAlias, item.id, records, item)
      expect(visible).toHaveLength(1)
      expect(visible[0]!.key.identity.source).toBe(projectedAlias)
      expect(projection.resolveManagerPolicies(binding, projectedAlias, item.id, visible, item)).toEqual(records)
      const broadened = { ...visible[0]!, key: { ...visible[0]!.key, scope: {} } }
      expect(() => projection.resolveManagerPolicies(binding, projectedAlias, item.id, [broadened], item)).toThrow()
      expect(() => projection.unavailablePolicyManifest(binding, projectedAlias, { ...item, version: '2.0.0' }))
        .toThrow()
      expect(() => projection.resolve(binding, projectedAlias, item.id)).toThrow()
    } finally {
      projection.close()
    }
    const prepared = await f.call({ action: 'prepare' }) as any
    expect(prepared.value.privateGraphs).toEqual([])
    const completed = await f.call({
      action: 'complete',
      managerOrigin: 'http://127.0.0.1:43123',
      graphs: [],
      permissionPublicKey: signer.publicKey,
    }) as any
    expect(completed.status).toBe('ok')
    const bytes = await decodeManagerRendererBundle(completed.value.bundle)
    let alias: string
    try {
      const bundle = bytes.toString('utf8')
      alias = bundle.match(/https:\/\/renderer\.cordisx\.invalid\/plugin\/[a-f0-9]{64}/u)![0]
      expect(bundle).toContain('standalonePermissionManifest')
      expect(bundle).toContain('models.read')
      expect(bundle).not.toContain(staged.identitySource)
      expect(bundle).not.toContain(f.homeDir)
    } finally {
      bytes.fill(0)
    }
    const polling = f.sessions.poll(f.invocation, 3_000)
    const admittingWeb = f.sessions.admit(f.invocation)
    const sync = (await polling as any).value.command
    await f.sessions.acknowledge(f.invocation, {
      id: sync.id,
      sequence: sync.sequence,
      ok: true,
      value: { active: sync.payload.active, registryEpoch: sync.payload.registryEpoch },
    })
    expect(await admittingWeb).toMatchObject({ status: 'ok', value: { admitted: true } })
    expect(await f.sessions.call(f.invocation, 'fixture-policy-evidence', {})).toMatchObject({
      status: 'ok',
      value: { policyOnly: true, identity: { id: item.id, source: alias! } },
    })
    const ownerIdentity = { id: item.id, source: staged.identitySource }
    const webIdentity = { id: item.id, source: alias! }
    const artifact = { version: item.version, integrity: staged.artifactIntegrity ?? staged.digest }
    const journal = new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
    const loadPolicies = async () =>
      (await loadHomeConfig(f.configPath)).permissions.filter(record => record.key.profileId === f.profileId)
    nativeProof = new OwnerAdapterPermissionProof({ profileId: f.profileId, generation: f.generation })
    let nativeHandler!: ReturnType<typeof createOwnerAdapterPermissionPolicy>
    native = new OwnerAdapterSessions({
      scope: {
        homeDigest: attachmentHomeDigest(f.homeDir),
        ownerAppId: 'codex',
        profileId: f.profileId,
        generation: f.generation,
      },
      adapter: { appId: 'codex', adapterId: 'codex-desktop' },
      snapshot: () => f.lifecycle.snapshot(),
      attach: async peer => await f.lifecycle.attach(peer),
      acquirePermissionFence: async () => await f.bootstrap.permissionAccess.acquireAdapterPermissionFence(),
      ownerCurrent: () => true,
      identify: async () => 'alive',
      management: async (value, context) => await nativeHandler(value, context),
    })
    consumers = new ServiceOwnerPermissionConsumers({
      profileId: f.profileId,
      generation: f.generation,
      participants: f.participants,
      lifecycle: f.lifecycle,
      nativeAdapters: native,
      ownerCurrent: () => true,
      loadPolicies,
    })
    nativeHandler = createOwnerAdapterPermissionPolicy({
      homeDir: f.homeDir,
      configPath: f.configPath,
      profileId: f.profileId,
      generation: f.generation,
      lifecycle: f.lifecycle,
      loadPolicies,
      journal,
      proof: nativeProof,
      runtime: () => ({
        bootstrap: f.bootstrap,
        consumers: consumers!,
        fence: async rendererId =>
          await fenceAdapterOrigin({
            sessions: f.sessions,
            participants: f.participants,
            lifecycle: f.lifecycle,
            originRendererId: rendererId,
            reserveAdditionalPeers: async () => await native!.reserveForLifecycle(),
          }),
      }),
    })
    channel = createServiceRendererPermissionChannel({
      profileId: f.profileId,
      configPath: f.configPath,
      bootstrap: f.bootstrap,
      proof,
      participants: f.participants,
      lifecycle: f.lifecycle,
      sessions: () => f.sessions,
      decisionJournal: journal,
      reserveAdditionalPeers: async () => await native!.reserveForLifecycle(),
      reserveOtherConsumers: async (origin, evidence) => {
        const reservation = consumers!.reserve(origin, {
          identity: evidence.ownerIdentity,
          moduleGeneration: evidence.moduleGeneration,
          kind: evidence.kind,
          artifact: evidence.artifact,
          isCurrent: () => f.bootstrap.permissionAccess.isCurrentEvidence(evidence),
        })
        await reservation.prepare()
        return reservation
      },
    })
    const opened = (await native.open({ pid: 123, processStartedAt: 'fixture' }))!
    const admittingNative = native.admit(opened.sessionId, opened.grant)
    const nativeSync = (await native.poll(opened.sessionId, opened.grant, 3_000))!.command!
    expect(
      await native.acknowledge(opened.sessionId, opened.grant, {
        id: nativeSync.id,
        sequence: nativeSync.sequence,
        ok: true,
        value: nativeSync.payload,
      }),
    ).toBe(true)
    expect(await admittingNative).toBe(true)
    const unknown = vi.fn()
    globalThis.__cordisxPermissionPolicyRequestV1 = payload => {
      const requestId = (JSON.parse(payload) as { requestId: string }).requestId
      void f.sessions.call(f.invocation, 'fixture-write', payload).then(result => {
        globalThis.__cordisxPermissionPolicyReceiveV1?.(JSON.stringify(
          result.status === 'ok' ? result.value : { requestId, ok: false },
        ))
      })
    }
    store = BindingPermissionPolicyStore.connect(STANDALONE_PERMISSION_BINDING_MARKER, [], {
      onUnknown: unknown,
      sign: signer.sign,
    })
    const ownerManifest = normalizePluginManifest(staged.manifest.runtimeManifest, item.id)
    const webManifest = normalizePluginManifest({
      $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V4,
      schemaVersion: 4,
      id: item.id,
      services: [],
      capabilities: [{ name: 'models.read', required: true, scope: { providers: ['codex'] } }],
    }, item.id)
    webBroker = new PermissionBroker(
      store,
      { request: async () => 'deny' },
      () => new Date(),
      30_000,
      f.profileId,
      f.generation,
    )
    webBroker.register(webIdentity, webManifest, { pluginId: item.id, moduleGeneration: item.moduleGeneration })
    nativeBroker = new PermissionBroker(
      new MemoryPermissionPolicyStore(),
      { request: async () => 'deny' },
      () => new Date(),
      30_000,
      f.profileId,
      f.generation,
    )
    nativeBroker.register(ownerIdentity, ownerManifest, { pluginId: item.id, moduleGeneration: item.moduleGeneration })
    const decision = webBroker.reviewPolicyV2(webIdentity, 'models.read', 'allow-persistent')
    expect(signer.noteRuntimePolicy(
      {
        identity: webIdentity,
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        moduleGeneration: item.moduleGeneration,
        artifact,
      },
      decision.record,
      decision.observed,
    )).toBeTypeOf('function')
    const saving = webBroker.setPolicyV2(webIdentity, 'models.read', 'allow-persistent')
    const nativeCommand = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
    expect(nativeCommand.method).toBe('permission-policy')
    const transition = await verifyOwnerPolicyPacket(nativeCommand.payload, {
      profileId: f.profileId,
      generation: f.generation,
      rendererId: opened.rendererId,
      key: opened.policyPublicKey,
    })
    expect(await nativeBroker.adoptOwnerRuntimePolicies(transition!)).toBe(true)
    const webPoll = f.sessions.poll(f.invocation, 5_000)
    expect(
      await native.acknowledge(opened.sessionId, opened.grant, {
        id: nativeCommand.id,
        sequence: nativeCommand.sequence,
        ok: true,
        value: {
          rendererId: opened.rendererId,
          ownerGeneration: f.generation,
          handoffId: transition!.handoffId,
          requestId: transition!.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toBe(true)
    const webCommand = (await webPoll as any).value.command
    expect(webCommand.method).toBe('permission-policy')
    expect(await webBroker.adoptOwnerRuntimePolicies({ ...webCommand.payload, onUnknown: unknown })).toBe(true)
    expect(
      await f.sessions.acknowledge(f.invocation, {
        id: webCommand.id,
        sequence: webCommand.sequence,
        ok: true,
        value: {
          rendererId: f.handle.rendererId,
          ownerGeneration: f.generation,
          handoffId: webCommand.payload.handoffId,
          requestId: webCommand.payload.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toEqual({ status: 'ok', value: { accepted: true } })
    await saving
    expect(webBroker.policyV2(webIdentity, 'models.read')).toBe('allow-persistent')
    expect(nativeBroker.policyV2(ownerIdentity, 'models.read')).toBe('allow-persistent')
    const persisted = await loadPolicies()
    expect(await journal.recent(persisted)).toMatchObject([{
      entry: { client: 'web', changes: [{ policy: 'allow-persistent' }] },
      committedAt: expect.any(String),
    }])
    expect(unknown).not.toHaveBeenCalled()

    // The next mutation originates from the native peer. Keep the same
    // owner-issued Web projection, but use a native binding as the writer.
    const webPolicies = store.readV2()
    webBroker.dispose()
    nativeBroker.dispose()
    store.dispose()
    nativeSigner = await createStandalonePermissionSigner({
      rendererId: opened.rendererId,
      profileId: f.profileId,
      generation: f.generation,
    }, { crypto: webcrypto as unknown as Crypto, target: 'native' })
    const keyId = 'a'.repeat(64)
    expect(
      await native.requestManagement(opened.sessionId, opened.grant, {
        kind: 'permission-key-register',
        keyId,
        key: nativeSigner.publicKey,
      }),
    ).toMatchObject({ available: true, value: true })
    globalThis.__cordisxPermissionPolicyRequestV1 = payload => {
      const request = JSON.parse(payload) as { requestId: string; records: unknown; proof: unknown }
      void native!.requestManagement(opened.sessionId, opened.grant, {
        kind: 'permission-policy-write',
        requestId: request.requestId,
        records: request.records,
        proof: request.proof,
      }).then(result => {
        globalThis.__cordisxPermissionPolicyReceiveV1?.(JSON.stringify({
          requestId: request.requestId,
          ok: result.available,
          value: result.available ? result.value : undefined,
        }))
      })
    }
    store = BindingPermissionPolicyStore.connect(STANDALONE_PERMISSION_BINDING_MARKER, persisted, {
      onUnknown: unknown,
      sign: async (requestId, records) => ({ keyId, proof: await nativeSigner!.sign(requestId, records) }),
    })
    nativeBroker = new PermissionBroker(
      store,
      { request: async () => 'deny' },
      () => new Date(),
      30_000,
      f.profileId,
      f.generation,
    )
    nativeBroker.register(ownerIdentity, ownerManifest, { pluginId: item.id, moduleGeneration: item.moduleGeneration })
    webBroker = new PermissionBroker(
      new MemoryPermissionPolicyStore([], webPolicies),
      { request: async () => 'deny' },
      () => new Date(),
      30_000,
      f.profileId,
      f.generation,
    )
    webBroker.register(webIdentity, webManifest, { pluginId: item.id, moduleGeneration: item.moduleGeneration })
    const nativeDecision = nativeBroker.reviewPolicyV2(ownerIdentity, 'models.read', 'deny-persistent')
    expect(nativeSigner.noteRuntimePolicy(
      {
        identity: ownerIdentity,
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        moduleGeneration: item.moduleGeneration,
        artifact,
      },
      nativeDecision.record,
      nativeDecision.observed,
    )).toBeTypeOf('function')
    const nativeSaving = nativeBroker.setPolicyV2(ownerIdentity, 'models.read', 'deny-persistent')
    const nativeUpdate = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
    expect(nativeUpdate.method).toBe('permission-policy')
    const nativeTransition = await verifyOwnerPolicyPacket(nativeUpdate.payload, {
      profileId: f.profileId,
      generation: f.generation,
      rendererId: opened.rendererId,
      key: opened.policyPublicKey,
    })
    expect(nativeTransition?.origin).toBe(true)
    expect(await nativeBroker.adoptOwnerRuntimePolicies({ ...nativeTransition!, onUnknown: unknown })).toBe(true)
    const pendingWeb = f.sessions.poll(f.invocation, 5_000)
    expect(
      await native.acknowledge(opened.sessionId, opened.grant, {
        id: nativeUpdate.id,
        sequence: nativeUpdate.sequence,
        ok: true,
        value: {
          rendererId: opened.rendererId,
          ownerGeneration: f.generation,
          handoffId: nativeTransition!.handoffId,
          requestId: nativeTransition!.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toBe(true)
    const webUpdate = (await pendingWeb as any).value.command
    expect(webUpdate.method).toBe('permission-policy')
    expect(await webBroker.adoptOwnerRuntimePolicies(webUpdate.payload)).toBe(true)
    expect(
      await f.sessions.acknowledge(f.invocation, {
        id: webUpdate.id,
        sequence: webUpdate.sequence,
        ok: true,
        value: {
          rendererId: f.handle.rendererId,
          ownerGeneration: f.generation,
          handoffId: webUpdate.payload.handoffId,
          requestId: webUpdate.payload.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toEqual({ status: 'ok', value: { accepted: true } })
    await nativeSaving
    expect(nativeBroker.policyV2(ownerIdentity, 'models.read')).toBe('deny-persistent')
    expect(webBroker.policyV2(webIdentity, 'models.read')).toBe('deny-persistent')
    expect((await journal.recent(await loadPolicies())).map(item => item.entry.client)).toContain('codex')
    expect(unknown).not.toHaveBeenCalled()
  } finally {
    delete globalThis.__cordisxPermissionPolicyRequestV1
    store?.dispose()
    nativeBroker?.dispose()
    webBroker?.dispose()
    consumers?.close()
    nativeSigner?.close()
    nativeProof?.close()
    signer.close()
    native?.close()
    proof.close()
    await f.close()
  }
}, 45_000)
