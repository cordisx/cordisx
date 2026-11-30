import path from 'node:path'
import { webcrypto } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { SIMULATOR_CHANNEL_SERVICE_CONFIG } from '../packages/channel-runtime/src/simulator.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V16 } from '../packages/cli/src/channel-exact-request-permissions.js'
import { normalizePluginManifestV16 } from '../packages/cli/src/launcher/latest-runtime-manifest.js'
import { bundledPluginRoot } from '../packages/cli/src/launcher/bundled-plugin.js'
import { stagePluginPackageSourceV1 } from '../packages/cli/src/launcher/packages/index.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { loadPluginComposition } from '../packages/cli/src/launcher/plugin-composition.js'
import { createLocalChannelService } from '../packages/cli/src/launcher/channel-service.js'
import { decodeManagerRendererBundle } from '../packages/cli/src/cli/manager-renderer-bundle-codec.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { unavailableRendererPolicyManifest } from '../packages/cli/src/cli/service-renderer-identity.js'
import { createServiceRendererPermissionChannel } from '../packages/cli/src/cli/service-renderer-permission-channel.js'
import { ServiceOwnerPermissionConsumers } from '../packages/cli/src/cli/service-owner-permission-consumers.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { attachmentHomeDigest } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import { loadServicePermissionPolicies } from '../packages/cli/src/launcher/permission-rpc.js'
import { BindingPermissionPolicyStore } from '../packages/cli/src/renderer/permission-binding.js'
import { verifyOwnerPolicyPacket } from '../packages/cli/src/renderer/owner-policy-verification.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { STANDALONE_PERMISSION_BINDING_MARKER } from '../packages/cli/src/standalone-permission-contract.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'

