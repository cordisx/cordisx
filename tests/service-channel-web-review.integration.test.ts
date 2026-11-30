import { cp, readFile, writeFile } from 'node:fs/promises'
import { createHash, randomBytes, webcrypto } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { SIMULATOR_CHANNEL_SERVICE_CONFIG } from '../packages/channel-runtime/src/simulator.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V16 } from '../packages/cli/src/channel-exact-request-permissions.js'
import { ManagerPermissionProofAuthority } from '../packages/cli/src/cli/manager-permission-proof-authority.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { createOwnerAdapterManagedServiceUI } from '../packages/cli/src/cli/owner-adapter-managed-service-ui.js'
import { loadOwnerAdapterMutation } from '../packages/cli/src/cli/owner-adapter-mutation.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { createStandalonePermissionSigner } from '../packages/cli/src/independent-manager/standalone-permission-signer.js'
import { bundledPluginRoot } from '../packages/cli/src/launcher/bundled-plugin.js'
import { ChannelConsumerLifecycle } from '../packages/cli/src/launcher/channel-consumer-lifecycle.js'
import type { ChannelConversationConsumer } from '../packages/cli/src/launcher/channel-conversation-consumer.js'
import { createLocalChannelService } from '../packages/cli/src/launcher/channel-service.js'
import { normalizePluginManifestV16 } from '../packages/cli/src/launcher/latest-runtime-manifest.js'
import { stagePluginPackageSourceV1 } from '../packages/cli/src/launcher/packages/index.js'
import { loadServicePermissionPolicies } from '../packages/cli/src/launcher/permission-rpc.js'
import { loadPluginComposition } from '../packages/cli/src/launcher/plugin-composition.js'
import { attachmentHomeDigest } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import { ServiceChannelLifecycle } from '../packages/cli/src/launcher/service-channel-lifecycle.js'
import { CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../packages/cli/src/plugin-lifecycle-contracts.js'
import type { DeferredPermissionDecision } from '../packages/cli/src/permission-deferral.js'
import {
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
} from '../packages/cli/src/renderer/platform.js'
import { verifyOwnerPolicyPacket } from '../packages/cli/src/renderer/owner-policy-verification.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'

it.each(['allow-once', 'allow-persistent'] as const)(
  'accepts a signed Web Channel %s approval and completes it after Web disconnects',
  async choice => {
    let f!: Awaited<ReturnType<typeof fixture>>
    let channel: ServiceChannelLifecycle | undefined
    let native: OwnerAdapterSessions | undefined
    const proof = new ManagerPermissionProofAuthority({
      profileId: 'default',
      generation: 'fixture-owner',
      isCurrent: context => f?.participants.peer(context.rendererId) !== undefined,
    })
    f = await fixture({
      protectProfileInputs: true,
      coordinateLifecycle: true,
      quiesceUnsupportedForNative: true,
      dynamicManagedServiceUI: true,
      browserManagement: true,
      detachedOperations: true,
      installedPermissionPolicy: true,
      permissionProof: proof,
      nativeSessions: () => native,
      channelLifecycle: () => channel,
      extraChannels: () => [['fixture-policy-read', {
        prepare: (_payload, context) => ({
          mode: 'read',
          dispatch: async () => {
            const records = f.bootstrap.permissionAccess.snapshot(context)
            return f.bootstrap.permissionAccess.project(records, context, 'channel')
          },
        }),
      }]],
      installedChannel: async ({ homeDir, profileId, generation, store }) => {
        const source = path.join(path.dirname(homeDir), 'required-channel')
        await cp(bundledPluginRoot('channel'), source, { recursive: true })
        const runtimePath = path.join(source, 'runtime-manifest.json')
        const runtime = JSON.parse(await readFile(runtimePath, 'utf8'))
        runtime.capabilities.find((item: { name: string }) => item.name === 'channel.events.receive').required = true
        const runtimeText = `${JSON.stringify(runtime, null, 2)}\n`
        await writeFile(runtimePath, runtimeText)
        const packagePath = path.join(source, 'cordisx-package.json')
        const pkg = JSON.parse(await readFile(packagePath, 'utf8'))
        pkg.runtimeManifest.digest = `sha256:${createHash('sha256').update(runtimeText).digest('hex')}`
        await writeFile(packagePath, `${JSON.stringify(pkg, null, 2)}\n`)
        const staged = await stagePluginPackageSourceV1({
          kind: 'local-directory',
          location: pathToFileURL(source).href,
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
            enabled: false,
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
        return { plugin, service }
      },
    })
    const gate = new ChannelConsumerLifecycle({ pump: () => undefined, busy: () => false, resume: () => {} })
    await gate.suspend()
    channel = new ServiceChannelLifecycle({
      ...f.installedChannel!,
      consumer: { lifecycle: gate } as ChannelConversationConsumer,
      resolve: async candidate =>
        (await loadPluginComposition(f.coordinator.store, candidate))
          .find(item => item.id === 'channel'),
      readConfiguration: async () => SIMULATOR_CHANNEL_SERVICE_CONFIG,
    })
    channel.bindFinalization(async () => {})
    f.lifecycle.bindChannelLifecycle(channel)
    const managedUI = createOwnerAdapterManagedServiceUI({
      profileId: f.profileId,
      generation: f.generation,
      snapshot: () => f.lifecycle.snapshot(),
      capabilities: () => f.managed.capabilities(),
      bridge: f.managedUI,
    })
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
      ownerCurrent: () => true,
      identify: async () => 'alive',
      acquirePermissionFence: async () => await f.bootstrap.permissionAccess.acquireAdapterPermissionFence(),
      management: async (value, context) => await managedUI(value as never, context),
    })
    const signer = await createStandalonePermissionSigner({
      rendererId: f.handle.rendererId,
      profileId: f.profileId,
      generation: f.generation,
    }, { crypto: webcrypto as unknown as Crypto })
    let nativeBroker: PermissionBroker | undefined
    try {
      expect(await f.call({ action: 'prepare' })).toMatchObject({ status: 'ok' })
      expect(
        await f.call({
          action: 'complete',
          managerOrigin: 'http://127.0.0.1:43123',
          graphs: [],
          permissionPublicKey: signer.publicKey,
        }),
      ).toMatchObject({ status: 'ok' })
      const polling = f.sessions.poll(f.invocation, 3_000)
      const admission = f.sessions.admit(f.invocation)
      const sync = (await polling as any).value.command
      await f.sessions.acknowledge(f.invocation, {
        id: sync.id,
        sequence: sync.sequence,
        ok: true,
        value: { active: sync.payload.active, registryEpoch: sync.payload.registryEpoch },
      })
      expect(await admission).toMatchObject({ status: 'ok', value: { admitted: true } })
      const opened = choice === 'allow-persistent'
        ? (await native.open({ pid: 123, processStartedAt: 'fixture' }))!
        : undefined
      if (opened) {
        expect(await native.requestManagement(opened.sessionId, opened.grant, { kind: 'managed-ui-bootstrap' }))
          .toMatchObject({ available: true, value: [] })
        const admitting = native.admit(opened.sessionId, opened.grant)
        const nativeSync = (await native.poll(opened.sessionId, opened.grant, 3_000))!.command!
        await native.acknowledge(opened.sessionId, opened.grant, {
          id: nativeSync.id,
          sequence: nativeSync.sequence,
          ok: true,
          value: nativeSync.payload,
        })
        expect(await admitting).toBe(true)
      }
      const management = async (requestId: string, operation: unknown) =>
        await f.sessions.call(
          f.invocation,
          'plugin-management',
          JSON.stringify({
            version: 1,
            requestId,
            token: 'fixture',
            profileId: f.profileId,
            operation,
          }),
        ) as any
      const planned = await management('plan-enable', {
        kind: 'plan',
        request: { kind: 'plugin-enable', pluginId: 'channel' },
      })
      expect(planned).toMatchObject({ status: 'ok', value: { ok: true, value: { status: 'planned' } } })
      const plan = planned.value.value
      const operationId = 'plugin-operation-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      expect(
        await management('submit-enable', {
          kind: 'plugin-operation-submit',
          operationId,
          executionToken: plan.executionRequest.executionToken,
          expectedRevision: plan.snapshot.revision,
        }),
      ).toMatchObject({ status: 'ok', value: { ok: true, value: { status: 'accepted' } } })
      await vi.waitFor(async () =>
        expect(await f.management!.queryPluginOperation!(operationId))
          .toMatchObject({ status: 'permission-review-required' })
      )
      const pending = await management('fetch-review', { kind: 'plugin-operation-review', operationId })
      expect(pending, JSON.stringify(pending)).toMatchObject({
        status: 'ok',
        value: { ok: true, value: { status: 'permission-review-required' } },
      })
      const review = pending.value.value
      const item = review.permissionPlan.declarations.find((value: any) => value.decisionRequired)
      expect(item.capability).toBe('channel.events.receive')
      const decision: DeferredPermissionDecision = {
        $schema:
          'https://raw.githubusercontent.com/cordisx/cordisx-protocol/main/schemas/permission-authorization-decision.v7.schema.json',
        schemaVersion: 7,
        origin: 'explicit-user',
        planId: review.permissionPlan.planId,
        operation: review.permissionPlan.operation,
        profileId: review.permissionPlan.profileId,
        identity: review.permissionPlan.identity,
        binding: review.permissionPlan.binding,
        decisions: [{
          capability: item.capability,
          scope: item.scope,
          securityFingerprint: item.securityFingerprint,
          decision: choice,
        }],
      }
      const requestId = 'approve-channel'
      const signed = await signer.signLifecycle(requestId, review.candidateId, review.permissionPlan, decision)
      const forged = await management(requestId, {
        kind: 'plugin-review-apply',
        reviewToken: review.candidateId,
        decision: { ...decision, planId: 'forged' },
        proof: signed,
      })
      expect(forged).toMatchObject({ status: 'ok', value: { ok: true, value: { status: 'rejected' } } })
      const nativeWork = opened
        ? (async () => {
          let staged: any
          for (;;) {
            const command = (await native!.poll(opened.sessionId, opened.grant, 10_000))!.command!
            let value: unknown
            if (command.method === 'prepare') value = command.payload
            else if (command.method === 'stage') {
              staged = command.payload
              await loadOwnerAdapterMutation({
                value: staged,
                homeDir: f.homeDir,
                profileId: f.profileId,
                generation: f.generation,
                rendererId: opened.rendererId,
              })
              const active = staged.candidate.plugins.find((plugin: { id: string }) => plugin.id === 'channel')
              nativeBroker = new PermissionBroker(
                new MemoryPermissionPolicyStore(),
                { request: async () => 'deny' },
                () => new Date(),
                30_000,
                f.profileId,
                f.generation,
              )
              nativeBroker.register(
                { id: 'channel', source: f.installedChannel!.plugin.source! },
                normalizePluginManifest(f.installedChannel!.plugin.manifest, 'channel'),
                { pluginId: 'channel', moduleGeneration: active.moduleGeneration },
              )
              value = {
                transactionId: staged.transactionId,
                transactionEpoch: staged.transactionEpoch,
                expectedRegistryEpoch: staged.expectedRegistryEpoch,
                afterRegistryEpoch: staged.afterRegistryEpoch,
                observation: staged.candidate,
                affectedPluginIds: staged.affectedPluginIds,
              }
            } else if (command.method === 'publish') {
              value = {
                transactionId: staged.transactionId,
                transactionEpoch: staged.transactionEpoch,
                registryEpoch: staged.afterRegistryEpoch,
                active: staged.candidate,
              }
            } else if (command.method === 'complete') {
              value = {
                transactionId: staged.transactionId,
                transactionEpoch: staged.transactionEpoch,
                registryEpoch: staged.afterRegistryEpoch,
                active: staged.candidate,
                disposedAfter: staged.previous,
              }
            } else if (command.method === 'finalize') value = command.payload
            else if (command.method === 'permission-policy') {
              const transition = (await verifyOwnerPolicyPacket(command.payload, {
                profileId: f.profileId,
                generation: f.generation,
                rendererId: opened.rendererId,
                key: opened.policyPublicKey,
              }))!
              expect(await nativeBroker!.adoptOwnerRuntimePolicies(transition)).toBe(true)
              value = {
                rendererId: opened.rendererId,
                ownerGeneration: f.generation,
                handoffId: transition.handoffId,
                requestId: transition.requestId,
                moduleGeneration: transition.moduleGeneration,
                adopted: true,
              }
            } else throw new Error(`unexpected native command ${command.method}`)
            expect(
              await native!.acknowledge(opened.sessionId, opened.grant, {
                id: command.id,
                sequence: command.sequence,
                ok: true,
                value,
              }),
            ).toBe(true)
            if (command.method === 'permission-policy') return
          }
        })()
        : undefined
      expect(
        await management(requestId, {
          kind: 'plugin-review-apply',
          reviewToken: review.candidateId,
          decision,
          proof: signed,
        }),
      )
        .toMatchObject({ status: 'ok', value: { ok: true, value: { operationId, status: 'accepted' } } })
      const quiesce = (await f.sessions.poll(f.invocation, 5_000) as any).value.command
      expect(quiesce.method).toBe('quiesce')
      await f.sessions.acknowledge(f.invocation, {
        id: quiesce.id,
        sequence: quiesce.sequence,
        ok: true,
        value: {
          fenceId: quiesce.payload.fenceId,
          rendererId: f.handle.rendererId,
          ownerGeneration: f.generation,
          quiesced: true,
        },
      })
      expect(await f.sessions.close(f.invocation)).toBe(true)
      await nativeWork
      await vi.waitFor(async () =>
        expect(await f.management!.queryPluginOperation!(operationId))
          .toMatchObject({ status: 'applied', current: { enabled: true } }), { timeout: 10_000 })
      expect(f.installedChannel!.service.snapshot()?.accounts).toEqual([
        expect.objectContaining({ connectionState: 'ready' }),
      ])
      expect(
        await new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId })
          .recentLifecycle({ id: 'channel', source: f.installedChannel!.plugin.source! }),
      )
        .toMatchObject([{
          client: 'web',
          operation: 'enable',
          decisions: [{ capability: 'channel.events.receive', decision: choice }],
        }])
      const policies = await loadServicePermissionPolicies(f.configPath, f.profileId)
      expect(
        policies.some(record =>
          record.key.capability === 'channel.events.receive' && record.policy === 'allow-persistent'
        ),
      )
        .toBe(choice === 'allow-persistent')
      if (nativeBroker) {
        expect(
          nativeBroker.policyV2(
            { id: 'channel', source: f.installedChannel!.plugin.source! },
            'channel.events.receive',
          ),
        )
          .toBe('allow-persistent')
      }
      const browserSessionId = randomBytes(32).toString('hex')
      const handle = (await f.sessions.open(f.gateway, browserSessionId))!
      const reconnected = { gateway: f.gateway, browserSessionId, handle }
      const reconnectSigner = await createStandalonePermissionSigner({
        rendererId: handle.rendererId,
        profileId: f.profileId,
        generation: f.generation,
      }, { crypto: webcrypto as unknown as Crypto })
      try {
        expect(await f.sessions.call(reconnected, 'manager-bootstrap', { action: 'prepare' })).toMatchObject({
          status: 'ok',
        })
        expect(
          await f.sessions.call(reconnected, 'manager-bootstrap', {
            action: 'complete',
            managerOrigin: 'http://127.0.0.1:43123',
            graphs: [],
            permissionPublicKey: reconnectSigner.publicKey,
          }),
        ).toMatchObject({ status: 'ok' })
        const poll = f.sessions.poll(reconnected, 3_000)
        const readmission = f.sessions.admit(reconnected)
        const syncAgain = (await poll as any).value.command
        await f.sessions.acknowledge(reconnected, {
          id: syncAgain.id,
          sequence: syncAgain.sequence,
          ok: true,
          value: { active: syncAgain.payload.active, registryEpoch: syncAgain.payload.registryEpoch },
        })
        expect(await readmission).toMatchObject({ status: 'ok', value: { admitted: true } })
        const webRead = await f.sessions.call(reconnected, 'fixture-policy-read', {})
        expect(webRead.status).toBe('ok')
        if (webRead.status !== 'ok') throw new Error('Web policy read unavailable')
        expect(
          (webRead.value as any[]).some(record =>
            record.key.capability === 'channel.events.receive' && record.policy === 'allow-persistent'
          ),
        ).toBe(choice === 'allow-persistent')
      } finally {
        await f.sessions.close(reconnected)
        reconnectSigner.close()
      }
      native.close()
      native = undefined
      const disablePlan = await f.management!.plan({ kind: 'plugin-disable', pluginId: 'channel' })
      if (disablePlan.status !== 'planned' || !disablePlan.executionRequest) throw new Error('disable plan unavailable')
      expect(await f.management!.execute(disablePlan.executionRequest, disablePlan.snapshot.revision))
        .toMatchObject({ status: 'applied' })
      const enablePlan = await f.management!.plan({ kind: 'plugin-enable', pluginId: 'channel' })
      if (enablePlan.status !== 'planned' || !enablePlan.executionRequest) throw new Error('enable plan unavailable')
      expect(await f.management!.execute(enablePlan.executionRequest, enablePlan.snapshot.revision))
        .toMatchObject({ status: choice === 'allow-persistent' ? 'applied' : 'permission-review-required' })
    } finally {
      signer.close()
      nativeBroker?.dispose()
      proof.close()
      native?.close()
      await f.close()
    }
  },
  45_000,
)
