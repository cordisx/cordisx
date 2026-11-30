import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { SIMULATOR_CHANNEL_SERVICE_CONFIG } from '../packages/channel-runtime/src/simulator.js'
import { bundledPluginRoot } from '../packages/cli/src/launcher/bundled-plugin.js'
import { CORDISX_PLUGIN_MANIFEST_SCHEMA_V16 } from '../packages/cli/src/channel-exact-request-permissions.js'
import { normalizePluginManifestV16 } from '../packages/cli/src/launcher/latest-runtime-manifest.js'
import { stagePluginPackageSourceV1 } from '../packages/cli/src/launcher/packages/index.js'
import { PluginActivationStore } from '../packages/cli/src/launcher/plugin-activation.js'
import { PluginLifecycleCoordinator } from '../packages/cli/src/launcher/plugin-lifecycle.js'
import { deferredLifecycleReview } from '../packages/cli/src/launcher/plugin-lifecycle-deferred.js'
import { noDeferredPermissionDecision } from '../packages/cli/src/permission-deferral.js'
import { loadPluginComposition } from '../packages/cli/src/launcher/plugin-composition.js'
import { removeStagedPluginPackage } from '../packages/cli/src/launcher/plugin-package.js'
import { createLocalChannelService } from '../packages/cli/src/launcher/channel-service.js'
import { ChannelConsumerLifecycle } from '../packages/cli/src/launcher/channel-consumer-lifecycle.js'
import type { ChannelConversationConsumer } from '../packages/cli/src/launcher/channel-conversation-consumer.js'
import { ServiceChannelLifecycle } from '../packages/cli/src/launcher/service-channel-lifecycle.js'
import { ServiceRendererLifecycle } from '../packages/cli/src/launcher/service-renderer-lifecycle.js'
import { createServiceRendererProjector } from '../packages/cli/src/cli/service-renderer-projection.js'
import { loadOwnerAdapterMutation } from '../packages/cli/src/cli/owner-adapter-mutation.js'
import { requiresManagerLifecycleQuiescence } from '../packages/cli/src/cli/service-owner-lifecycle-quiescence.js'
import { createDefaultHomeConfig } from '../packages/cli/src/config/home-config.js'
import {
  CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  CORDISX_PLUGIN_LIFECYCLE_OPERATION_SCHEMA_V1,
} from '../packages/cli/src/plugin-lifecycle-contracts.js'

