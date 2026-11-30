import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { SIMULATOR_CHANNEL_SERVICE_CONFIG } from '../packages/channel-runtime/src/simulator.js'
import { bundledPluginEntry } from '../packages/cli/src/launcher/bundled-plugin.js'
import { ChannelConsumerLifecycle } from '../packages/cli/src/launcher/channel-consumer-lifecycle.js'
import type { ChannelConversationConsumer } from '../packages/cli/src/launcher/channel-conversation-consumer.js'
import {
  ChannelStopPreconditionError,
  createLocalChannelService,
} from '../packages/cli/src/launcher/channel-service.js'
import type { CordisXConfigPlugin } from '../packages/cli/src/launcher/config.js'
import type {
  PluginRuntimeMutation,
  PluginRuntimePreflight,
} from '../packages/cli/src/launcher/plugin-lifecycle-model.js'
import { ServiceChannelLifecycle } from '../packages/cli/src/launcher/service-channel-lifecycle.js'
import { ServiceRendererLifecycle } from '../packages/cli/src/launcher/service-renderer-lifecycle.js'
import { createConfiguredChannelConsumer } from '../packages/cli/src/cli/channel-consumer-composition.js'
import type { AttachedRendererPeer } from '../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import {
  CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
  type CordisXPluginActivationRecordV1,
} from '../packages/cli/src/plugin-lifecycle-contracts.js'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-channel-lifecycle-'))
  const entry = bundledPluginEntry('channel')
  const source = pathToFileURL(entry).href
  const digest = `sha256:${'a'.repeat(64)}` as const
  const record: CordisXPluginActivationRecordV1 = {
    $schema: CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1,
    schemaVersion: 1,
    recordKind: 'active',
    profileId: 'default',
    revision: 1,
    lastGoodRevision: 1,
    runtimeGeneration: 'owner',
    plugins: [{
      id: 'channel',
      version: '1.0.0',
      digest,
      moduleGeneration: 'module-1',
      enabled: true,
      dependencies: [],
    }],
  }
  const plugin = {
    id: 'channel',
    entry,
    source,
    enabled: true,
    config: {},
    package: { version: '1.0.0', digest, moduleGeneration: 'module-1', dependencies: [] },
  } as CordisXConfigPlugin
  const service = createLocalChannelService({ artifactDirectory: path.dirname(entry), dataDir: root, source })
  await service.start(SIMULATOR_CHANNEL_SERVICE_CONFIG)
  let busy = false
  let configurationUnavailable = false
  const resumed = vi.fn()
  const gate = new ChannelConsumerLifecycle({ pump: () => undefined, busy: () => busy, resume: resumed })
  const controller = new ServiceChannelLifecycle({
    plugin,
    service,
    consumer: { lifecycle: gate } as ChannelConversationConsumer,
    resolve: async active => {
      const item = active.plugins.find(value => value.id === 'channel')!
      return {
        ...plugin,
        enabled: item.enabled,
        package: { ...plugin.package!, moduleGeneration: item.moduleGeneration },
      }
    },
    readConfiguration: async () => {
      if (configurationUnavailable) throw new Error('CHANNEL_CONFIGURATION_UNAVAILABLE')
      return SIMULATOR_CHANNEL_SERVICE_CONFIG
    },
  })
  const finalized = vi.fn(async (_plugin: CordisXConfigPlugin) => {})
  controller.bindFinalization(finalized)
  const scope = { homeDigest: 'f'.repeat(64), ownerAppId: 'codex', profileId: 'default', generation: 'owner' }
  const lifecycle = new ServiceRendererLifecycle({ scope, projectMutation: async () => undefined })
  lifecycle.initialize(record)
  lifecycle.bindChannelLifecycle(controller)
  const plan = async (enabled: boolean, id: string) => {
    const previous = lifecycle.snapshot().active
    const candidate: CordisXPluginActivationRecordV1 = {
      ...previous,
      recordKind: 'candidate',
      transactionId: id,
      revision: previous.revision + 1,
      plugins: previous.plugins.map(item => ({ ...item, enabled, moduleGeneration: `${id}-module` })),
    }
    const preflight: PluginRuntimePreflight = {
      transactionId: id,
      operation: enabled ? 'enable' : 'disable',
      targetId: 'channel',
      previous,
      candidate,
    }
    await lifecycle.preflight(preflight)
    const fence = lifecycle.prepare(id)
    const mutation: PluginRuntimeMutation = {
      ...preflight,
      transactionEpoch: fence.transactionEpoch,
      expectedRegistryEpoch: fence.expectedRegistryEpoch,
      afterRegistryEpoch: fence.expectedRegistryEpoch + 1,
      affectedPluginIds: ['channel'],
    }
    return mutation
  }
  return {
    service,
    gate,
    lifecycle,
    plan,
    finalized,
    resumed,
    setBusy: (value: boolean) => busy = value,
    setConfigurationUnavailable: (value: boolean) => configurationUnavailable = value,
    attachClient: async () => {
      const peer = {
        scope,
        identity: { rendererId: 'a'.repeat(64) },
        sessionId: 'b'.repeat(64),
        closed: false,
        request: async (_method: string, payload: unknown) => payload,
        onDisconnect: () => () => {},
        close: () => {},
      } as unknown as AttachedRendererPeer
      await lifecycle.attach(peer)
    },
    close: async () => {
      await lifecycle.close()
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

it('toggles the installed Channel transport without replacing the core service', async () => {
  const f = await fixture()
  try {
    const original = f.service.generation()
    const disable = await f.plan(false, 'disable')
    await f.lifecycle.stage(disable)
    expect(f.gate.suspended).toBe(true)
    await f.lifecycle.publish('disable')
    await f.lifecycle.complete('disable')
    await f.lifecycle.finalize('disable')
    expect(f.service.generation()).toBeUndefined()
    expect(f.finalized).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }))

    const enable = await f.plan(true, 'enable')
    await f.lifecycle.stage(enable)
    await f.lifecycle.publish('enable')
    await f.lifecycle.complete('enable')
    await f.lifecycle.finalize('enable')
    expect(f.service.generation()).not.toBe(original)
    expect(f.service.snapshot()?.accounts).toEqual([expect.objectContaining({ connectionState: 'ready' })])
    expect(f.gate.suspended).toBe(false)
    expect(f.finalized).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }))
  } finally {
    await f.close()
  }
})

