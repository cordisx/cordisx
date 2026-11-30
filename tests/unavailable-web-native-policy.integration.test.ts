import { createHash, webcrypto } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { decodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { fenceAdapterOrigin } from '../packages/cli/src/cli/manager-origin-fence.js'
import { createOwnerAdapterPermissionPolicy } from '../packages/cli/src/cli/owner-adapter-permission-policy.js'
import { ownerDeclaredHostDomPolicy } from '../packages/cli/src/cli/owner-adapter-runtime-declaration.js'
import { OwnerAdapterPermissionProof } from '../packages/cli/src/cli/owner-adapter-permission-proof.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { withDeclaredRuntimeAskPolicies } from '../packages/cli/src/cli/permission-decision-history.js'
import { ServiceRendererIdentityProjection } from '../packages/cli/src/cli/service-renderer-identity.js'
import { createServiceRendererPermissionChannel } from '../packages/cli/src/cli/service-renderer-permission-channel.js'
import { ServiceOwnerPermissionConsumers } from '../packages/cli/src/cli/service-owner-permission-consumers.js'
import { loadServicePermissionPolicies } from '../packages/cli/src/launcher/permission-rpc.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { attachmentHomeDigest } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import { PluginActivationStore } from '../packages/cli/src/launcher/plugin-activation.js'
import { PLUGIN_PACKAGE_SCHEMA_V13 } from '../packages/cli/src/launcher/packages/manifest.js'
import { loadPluginComposition } from '../packages/cli/src/launcher/plugin-composition.js'
import {
  issueNativeSessionHostToken,
  NativeAgentSessionBridge,
} from '../packages/cli/src/launcher/native-agent-session-rpc.js'
import { issueOwnerDocumentPrincipalToken } from '../packages/cli/src/launcher/owner-document-rpc.js'
import { OwnerDocumentStore } from '../packages/cli/src/launcher/owner-document-store.js'
import { isPermissionPolicyRecordV2 } from '../packages/cli/src/permission-persistence.js'
import { BindingPermissionPolicyStore } from '../packages/cli/src/renderer/permission-binding.js'
import { verifyOwnerPolicyPacket } from '../packages/cli/src/renderer/owner-policy-verification.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../packages/cli/src/standalone-permission-contract.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V13 } from '../packages/cli/src/runtime-exact-request-permissions.js'
import { PermissionAuthorizationViewModel } from '../packages/cli/src/permission-authorization-view-model.js'
import { nativePermissionPrompt } from '../packages/cli/src/renderer/native-permission-prompt.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'
import { verifyFutureAgentPolicy } from './fixtures/future-agent-policy-fixture.js'
import { localPackageV5 } from './suites/plugin-lifecycle.fixtures.js'

// dprint-ignore
it.each([false, true, 'task', 'future'] as const)('synchronizes Web and native placeholder policies; exact target: %s', async exact => {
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
    const source = await localPackageV5(f.root)
    if (exact) {
      const runtimeFile = path.join(source, 'runtime.json')
      const runtime = JSON.parse(await readFile(runtimeFile, 'utf8'))
      const runtimeText = JSON.stringify({
        ...runtime,
        $schema: CORDISX_PLUGIN_MANIFEST_SCHEMA_V13,
        schemaVersion: 13,
        capabilities: [...runtime.capabilities, {
          name: 'tasks.create',
          required: false,
          scope: { runtime: 'exact-request' },
        }, ...(exact === 'task' ? [{
          name: 'approvals.answer',
          required: false,
          scope: { taskRequester: { kind: 'agent-task-command', commandId: 'send' } },
        }] : exact === 'future' ? [{ name: 'agents.create', required: true, scope: {} }] : [])],
      })
      const packageFile = path.join(source, 'cordisx-package.json')
      const packageManifest = JSON.parse(await readFile(packageFile, 'utf8'))
      packageManifest.$schema = PLUGIN_PACKAGE_SCHEMA_V13
      packageManifest.schemaVersion = 13
      packageManifest.compatibility.protocolSchemas = [CORDISX_PLUGIN_MANIFEST_SCHEMA_V13]
      packageManifest.runtimeManifest.schema = CORDISX_PLUGIN_MANIFEST_SCHEMA_V13
      packageManifest.runtimeManifest.digest = `sha256:${createHash('sha256').update(runtimeText).digest('hex')}`
      await writeFile(runtimeFile, runtimeText)
      await writeFile(packageFile, JSON.stringify(packageManifest))
    }
    const staged = await f.coordinator.stagePackageSource({
      kind: 'local-directory',
      location: pathToFileURL(source).href,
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
    if (exact === 'task') {
      const options = {
        secret: 'fixture-task-secret',
        profileId: f.profileId,
        generation: f.generation,
        store: new OwnerDocumentStore(f.homeDir),
        principalAllowed: () => true,
      }
      await new NativeAgentSessionBridge(options).handle({
        version: 1,
        requestId: 'save-task-session',
        token: issueOwnerDocumentPrincipalToken(options.secret, {
          profileId: f.profileId,
          generation: f.generation,
          moduleGeneration: item.moduleGeneration,
          identity: { pluginId: item.id, source: staged.identitySource },
        }),
        nativeToken: issueNativeSessionHostToken(options),
        operation: 'native-session-save-binding',
        sessionId: 'task-authority',
        threadId: 'private-task-thread',
        completedTurns: 0,
      })
    }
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
    let webPolicyManifest: unknown
    const projection = new ServiceRendererIdentityProjection({
      homeDir: f.homeDir,
      context: binding,
      isCurrent: () => true,
    })
    try {
      const projectedAlias = await projection.issueInstalled(binding, plugin, item, { unavailable: true })
      const projectedManifest = projection.unavailablePolicyManifest(binding, projectedAlias, item)
      webPolicyManifest = projectedManifest
      expect(projectedManifest.capabilities.map(value => value.name)).toEqual(
        exact === 'task' ? ['models.read', 'ui.host-dom.read', 'approvals.answer', 'tasks.create']
          : exact === 'future' ? ['models.read', 'ui.host-dom.read', 'agents.create', 'tasks.create']
          : exact ? ['models.read', 'ui.host-dom.read', 'tasks.create'] : ['models.read', 'ui.host-dom.read'],
      )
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
    const loadPolicies = async () => await loadServicePermissionPolicies(f.configPath, f.profileId)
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
          ...(evidence.validateAgentRuntime ? { validateAgentRuntime: evidence.validateAgentRuntime } : {}),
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
    const webManifest = normalizePluginManifest(webPolicyManifest, item.id)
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
    if (exact === 'task') {
      webBroker.observeOwnerAgentSessions(webIdentity, ['task-authority'])
      nativeBroker.observeOwnerAgentSessions(ownerIdentity, ['task-authority'])
    }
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
    let persisted = await loadPolicies()
    expect(await journal.recent(persisted)).toMatchObject([{
      entry: { client: 'web', changes: [{ policy: 'allow-persistent' }] },
      committedAt: expect.any(String),
    }])
    expect(unknown).not.toHaveBeenCalled()
    if (exact === 'task' || exact === 'future') {
      const capability = exact === 'task' ? 'approvals.answer' as const : 'agents.create' as const
      const target = webBroker.snapshots().find(value =>
        value.capability === capability && (exact === 'task'
          ? value.reason.fallback?.includes('task command send')
          : value.scope.newSessions === true)
      )!
      expect(target).toBeDefined()
      const reviewed = webBroker.reviewScopedAgentRuntimePolicy(
        webIdentity,
        capability,
        target.fingerprint,
        'allow-persistent',
      )
      expect(signer.noteRuntimePolicy({
        identity: webIdentity,
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        moduleGeneration: item.moduleGeneration,
        artifact,
      }, reviewed.record, reviewed.observed)).toBeTypeOf('function')
      const savingTask = webBroker.setScopedAgentRuntimePolicy(
        webIdentity,
        capability,
        target.fingerprint,
        'allow-persistent',
      )
      const command = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
      const taskTransition = (await verifyOwnerPolicyPacket(command.payload, {
        profileId: f.profileId,
        generation: f.generation,
        rendererId: opened.rendererId,
        key: opened.policyPublicKey,
      }))!
      expect(await nativeBroker.adoptOwnerScopedAgentRuntimePolicy(taskTransition)).toBe(true)
      const pollingWeb = f.sessions.poll(f.invocation, 5_000)
      expect(await native.acknowledge(opened.sessionId, opened.grant, {
        id: command.id,
        sequence: command.sequence,
        ok: true,
        value: {
          rendererId: opened.rendererId,
          ownerGeneration: f.generation,
          handoffId: taskTransition.handoffId,
          requestId: taskTransition.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      })).toBe(true)
      const webTask = (await pollingWeb as any).value.command
      expect(await webBroker.adoptOwnerScopedAgentRuntimePolicy({ ...webTask.payload, onUnknown: unknown })).toBe(true)
      expect(await f.sessions.acknowledge(f.invocation, {
        id: webTask.id,
        sequence: webTask.sequence,
        ok: true,
        value: {
          rendererId: f.handle.rendererId,
          ownerGeneration: f.generation,
          handoffId: webTask.payload.handoffId,
          requestId: webTask.payload.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      })).toEqual({ status: 'ok', value: { accepted: true } })
      await savingTask
      expect(nativeBroker.snapshots()).toContainEqual(expect.objectContaining({
        capability,
        fingerprint: target.fingerprint,
        policy: 'allow',
      }))
      expect((await loadPolicies()).some(value =>
        value.key.capability === capability && value.policy === 'allow-persistent'
      )).toBe(true)
    }
    const hostDom = webBroker.reviewHostDomPolicy(webIdentity, 'ui.host-dom.read', 'allow-persistent')
    expect(ownerDeclaredHostDomPolicy({
      manifest: staged.manifest.runtimeManifest,
      pluginId: item.id,
      record: {
        ...hostDom.record,
        key: { ...hostDom.record.key, scope: { ...hostDom.record.key.scope, rootIds: ['other'] } },
      },
    })).toBe(false)
    expect(signer.noteRuntimePolicy(
      {
        identity: webIdentity,
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        moduleGeneration: item.moduleGeneration,
        artifact,
      },
      hostDom.record,
      hostDom.observed,
    )).toBeTypeOf('function')
    const savingHostDom = webBroker.setHostDomPolicy(webIdentity, 'ui.host-dom.read', 'allow-persistent')
    const nativeHostDom = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
    const nativeHostDomTransition = await verifyOwnerPolicyPacket(nativeHostDom.payload, {
      profileId: f.profileId,
      generation: f.generation,
      rendererId: opened.rendererId,
      key: opened.policyPublicKey,
    })
    expect(await nativeBroker.adoptOwnerHostDomPolicy(nativeHostDomTransition!)).toBe(true)
    const pendingHostDomWeb = f.sessions.poll(f.invocation, 5_000)
    expect(
      await native.acknowledge(opened.sessionId, opened.grant, {
        id: nativeHostDom.id,
        sequence: nativeHostDom.sequence,
        ok: true,
        value: {
          rendererId: opened.rendererId,
          ownerGeneration: f.generation,
          handoffId: nativeHostDomTransition!.handoffId,
          requestId: nativeHostDomTransition!.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toBe(true)
    const webHostDom = (await pendingHostDomWeb as any).value.command
    expect(await webBroker.adoptOwnerHostDomPolicy({ ...webHostDom.payload, onUnknown: unknown })).toBe(true)
    expect(
      await f.sessions.acknowledge(f.invocation, {
        id: webHostDom.id,
        sequence: webHostDom.sequence,
        ok: true,
        value: {
          rendererId: f.handle.rendererId,
          ownerGeneration: f.generation,
          handoffId: webHostDom.payload.handoffId,
          requestId: webHostDom.payload.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toEqual({ status: 'ok', value: { accepted: true } })
    await savingHostDom
    expect(webBroker.hostDomPolicy(webIdentity, 'ui.host-dom.read')).toBe('allow')
    expect(nativeBroker.hostDomPolicy(ownerIdentity, 'ui.host-dom.read')).toBe('allow')
    persisted = await loadPolicies()
    expect(persisted).toContainEqual(expect.objectContaining({ schemaVersion: 4, policy: 'allow-persistent' }))
    // The next mutation originates from the native peer. Keep the same
    // owner-issued Web projection, but use a native binding as the writer.
    const webPolicies = store.readV2()
    const webHostDomPolicies = store.readV4()
    const webCreatePolicies = store.readV6()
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
      new MemoryPermissionPolicyStore([], webPolicies, [], webHostDomPolicies, webCreatePolicies),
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
    if (exact === 'future') {
      await verifyFutureAgentPolicy({
        f, native, nativeBroker, webBroker, nativeSigner, opened, ownerIdentity, item, artifact, unknown, journal,
        loadPolicies,
      })
    }
    const nativeHostDomDecision = nativeBroker.reviewHostDomPolicy(ownerIdentity, 'ui.host-dom.read', 'deny-persistent')
    expect(nativeSigner.noteRuntimePolicy(
      {
        identity: ownerIdentity,
        profileId: f.profileId,
        runtimeGeneration: f.generation,
        moduleGeneration: item.moduleGeneration,
        artifact,
      },
      nativeHostDomDecision.record,
      nativeHostDomDecision.observed,
    )).toBeTypeOf('function')
    const denyingHostDom = nativeBroker.setHostDomPolicy(ownerIdentity, 'ui.host-dom.read', 'deny-persistent')
    const nativeHostDomUpdate = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
    const nativeHostDomPacket = await verifyOwnerPolicyPacket(nativeHostDomUpdate.payload, {
      profileId: f.profileId,
      generation: f.generation,
      rendererId: opened.rendererId,
      key: opened.policyPublicKey,
    })
    expect(await nativeBroker.adoptOwnerHostDomPolicy({ ...nativeHostDomPacket!, onUnknown: unknown })).toBe(true)
    const waitingWebHostDom = f.sessions.poll(f.invocation, 5_000)
    expect(
      await native.acknowledge(opened.sessionId, opened.grant, {
        id: nativeHostDomUpdate.id,
        sequence: nativeHostDomUpdate.sequence,
        ok: true,
        value: {
          rendererId: opened.rendererId,
          ownerGeneration: f.generation,
          handoffId: nativeHostDomPacket!.handoffId,
          requestId: nativeHostDomPacket!.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toBe(true)
    const webHostDomUpdate = (await waitingWebHostDom as any).value.command
    expect(await webBroker.adoptOwnerHostDomPolicy(webHostDomUpdate.payload)).toBe(true)
    expect(
      await f.sessions.acknowledge(f.invocation, {
        id: webHostDomUpdate.id,
        sequence: webHostDomUpdate.sequence,
        ok: true,
        value: {
          rendererId: f.handle.rendererId,
          ownerGeneration: f.generation,
          handoffId: webHostDomUpdate.payload.handoffId,
          requestId: webHostDomUpdate.payload.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toEqual({ status: 'ok', value: { accepted: true } })
    await denyingHostDom
    expect(nativeBroker.hostDomPolicy(ownerIdentity, 'ui.host-dom.read')).toBe('deny')
    expect(webBroker.hostDomPolicy(webIdentity, 'ui.host-dom.read')).toBe('deny')
    expect(await journal.recent(await loadPolicies())).toEqual(expect.arrayContaining([
      expect.objectContaining({
        entry: expect.objectContaining({
          client: 'web',
          changes: expect.arrayContaining([
            expect.objectContaining({ capability: 'ui.host-dom.read', policy: 'allow-persistent' }),
          ]),
        }),
      }),
      expect.objectContaining({
        entry: expect.objectContaining({
          client: 'codex',
          changes: expect.arrayContaining([
            expect.objectContaining({ capability: 'ui.host-dom.read', policy: 'deny-persistent' }),
          ]),
        }),
      }),
    ]))
    if (exact) {
      // A trusted native runtime decision creates a target-specific policy;
      // the settings-only Web peer receives the same policy without plugin code.
      nativeBroker.dispose()
      const prompt = nativePermissionPrompt({
        request: async plan => {
          const view = new PermissionAuthorizationViewModel(plan)
          view.select('tasks.create', 'allow-persistent')
          const choice = view.confirm()
          return choice.status === 'confirmed' && choice.decision.schemaVersion === 2 ? choice.decision : undefined
        },
      }, { dispose() {} } as never)
      prompt.bindRuntimeDecision(async (plan, choice, reviewedArtifact) =>
        reviewedArtifact ? nativeSigner!.noteRuntimeDecision(plan, choice, reviewedArtifact) ?? false : false
      )
      nativeBroker = new PermissionBroker(
        store,
        { request: async () => 'deny' },
        () => new Date(),
        30_000,
        f.profileId,
        f.generation,
        undefined,
        undefined,
        prompt,
      )
      nativeBroker.register(
        ownerIdentity,
        ownerManifest,
        { pluginId: item.id, moduleGeneration: item.moduleGeneration },
        undefined,
        artifact,
      )
      const authorizing = nativeBroker.authorize(ownerIdentity, 'tasks.create', {
        providerId: 'codex',
        model: { providerId: 'codex', modelId: 'fixture' },
        cwd: '/workspace',
      })
      const ownerUpdate = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
      const ownerTransition = await verifyOwnerPolicyPacket(ownerUpdate.payload, {
        profileId: f.profileId,
        generation: f.generation,
        rendererId: opened.rendererId,
        key: opened.policyPublicKey,
      })
      expect(await nativeBroker.adoptOwnerRuntimePolicies({ ...ownerTransition!, onUnknown: unknown })).toBe(true)
      const pendingExactWeb = f.sessions.poll(f.invocation, 5_000)
      expect(
        await native.acknowledge(opened.sessionId, opened.grant, {
          id: ownerUpdate.id,
          sequence: ownerUpdate.sequence,
          ok: true,
          value: {
            rendererId: opened.rendererId,
            ownerGeneration: f.generation,
            handoffId: ownerTransition!.handoffId,
            requestId: ownerTransition!.requestId,
            moduleGeneration: item.moduleGeneration,
            adopted: true,
          },
        }),
      ).toBe(true)
      const exactWebUpdate = (await pendingExactWeb as any).value.command
      expect(await webBroker.adoptOwnerRuntimePolicies(exactWebUpdate.payload)).toBe(true)
      expect(
        await f.sessions.acknowledge(f.invocation, {
          id: exactWebUpdate.id,
          sequence: exactWebUpdate.sequence,
          ok: true,
          value: {
            rendererId: f.handle.rendererId,
            ownerGeneration: f.generation,
            handoffId: exactWebUpdate.payload.handoffId,
            requestId: exactWebUpdate.payload.requestId,
            moduleGeneration: item.moduleGeneration,
            adopted: true,
          },
        }),
      ).toEqual({ status: 'ok', value: { accepted: true } })
      expect(await authorizing).toMatchObject({ ok: true })
      const exactPolicy = (await loadPolicies()).find(value => value.key.capability === 'tasks.create')!
      expect(exactPolicy).toMatchObject({
        policy: 'allow-persistent',
        key: { scope: { providers: ['codex'], cwdRoots: ['/workspace'] } },
      })
      expect(webBroker.snapshots()).toContainEqual(
        expect.objectContaining({
          identity: webIdentity,
          capability: 'tasks.create',
          fingerprint: exactPolicy.key.securityFingerprint,
          policy: 'allow',
        }),
      )
      expect(webBroker.reviewPolicyV2(webIdentity, 'tasks.create', 'ask', exactPolicy.key.securityFingerprint).observed)
        .toBe('allow-persistent')
      expect((await journal.recent(await loadPolicies())).map(value => value.entry.client)).toContain('codex')
      const projected = [
        webBroker.reviewPolicyV2(webIdentity, 'models.read', 'deny-persistent').record,
        webBroker.reviewPolicyV2(webIdentity, 'tasks.create', 'allow-persistent', exactPolicy.key.securityFingerprint)
          .record,
      ]
      const ownerPolicies = await loadPolicies()
      nativeBroker.dispose()
      webBroker.dispose()
      store.dispose()
      globalThis.__cordisxPermissionPolicyRequestV1 = payload => {
        const requestId = (JSON.parse(payload) as { requestId: string }).requestId
        void f.sessions.call(f.invocation, 'fixture-write', payload).then(result => {
          globalThis.__cordisxPermissionPolicyReceiveV1?.(JSON.stringify(
            result.status === 'ok' ? result.value : { requestId, ok: false },
          ))
        })
      }
      store = BindingPermissionPolicyStore.connect(STANDALONE_PERMISSION_BINDING_MARKER, projected, {
        onUnknown: unknown,
        sign: signer.sign,
      })
      nativeBroker = new PermissionBroker(
        new MemoryPermissionPolicyStore([], ownerPolicies.filter(isPermissionPolicyRecordV2)),
        { request: async () => 'deny' },
        () => new Date(),
        30_000,
        f.profileId,
        f.generation,
      )
      nativeBroker.register(ownerIdentity, ownerManifest, {
        pluginId: item.id,
        moduleGeneration: item.moduleGeneration,
      })
      webBroker = new PermissionBroker(
        store,
        { request: async () => 'deny' },
        () => new Date(),
        30_000,
        f.profileId,
        f.generation,
      )
      webBroker.register(webIdentity, webManifest, { pluginId: item.id, moduleGeneration: item.moduleGeneration })
      const webReset = webBroker.reviewPolicyV2(webIdentity, 'tasks.create', 'ask', exactPolicy.key.securityFingerprint)
      expect(signer.noteRuntimePolicy(
        {
          identity: webIdentity,
          profileId: f.profileId,
          runtimeGeneration: f.generation,
          moduleGeneration: item.moduleGeneration,
          artifact,
        },
        webReset.record,
        webReset.observed,
      )).toBeTypeOf('function')
      const resetting = webBroker.setPolicyV2(webIdentity, 'tasks.create', 'ask', exactPolicy.key.securityFingerprint)
      const targetCommand = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
      const targetTransition = await verifyOwnerPolicyPacket(targetCommand.payload, {
        profileId: f.profileId,
        generation: f.generation,
        rendererId: opened.rendererId,
        key: opened.policyPublicKey,
      })
      expect(await nativeBroker.adoptOwnerRuntimePolicies(targetTransition!)).toBe(true)
      const pendingWebReset = f.sessions.poll(f.invocation, 5_000)
      expect(
        await native.acknowledge(opened.sessionId, opened.grant, {
          id: targetCommand.id,
          sequence: targetCommand.sequence,
          ok: true,
          value: {
            rendererId: opened.rendererId,
            ownerGeneration: f.generation,
            handoffId: targetTransition!.handoffId,
            requestId: targetTransition!.requestId,
            moduleGeneration: item.moduleGeneration,
            adopted: true,
          },
        }),
      ).toBe(true)
      const webResetCommand = (await pendingWebReset as any).value.command
      expect(await webBroker.adoptOwnerRuntimePolicies({ ...webResetCommand.payload, onUnknown: unknown })).toBe(true)
      expect(
        await f.sessions.acknowledge(f.invocation, {
          id: webResetCommand.id,
          sequence: webResetCommand.sequence,
          ok: true,
          value: {
            rendererId: f.handle.rendererId,
            ownerGeneration: f.generation,
            handoffId: webResetCommand.payload.handoffId,
            requestId: webResetCommand.payload.requestId,
            moduleGeneration: item.moduleGeneration,
            adopted: true,
          },
        }),
      ).toEqual({ status: 'ok', value: { accepted: true } })
      await resetting
      expect(nativeBroker.policyV2(ownerIdentity, 'tasks.create', undefined, exactPolicy.key.securityFingerprint)).toBe(
        'ask',
      )
      expect(webBroker.policyV2(webIdentity, 'tasks.create', undefined, exactPolicy.key.securityFingerprint)).toBe(
        'ask',
      )
      expect((await journal.recent(await loadPolicies())).map(value => value.entry.client)).toContain('web')
    }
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
