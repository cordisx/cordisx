import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { SIMULATOR_CHANNEL_SERVICE_CONFIG } from '../packages/channel-runtime/src/simulator.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V16 } from '../packages/cli/src/channel-exact-request-permissions.js'
import { OwnerAdapterSessions } from '../packages/cli/src/cli/owner-adapter-sessions.js'
import { createOwnerAdapterLifecycleReview } from '../packages/cli/src/cli/owner-adapter-lifecycle-review.js'
import { createOwnerAdapterManagedServiceUI } from '../packages/cli/src/cli/owner-adapter-managed-service-ui.js'
import { loadOwnerAdapterMutation } from '../packages/cli/src/cli/owner-adapter-mutation.js'
import { PermissionDecisionJournal } from '../packages/cli/src/cli/permission-decision-journal.js'
import { bundledPluginRoot } from '../packages/cli/src/launcher/bundled-plugin.js'
import { ChannelConsumerLifecycle } from '../packages/cli/src/launcher/channel-consumer-lifecycle.js'
import type { ChannelConversationConsumer } from '../packages/cli/src/launcher/channel-conversation-consumer.js'
import { createLocalChannelService } from '../packages/cli/src/launcher/channel-service.js'
import { normalizePluginManifestV16 } from '../packages/cli/src/launcher/latest-runtime-manifest.js'
import { stagePluginPackageSourceV1 } from '../packages/cli/src/launcher/packages/index.js'
import { handlePluginLifecycleBindingRequest } from '../packages/cli/src/launcher/plugin-lifecycle-rpc.js'
import { loadPluginComposition } from '../packages/cli/src/launcher/plugin-composition.js'
import { attachmentHomeDigest } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import { ServiceChannelLifecycle } from '../packages/cli/src/launcher/service-channel-lifecycle.js'
import { noDeferredPermissionDecision } from '../packages/cli/src/permission-deferral.js'
import {
  CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  CORDISX_PLUGIN_LIFECYCLE_OPERATION_SCHEMA_V1,
} from '../packages/cli/src/plugin-lifecycle-contracts.js'
import { fixture } from './fixtures/service-renderer-bootstrap-fixture.js'