it.each([false, true])('toggles a staged Channel package with native client attached: %s', async attached => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'cx-channel-coordinator-'))
  const profileId = 'default', generation = 'owner'
  const configPath = path.join(homeDir, 'config.json')
  const staged = await stagePluginPackageSourceV1({
    kind: 'local-directory',
    location: pathToFileURL(bundledPluginRoot('channel')).href,
  }, {
    homeDir,
    runtimeValidators: { [CORDISX_PLUGIN_MANIFEST_SCHEMA_V16]: value => normalizePluginManifestV16(value, 'channel') },
  })
  await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()))
  const store = new PluginActivationStore(homeDir, profileId, generation)
  await store.writeCandidate({
    $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
    schemaVersion: 1,
    recordKind: 'candidate',
    transactionId: 'install-test',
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
      ...(staged.manifest.canonicalSource === undefined ? {} : { canonicalSource: staged.manifest.canonicalSource }),
    }],
  })
  await store.commitCandidate('install-test')
  const active = await store.loadActive()
  const plugin = (await loadPluginComposition(store, active))[0]!
  const service = createLocalChannelService({
    artifactDirectory: path.dirname(plugin.entry),
    runtimeEntry: './services/runtime.mjs',
    dataDir: path.join(homeDir, 'channel-runtime'),
    source: plugin.source!,
  })
  let busy = false
  const gate = new ChannelConsumerLifecycle({ pump: () => undefined, busy: () => busy, resume: () => {} })
  const controller = new ServiceChannelLifecycle({
    plugin,
    service,
    consumer: { lifecycle: gate } as ChannelConversationConsumer,
    resolve: async candidate => (await loadPluginComposition(store, candidate)).find(item => item.id === 'channel'),
    readConfiguration: async () => SIMULATOR_CHANNEL_SERVICE_CONFIG,
  })
  controller.bindFinalization(async () => {})
  const scope = { homeDigest: 'f'.repeat(64), ownerAppId: 'codex', profileId, generation }
  const identity = {
    appId: 'codex',
    adapterId: 'codex-desktop',
    rendererId: 'a'.repeat(64),
    pid: 123,
    processStartedAt: 'fixture',
  }
  const project = createServiceRendererProjector({
    homeDir,
    profileId,
    generation,
    isLive: peer => peer.rendererId === identity.rendererId,
    canMutate: peer => peer.rendererId === identity.rendererId,
    isNativeAdapter: peer => peer.rendererId === identity.rendererId,
    allowNativeChannelToggle: mutation => controller.canSwitch(mutation),
    projectManagedServiceUI: async () => [],
  })
  const lifecycle = new ServiceRendererLifecycle({
    scope,
    isNativeAdapter: peer => peer.rendererId === identity.rendererId,
    projectMutation: project,
  })
  lifecycle.initialize(active)
  lifecycle.bindChannelLifecycle(controller)
  let stagedMutation: any
  const methods: string[] = []
  const listeners = new Set<() => void>()
  let peerClosed = false
  const peer = {
    scope,
    identity,
    sessionId: 'native',
    get closed() {
      return peerClosed
    },
    onDisconnect(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close() {
      peerClosed = true
      for (const listener of listeners) listener()
    },
    async request(method: string, payload: any) {
      methods.push(method)
      if (method === 'synchronize' || method === 'prepare') return payload
      if (method === 'stage') {
        const verified = await loadOwnerAdapterMutation({
          value: payload,
          homeDir,
          profileId,
          generation,
          rendererId: identity.rendererId,
        })
        expect(verified.managedServiceUICapabilities).toEqual([])
        stagedMutation = payload
        return {
          transactionId: payload.transactionId,
          transactionEpoch: payload.transactionEpoch,
          expectedRegistryEpoch: payload.expectedRegistryEpoch,
          afterRegistryEpoch: payload.afterRegistryEpoch,
          observation: payload.candidate,
          affectedPluginIds: payload.affectedPluginIds,
        }
      }
      if (method === 'publish') {
        return {
          transactionId: stagedMutation.transactionId,
          transactionEpoch: stagedMutation.transactionEpoch,
          registryEpoch: stagedMutation.afterRegistryEpoch,
          active: stagedMutation.candidate,
        }
      }
      if (method === 'complete') {
        return {
          transactionId: stagedMutation.transactionId,
          transactionEpoch: stagedMutation.transactionEpoch,
          registryEpoch: stagedMutation.afterRegistryEpoch,
          active: stagedMutation.candidate,
          disposedAfter: stagedMutation.previous,
        }
      }
      if (method === 'finalize') return payload
      if (method === 'rollback') return payload.expected
      throw new Error('unexpected native operation')
    },
  }
  const coordinator = new PluginLifecycleCoordinator({
    homeDir,
    profileId,
    runtimeGeneration: generation,
    permissionPolicies: [],
    headless: true,
    runtime: lifecycle,
  })
  const request = (operation: { kind: 'disable'; pluginId: string; impactToken: string }, revision: number) => ({
    $schema: CORDISX_PLUGIN_LIFECYCLE_OPERATION_SCHEMA_V1,
    schemaVersion: 1 as const,
    requestId: `request-${revision}-${operation.impactToken}`,
    profileId,
    expectedRevision: revision,
    runtimeGeneration: generation,
    operation,
  })
  try {
    await service.start(SIMULATOR_CHANNEL_SERVICE_CONFIG)
    const candidate = {
      ...active,
      recordKind: 'candidate' as const,
      transactionId: 'probe-channel-toggle',
      revision: active.revision + 1,
      lastGoodRevision: active.revision,
      plugins: active.plugins.map(item =>
        item.id === 'channel'
          ? { ...item, enabled: false, moduleGeneration: 'channel-probe' }
          : item
      ),
    }
    const mutation = {
      transactionId: candidate.transactionId,
      operation: 'disable' as const,
      previous: active,
      candidate,
      targetId: 'channel',
    }
    expect(controller.canSwitch(mutation)).toBe(true)
    expect(await requiresManagerLifecycleQuiescence(homeDir, mutation)).toBe(false)
    expect(await requiresManagerLifecycleQuiescence(homeDir, mutation, value => controller.canSwitch(value))).toBe(true)
    expect(await requiresManagerLifecycleQuiescence(homeDir, mutation, () => false)).toBe(false)
    if (attached) await lifecycle.attach(peer)
    const plan = await coordinator.handle(request({ kind: 'disable', pluginId: 'channel', impactToken: 'probe' }, 1))
    expect(plan.outcome).toBe('planned')
    const disabled = await coordinator.handle(request({
      kind: 'disable',
      pluginId: 'channel',
      impactToken: plan.impactToken!,
    }, 1))
    expect(disabled).toMatchObject({ outcome: 'applied', revision: 2 })
    expect(service.generation()).toBeUndefined()
    const enable = {
      requestId: 'enable-review',
      profileId,
      runtimeGeneration: generation,
      expectedRevision: 2,
      target: { kind: 'enable' as const, pluginId: 'channel' },
    }
    const review = (await deferredLifecycleReview(coordinator, enable))!
    const result = await coordinator.applyPermissionReviewV7({
      ...enable,
      decision: noDeferredPermissionDecision(review),
    })
    expect(result).toMatchObject({ outcome: 'applied', revision: 3 })
    expect(service.snapshot()?.accounts).toEqual([expect.objectContaining({ connectionState: 'ready' })])
    expect(gate.suspended).toBe(false)
    if (attached) {
      expect(methods).toEqual([
        'synchronize',
        'prepare',
        'stage',
        'publish',
        'complete',
        'finalize',
        'prepare',
        'stage',
        'publish',
        'complete',
        'finalize',
      ])
      expect(stagedMutation.privateGraphs).toEqual([expect.objectContaining({ pluginId: 'channel' })])
    }
    busy = true
    const busyPlan = await coordinator.handle(
      request({ kind: 'disable', pluginId: 'channel', impactToken: 'probe' }, 3),
    )
    const refused = await coordinator.handle(request({
      kind: 'disable',
      pluginId: 'channel',
      impactToken: busyPlan.impactToken!,
    }, 3))
    expect(refused).toMatchObject({
      outcome: 'rolled-back',
      error: {
        code: 'readiness-failed',
        message: 'Channel has active or unresolved work. Finish or reconcile it before switching the plugin.',
      },
    })
    expect(service.snapshot()?.accounts).toEqual([expect.objectContaining({ connectionState: 'ready' })])
    expect(gate.suspended).toBe(false)
  } finally {
    await lifecycle.close()
    await service.dispose()
    await removeStagedPluginPackage(homeDir, staged.digest)
    await rm(homeDir, { recursive: true, force: true })
  }
}, 30_000)