it('opens Web and synchronizes the installed Channel policy through the service', async () => {
  let f!: Awaited<ReturnType<typeof fixture>>
  let channel!: ReturnType<typeof createServiceRendererPermissionChannel>
  const proof = new ManagerPermissionProofAuthority({
    profileId: 'default',
    generation: 'fixture-owner',
    isCurrent: context => f?.participants.peer(context.rendererId) !== undefined,
  })
  f = await fixture({
    protectProfileInputs: true,
    installedPermissionPolicy: true,
    browserManagement: true,
    permissionProof: proof,
    writeDispatch: async (context, payload) => await channel.prepare(payload, context).dispatch(),
    installedChannel: async ({ homeDir, profileId, generation, store }) => {
      const staged = await stagePluginPackageSourceV1({
        kind: 'local-directory',
        location: pathToFileURL(bundledPluginRoot('channel')).href,
      }, {
        homeDir,
        runtimeValidators: {
          [CORDISX_PLUGIN_MANIFEST_SCHEMA_V16]: value => normalizePluginManifestV16(value, 'channel'),
        },
      })
      await store.writeCandidate({
        $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
        schemaVersion: 1,
        recordKind: 'candidate',
        transactionId: 'install-channel',
        profileId,
        revision: 1,
        lastGoodRevision: 0,
        runtimeGeneration: generation,
        plugins: [{
          id: 'channel',
          version: staged.manifest.version,
          digest: staged.digest,
          moduleGeneration: 'channel-1',
          enabled: true,
          dependencies: staged.manifest.dependencies,
          ...(staged.manifest.canonicalSource === undefined
            ? {}
            : { canonicalSource: staged.manifest.canonicalSource }),
        }],
      })
      await store.commitCandidate('install-channel')
      const plugin = (await loadPluginComposition(store, await store.loadActive()))[0]!
      const service = createLocalChannelService({
        artifactDirectory: path.dirname(plugin.entry),
        runtimeEntry: './services/runtime.mjs',
        dataDir: path.join(homeDir, 'channel-runtime'),
        source: plugin.source!,
      })
      await service.start(SIMULATOR_CHANNEL_SERVICE_CONFIG)
      return { plugin, service }
    },
  })
  const signer = await createStandalonePermissionSigner({
    rendererId: f.handle.rendererId,
    profileId: f.profileId,
    generation: f.generation,
  }, { crypto: webcrypto as unknown as Crypto })
  let native: OwnerAdapterSessions | undefined
  let consumers: ServiceOwnerPermissionConsumers | undefined
  let store: BindingPermissionPolicyStore | undefined
  let webBroker: PermissionBroker | undefined
  let nativeBroker: PermissionBroker | undefined
  try {
    const prepared = await f.call({ action: 'prepare' }) as any
    expect(prepared).toMatchObject({ status: 'ok', value: { status: 'ok', privateGraphs: [] } })
    const completed = await f.call({
      action: 'complete',
      managerOrigin: 'http://127.0.0.1:43123',
      graphs: [],
      permissionPublicKey: signer.publicKey,
    }) as any
    expect(completed.status).toBe('ok')
    const bundle = await decodeManagerRendererBundle(completed.value.bundle)
    let alias: string
    try {
      const content = bundle.toString('utf8')
      alias = content.match(/https:\/\/renderer\.cordisx\.invalid\/plugin\/[a-f0-9]{64}/u)![0]
      expect(content).toContain('standaloneUnavailable')
      expect(content).toContain('standalonePermissionManifest')
      expect(content).not.toContain(f.homeDir)
      expect(content).not.toContain(f.installedChannel!.plugin.source!)
    } finally {
      bundle.fill(0)
    }
    const polling = f.sessions.poll(f.invocation, 3_000)
    const admitting = f.sessions.admit(f.invocation)
    const sync = (await polling as any).value.command
    await f.sessions.acknowledge(f.invocation, {
      id: sync.id,
      sequence: sync.sequence,
      ok: true,
      value: { active: sync.payload.active, registryEpoch: sync.payload.registryEpoch },
    })
    expect(await admitting).toMatchObject({ status: 'ok', value: { admitted: true } })

    const plugin = f.installedChannel!.plugin
    const item = f.lifecycle.snapshot().active.plugins.find(value => value.id === plugin.id)!
    const ownerIdentity = { id: plugin.id, source: plugin.source! }
    const webIdentity = { id: plugin.id, source: alias! }
    const artifact = { version: item.version, integrity: plugin.package!.artifactIntegrity ?? item.digest }
    const journal = new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
    const loadPolicies = async () => await loadServicePermissionPolicies(f.configPath, f.profileId)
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
    })
    consumers = new ServiceOwnerPermissionConsumers({
      profileId: f.profileId,
      generation: f.generation,
      channelSource: plugin.source,
      participants: f.participants,
      lifecycle: f.lifecycle,
      nativeAdapters: native,
      ownerCurrent: () => true,
      loadPolicies,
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
    webBroker = new PermissionBroker(
      store,
      { request: async () => 'deny' },
      () => new Date(),
      30_000,
      f.profileId,
      f.generation,
    )
    nativeBroker = new PermissionBroker(
      new MemoryPermissionPolicyStore(),
      { request: async () => 'deny' },
      () => new Date(),
      30_000,
      f.profileId,
      f.generation,
    )
    const metadata = { pluginId: item.id, moduleGeneration: item.moduleGeneration }
    webBroker.register(webIdentity, unavailableRendererPolicyManifest(plugin.manifest, item.id), metadata)
    nativeBroker.register(ownerIdentity, normalizePluginManifest(plugin.manifest, item.id), metadata)
    const decision = webBroker.reviewPolicyV2(webIdentity, 'channel.events.receive', 'allow-persistent')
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
    const saving = webBroker.setPolicyV2(webIdentity, 'channel.events.receive', 'allow-persistent')
    const nativeCommand = (await native.poll(opened.sessionId, opened.grant, 5_000))!.command!
    const transition = (await verifyOwnerPolicyPacket(nativeCommand.payload, {
      profileId: f.profileId,
      generation: f.generation,
      rendererId: opened.rendererId,
      key: opened.policyPublicKey,
    }))!
    expect(await nativeBroker.adoptOwnerRuntimePolicies(transition)).toBe(true)
    const webPoll = f.sessions.poll(f.invocation, 5_000)
    expect(
      await native.acknowledge(opened.sessionId, opened.grant, {
        id: nativeCommand.id,
        sequence: nativeCommand.sequence,
        ok: true,
        value: {
          rendererId: opened.rendererId,
          ownerGeneration: f.generation,
          handoffId: transition.handoffId,
          requestId: transition.requestId,
          moduleGeneration: item.moduleGeneration,
          adopted: true,
        },
      }),
    ).toBe(true)
    const webCommand = (await webPoll as any).value.command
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
    expect(webBroker.policyV2(webIdentity, 'channel.events.receive')).toBe('allow-persistent')
    expect(nativeBroker.policyV2(ownerIdentity, 'channel.events.receive')).toBe('allow-persistent')
    const persisted = await loadPolicies()
    expect(persisted).toContainEqual(expect.objectContaining({ policy: 'allow-persistent' }))
    expect(await journal.recent(persisted)).toMatchObject([{
      entry: { client: 'web', changes: [{ capability: 'channel.events.receive', policy: 'allow-persistent' }] },
    }])
    expect(unknown).not.toHaveBeenCalled()
    expect(f.installedChannel!.service.snapshot()?.accounts).toEqual([
      expect.objectContaining({ connectionState: 'ready' }),
    ])
  } finally {
    delete globalThis.__cordisxPermissionPolicyRequestV1
    store?.dispose()
    nativeBroker?.dispose()
    webBroker?.dispose()
    consumers?.close()
    native?.close()
    signer.close()
    await f.close()
    proof.close()
  }
}, 30_000)