it('does not strand an attached client before Channel graph handoff is supported', async () => {
  const f = await fixture()
  try {
    await f.attachClient()
    await expect(f.plan(false, 'disable')).rejects.toThrow('Channel lifecycle cannot switch while clients are attached')
    expect(f.gate.suspended).toBe(false)
    expect(f.service.snapshot()?.accounts).toEqual([expect.objectContaining({ connectionState: 'ready' })])
  } finally {
    await f.close()
  }
})

it('retains conversation bindings when the same Channel transport is stopped and reopened', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-channel-binding-reopen-'))
  const entry = bundledPluginEntry('channel')
  const service = createLocalChannelService({
    artifactDirectory: path.dirname(entry),
    dataDir: path.join(root, 'runtime'),
    source: pathToFileURL(entry).href,
  })
  const configured = await createConfiguredChannelConsumer({
    service,
    homeDir: root,
    appId: 'codex',
    profileId: 'default',
    native: () => ({ exists: async () => true, contextObservations: () => undefined }) as never,
    report: () => {},
  })
  try {
    await service.start(SIMULATOR_CHANNEL_SERVICE_CONFIG)
    const ref = SIMULATOR_CHANNEL_SERVICE_CONFIG.connections[0]!.ref
    const session = '01a10000-0000-7000-8000-000000000001'
    await configured.consumer!.bind({
      channel: { ...ref, conversationId: 'chat', threadId: 'chat', kind: 'direct', semantics: 'conversation' },
      mode: 'deliver',
    }, session)
    await configured.consumer!.lifecycle.suspend()
    const configuration = await service.stop(service.generation())
    await service.start(configuration)
    configured.consumer!.lifecycle.resume()
    expect(configured.consumer!.bindings()).toMatchObject([{ sessionId: session, state: 'active' }])
    expect(service.snapshot()?.accounts).toEqual([expect.objectContaining({ connectionState: 'ready' })])
  } finally {
    await configured.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('retains the active Channel if stopping is refused before any transport change', async () => {
  const f = await fixture()
  try {
    const original = f.service.generation()
    const disable = await f.plan(false, 'refused')
    await f.lifecycle.stage(disable)
    vi.spyOn(f.service, 'stop').mockRejectedValueOnce(new ChannelStopPreconditionError())
    await expect(f.lifecycle.publish('refused')).rejects.toThrow('CHANNEL_UNAVAILABLE')
    const restored = await f.lifecycle.rollback('refused')
    await f.lifecycle.adoptRecoveredActivation(restored.active, restored.registryEpoch)
    expect(f.service.generation()).toBe(original)
    expect(f.gate.suspended).toBe(false)
    expect(f.lifecycle.requiresReconciliation).toBe(false)
  } finally {
    await f.close()
  }
})

it('keeps Channel disabled when its configuration cannot be read before activation', async () => {
  const f = await fixture()
  try {
    const disable = await f.plan(false, 'disable')
    await f.lifecycle.stage(disable)
    await f.lifecycle.publish('disable')
    await f.lifecycle.complete('disable')
    await f.lifecycle.finalize('disable')
    f.setConfigurationUnavailable(true)
    const enable = await f.plan(true, 'enable')
    await f.lifecycle.stage(enable)
    await expect(f.lifecycle.publish('enable')).rejects.toThrow('CHANNEL_CONFIGURATION_UNAVAILABLE')
    const restored = await f.lifecycle.rollback('enable')
    await f.lifecycle.adoptRecoveredActivation(restored.active, restored.registryEpoch)
    expect(f.lifecycle.requiresReconciliation).toBe(false)
    expect(f.service.generation()).toBeUndefined()
    expect(f.gate.suspended).toBe(true)
  } finally {
    await f.close()
  }
})

it('restores the old transport on rollback and refuses to retire active Channel work', async () => {
  const f = await fixture()
  try {
    const disable = await f.plan(false, 'rollback')
    await f.lifecycle.stage(disable)
    await f.lifecycle.publish('rollback')
    const rollback = await f.lifecycle.rollback('rollback')
    await f.lifecycle.adoptRecoveredActivation(rollback.active, rollback.registryEpoch)
    expect(f.service.snapshot()?.accounts).toEqual([expect.objectContaining({ connectionState: 'ready' })])
    expect(f.gate.suspended).toBe(false)
    expect(f.finalized).toHaveBeenCalledOnce()
    expect(f.finalized).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }))

    f.setBusy(true)
    const busy = await f.plan(false, 'busy')
    await expect(f.lifecycle.stage(busy)).rejects.toThrow('CHANNEL_LIFECYCLE_BUSY')
    const restored = await f.lifecycle.rollback('busy')
    await f.lifecycle.adoptRecoveredActivation(restored.active, restored.registryEpoch)
    expect(f.gate.suspended).toBe(false)
    expect(f.service.snapshot()?.accounts).toEqual([expect.objectContaining({ connectionState: 'ready' })])
  } finally {
    await f.close()
  }
})