it('quiesces and reconnects Web around native and Web Channel switches', async () => {
  let native: OwnerAdapterSessions | undefined
  let channel: ServiceChannelLifecycle | undefined
  const f = await fixture({
    protectProfileInputs: true,
    coordinateLifecycle: true,
    quiesceUnsupportedForNative: true,
    dynamicManagedServiceUI: true,
    browserManagement: true,
    detachedOperations: true,
    nativeSessions: () => native,
    channelLifecycle: () => channel,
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
  const gate = new ChannelConsumerLifecycle({ pump: () => undefined, busy: () => false, resume: () => {} })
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
  const handler = { token: 'fixture', profileId: f.profileId, generation: f.generation, coordinator: f.coordinator }
  const reviewLifecycle = createOwnerAdapterLifecycleReview({
    homeDir: f.homeDir,
    coordinator: f.coordinator,
    journal: new PermissionDecisionJournal({ homeDir: f.homeDir, profileId: f.profileId }),
    dispatch: async request => await handlePluginLifecycleBindingRequest(handler, request),
  })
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
    lifecycle: async (value, context) => await reviewLifecycle(value as never, context),
    management: async (value, context) => await managedUI(value as never, context),
    ownerCurrent: () => true,
    identify: async () => 'alive',
  })
  let second: typeof f.invocation | undefined
  try {
    expect(await f.call({ action: 'prepare' })).toMatchObject({ status: 'ok' })
    expect(await f.call({ action: 'complete', managerOrigin: 'http://127.0.0.1:43123', graphs: [] }))
      .toMatchObject({ status: 'ok' })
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
    const opened = (await native.open({ pid: 123, processStartedAt: 'fixture' }))!
    expect(await native.requestManagement(opened.sessionId, opened.grant, { kind: 'managed-ui-bootstrap' }))
      .toMatchObject({ available: true, value: [] })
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
    const operation = (impactToken: string) => ({
      $schema: CORDISX_PLUGIN_LIFECYCLE_OPERATION_SCHEMA_V1,
      schemaVersion: 1 as const,
      requestId: `channel-disable-${impactToken}`,
      profileId: f.profileId,
      runtimeGeneration: f.generation,
      expectedRevision: 1,
      operation: { kind: 'disable' as const, pluginId: 'channel', impactToken },
    })
    const planned = await native.requestLifecycle(opened.sessionId, opened.grant, {
      kind: 'protocol-v1',
      requestId: operation('probe').requestId,
      request: operation('probe'),
    }) as any
    expect(planned.value.outcome).toBe('planned')
    let staged: any
    const acceptNative = async () => {
      for (;;) {
        const command = (await native!.poll(opened.sessionId, opened.grant, 5_000))!.command!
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
        else throw new Error(`unexpected native lifecycle command: ${command.method}`)
        expect(
          await native!.acknowledge(opened.sessionId, opened.grant, {
            id: command.id,
            sequence: command.sequence,
            ok: true,
            value,
          }),
        ).toBe(true)
        if (command.method === 'finalize') return
      }
    }
    const disabling = native.requestLifecycle(opened.sessionId, opened.grant, {
      kind: 'protocol-v1',
      requestId: operation(planned.value.impactToken).requestId,
      request: operation(planned.value.impactToken),
    })
    const quiesce = (await f.sessions.poll(f.invocation, 5_000) as any).value.command
    expect(quiesce.method).toBe('quiesce')
    expect(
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
      }),
    ).toMatchObject({ status: 'ok' })
    expect(await f.sessions.close(f.invocation)).toBe(true)
    await acceptNative()
    expect(await disabling).toMatchObject({ available: true, value: { outcome: 'applied', revision: 2 } })
    expect(f.installedChannel!.service.generation()).toBeUndefined()

    const openWeb = async () => {
      const browserSessionId = randomBytes(32).toString('hex')
      const handle = (await f.sessions.open(f.gateway, browserSessionId))!
      const session = { gateway: f.gateway, browserSessionId, handle }
      expect(await f.sessions.call(session, 'manager-bootstrap', { action: 'prepare' })).toMatchObject({ status: 'ok' })
      expect(
        await f.sessions.call(session, 'manager-bootstrap', {
          action: 'complete',
          managerOrigin: 'http://127.0.0.1:43123',
          graphs: [],
        }),
      ).toMatchObject({ status: 'ok' })
      const polling = f.sessions.poll(session, 3_000)
      const admitting = f.sessions.admit(session)
      const sync = (await polling as any).value.command
      await f.sessions.acknowledge(session, {
        id: sync.id,
        sequence: sync.sequence,
        ok: true,
        value: { active: sync.payload.active, registryEpoch: sync.payload.registryEpoch },
      })
      expect(await admitting).toMatchObject({ status: 'ok', value: { admitted: true } })
      return session
    }
    second = await openWeb()

    const enable = {
      requestId: 'enable-review',
      profileId: f.profileId,
      runtimeGeneration: f.generation,
      expectedRevision: 2,
      target: { kind: 'enable' as const, pluginId: 'channel' },
    }
    const plannedEnable = await native.requestLifecycle(opened.sessionId, opened.grant, {
      kind: 'permission-review-plan-v7',
      requestId: enable.requestId,
      request: enable,
    }) as any
    expect(plannedEnable.available).toBe(true)
    const review = plannedEnable.value
    const enabling = native.requestLifecycle(opened.sessionId, opened.grant, {
      kind: 'permission-review-apply-v7',
      requestId: 'enable-apply',
      request: { ...enable, requestId: 'enable-apply', decision: noDeferredPermissionDecision(review) },
    })
    const quiesceEnabled = (await f.sessions.poll(second, 5_000) as any).value.command
    expect(quiesceEnabled.method).toBe('quiesce')
    expect(
      await f.sessions.acknowledge(second, {
        id: quiesceEnabled.id,
        sequence: quiesceEnabled.sequence,
        ok: true,
        value: {
          fenceId: quiesceEnabled.payload.fenceId,
          rendererId: second.handle.rendererId,
          ownerGeneration: f.generation,
          quiesced: true,
        },
      }),
    ).toMatchObject({ status: 'ok' })
    expect(await f.sessions.close(second)).toBe(true)
    second = undefined
    await acceptNative()
    expect(await enabling).toMatchObject({ available: true, value: { outcome: 'applied', revision: 3 } })
    expect(f.installedChannel!.service.snapshot()?.accounts).toEqual([
      expect.objectContaining({ connectionState: 'ready' }),
    ])
    second = await openWeb()

    // A Web request ends before the owner retires that same Web seat. The
    // result remains available after a new seat joins the service.
    const management = async (session: typeof f.invocation, requestId: string, operation: unknown) =>
      await f.sessions.call(
        session,
        'plugin-management',
        JSON.stringify({
          version: 1,
          requestId,
          token: 'fixture',
          profileId: f.profileId,
          operation,
        }),
      ) as any
    const toggleFromWeb = async (session: typeof f.invocation, action: 'enable' | 'disable', suffix: string) => {
      const planned = await management(session, `web-plan-${suffix}`, {
        kind: 'plan',
        request: { kind: `plugin-${action}`, pluginId: 'channel' },
      })
      expect(planned, JSON.stringify(planned)).toMatchObject({
        status: 'ok',
        value: { ok: true, value: { status: 'planned' } },
      })
      const plan = planned.value.value
      const synchronous = await management(session, `web-sync-${suffix}`, {
        kind: 'execute',
        request: plan.executionRequest,
        expectedRevision: plan.snapshot.revision,
      })
      expect(synchronous).toMatchObject({ status: 'ok', value: { ok: false } })
      const operationId = `plugin-operation-${suffix.repeat(8)}-${suffix.repeat(4)}-4${suffix.repeat(3)}-8${
        suffix.repeat(3)
      }-${suffix.repeat(12)}`
      const submitted = await management(session, `web-submit-${suffix}`, {
        kind: 'plugin-operation-submit',
        operationId,
        executionToken: plan.executionRequest.executionToken,
        expectedRevision: plan.snapshot.revision,
      })
      expect(submitted, JSON.stringify(submitted)).toMatchObject({
        status: 'ok',
        value: { ok: true, value: { status: 'accepted', operationId, source: 'web' } },
      })
      const command = (await f.sessions.poll(session, 5_000) as any).value.command
      expect(command.method).toBe('quiesce')
      expect(
        await f.sessions.acknowledge(session, {
          id: command.id,
          sequence: command.sequence,
          ok: true,
          value: {
            fenceId: command.payload.fenceId,
            rendererId: session.handle.rendererId,
            ownerGeneration: f.generation,
            quiesced: true,
          },
        }),
      ).toMatchObject({ status: 'ok' })
      expect(await f.sessions.close(session)).toBe(true)
      await acceptNative()
      await vi.waitFor(async () =>
        expect(await f.management!.queryPluginOperation!(operationId)).toMatchObject({
          status: 'applied',
          current: { enabled: action === 'enable' },
        }), { timeout: 10_000 })
      return operationId
    }
    const disableId = await toggleFromWeb(second, 'disable', 'a')
    second = undefined
    expect(f.installedChannel!.service.generation()).toBeUndefined()
    second = await openWeb()
    expect(await management(second, 'web-status', { kind: 'plugin-operation-status', operationId: disableId }))
      .toMatchObject({ status: 'ok', value: { ok: true, value: { status: 'applied', source: 'web' } } })
    await toggleFromWeb(second, 'enable', 'b')
    second = undefined
    expect(f.installedChannel!.service.snapshot()?.accounts).toEqual([
      expect.objectContaining({ connectionState: 'ready' }),
    ])
    second = await openWeb()
  } finally {
    if (second) await f.sessions.close(second).catch(() => undefined)
    native.close()
    await f.close()
  }
}, 45_000)
