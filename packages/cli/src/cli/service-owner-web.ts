import os from 'node:os'
import path from 'node:path'
import { startControlPlaneHttpServer } from '../control-plane/http-server.js'
import { type ControlPlanePlatformSource, ControlPlaneService } from '../control-plane/service.js'
import type { NativeModelProviderCatalogEntry } from '../launcher/native-model-provider-catalog.js'
import { resolveOwningPackageVersion } from '../launcher/package-version.js'
import type { PluginManagementService } from '../management/service.js'
import { startServiceManager } from './manager-supervisor.js'
import type { SessionRealtimeHub } from '../launcher/session-realtime-hub.js'
import type { LocalMultiRuntimeHistoryCatalog } from '../local-history/index.js'
import type { ManagedServicePluginLifecycleRuntime } from '../launcher/managed-service-plugin-lifecycle.js'
import type { LocalChannelService } from '../launcher/channel-service.js'
import type { CordisXConfigPlugin } from '../launcher/config.js'
import type { createConfiguredChannelOwner } from './configured-channel-owner.js'
import type { MeshLocalChannelBridge } from '../mesh/channel-proxy-types.js'
import type { MeshLocalTaskBridge } from '../mesh/http-routes.js'
import { MeshNodeService } from '../mesh/node-service.js'
import type { MeshEndpoint } from '../mesh/protocol-v1.js'
import type { ProviderFleet } from '../providers/fleet.js'
import { createLocalMeshChannelBridge, type CreateLocalMeshChannelBridgeInput } from './local-mesh-channel-bridge.js'
import { createManagerRendererModelServicesChannel } from './manager-renderer-model-services.js'
import { createManagerRendererNativeCatalogChannel } from './manager-renderer-native-catalog.js'
import { createRestartAutoResumeController } from './restart-auto-resume.js'
import { detectLocalMeshInstalledRuntimes } from './service-codex-platform-providers.js'
import type { createSupervisorRuntime } from './supervisor-runtime.js'

export interface RunningOwnerControlPlane {
  readonly baseUrl: string
  readonly port: number
  readonly tokenFile: string
  readonly service: ControlPlaneService
  close(): Promise<void>
}

export async function startOwnerControlPlane(input: {
  readonly homeDir: string
  readonly appId: string
  readonly profileId: string
  readonly configPath: string
  readonly generation: string
  readonly environment: NodeJS.ProcessEnv
  readonly modelApiUrl?: string
  readonly managedCatalog?: () => Promise<readonly NativeModelProviderCatalogEntry[]>
  readonly platform: () =>
    | (ControlPlanePlatformSource & {
      readonly realtimeHub?: SessionRealtimeHub
      readonly providerStatuses?: () => readonly { readonly providerId: string; readonly state: string }[]
    })
    | undefined
  readonly pluginManagement: () => PluginManagementService | undefined
}): Promise<RunningOwnerControlPlane> {
  const configuredPortRaw = input.environment.CORDISX_CONTROL_PLANE_PORT?.trim()
  const port = configuredPortRaw ? Number(configuredPortRaw) : 0
  const modelApiPort = input.modelApiUrl ? Number(new URL(input.modelApiUrl).port) : undefined
  const service = new ControlPlaneService({
    stateDirectory: path.join(input.homeDir, 'apps', input.appId, 'profiles', input.profileId, 'control-plane'),
    configPath: input.configPath,
    defaultCwd: input.environment.HOME || os.homedir(),
    environment: input.environment,
    platform: input.platform,
    ...(input.managedCatalog ? { managedCatalog: input.managedCatalog } : {}),
    pluginManagement: input.pluginManagement,
    ...(modelApiPort && Number.isInteger(modelApiPort) ? { selfModelApiPorts: () => [modelApiPort] } : {}),
  })
  try {
    const hub = input.platform()?.realtimeHub
    const forwardSub = hub
      ? await service.subscribeTaskEvents({}, event => {
        hub.ingestControlPlaneEvent(event)
      }).catch(() => undefined)
      : undefined
    const server = await startControlPlaneHttpServer({
      homeDir: input.homeDir,
      appId: input.appId,
      profileId: input.profileId,
      configPath: input.configPath,
      generation: input.generation,
      port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0,
      service,
    })
    const restartAutoResume = createRestartAutoResumeController({
      homeDir: input.homeDir,
      profileId: input.profileId,
      generation: input.generation,
      controlPlane: service,
      getRealtimeHub: () => input.platform()?.realtimeHub,
      getLocalProviderIds: () => {
        const statuses = input.platform?.()?.providerStatuses?.()
        if (!statuses) return undefined
        const local = statuses
          .filter(item => item.state === 'ready' && !item.providerId.startsWith('mesh:'))
          .map(item => item.providerId)
        return local.length > 0 ? local : undefined
      },
      readPendingQuestions: async ({ providerId, sessionId }) => {
        const platform = input.platform?.()
        if (!platform) return true
        const read = await platform.readTask({ session: { providerId, remoteSessionId: sessionId } })
        if (!read.ok) return true
        return Array.isArray(read.value.pendingQuestions) && read.value.pendingQuestions.length > 0
      },
    })
    restartAutoResume.schedulePostRestartResume()
    return {
      baseUrl: server.baseUrl,
      port: server.port,
      tokenFile: server.tokenFile,
      service,
      async close() {
        restartAutoResume.cancelScheduledResume()
        await restartAutoResume.captureBeforeShutdown().catch(() => undefined)
        try {
          if (forwardSub?.ok) forwardSub.close()
          await server.close()
        } finally {
          await service.close()
        }
      },
    }
  } catch (error) {
    await service.close().catch(() => undefined)
    throw error
  }
}

export async function markOwnerWebReady(
  supervisor: Awaited<ReturnType<typeof createSupervisorRuntime>>,
  url: string,
  signal: AbortSignal,
  status: ReturnType<typeof ownerWebStatus>,
  manager: Awaited<ReturnType<typeof startServiceManager>> | undefined,
) {
  await supervisor.markServiceReady(url, signal, {
    status,
    ...(status === 'ready' ? { origin: manager!.origin } : {}),
  })
}

export function createOwnerModelChannels(input: {
  readonly profileId: string
  readonly generation: string
  readonly appId: string
  readonly configPath: string
  readonly codexHome: string
  readonly current: (rendererId: string, requireOpen: boolean) => boolean
  readonly call: Parameters<typeof createManagerRendererModelServicesChannel>[0]['call']
}) {
  const { profileId, generation, configPath, codexHome } = input
  return {
    rendererModelServices: createManagerRendererModelServicesChannel({
      profileId,
      generation,
      isCurrent: context => input.current(context.rendererId, false),
      call: input.call,
    }),
    rendererNativeCatalog: input.appId === 'codex'
      ? createManagerRendererNativeCatalogChannel({
        configPath,
        codexHome,
        profileId,
        generation,
        isCurrent: context => input.current(context.rendererId, true),
      })
      : undefined,
  }
}

export async function startOwnerWebManager(
  input: Parameters<typeof startServiceManager>[0] & {
    readonly enabled: boolean
    readonly channelBridge?: Omit<CreateLocalMeshChannelBridgeInput, 'homeDir' | 'profileId' | 'generation'> | undefined
    readonly channelOwner?: {
      readonly configPath: string
      readonly configuredOwner?: ReturnType<typeof createConfiguredChannelOwner> | undefined
      readonly lifecycle?: ManagedServicePluginLifecycleRuntime | undefined
      readonly channel?: {
        readonly channel?: {
          readonly consumer?:
            | import('../launcher/channel-conversation-consumer.js').ChannelConversationConsumer
            | undefined
        } | undefined
        readonly managerChannelOwner?:
          | { readonly plugin: CordisXConfigPlugin; readonly service: LocalChannelService }
          | undefined
        readonly channelLifecycle?: { currentPlugin(): CordisXConfigPlugin } | undefined
      } | undefined
    } | undefined
    readonly getLocalChannelBridge?: (() => MeshLocalChannelBridge | undefined) | undefined
    readonly platform?: () =>
      | (ControlPlanePlatformSource & {
        getFleet?(): ProviderFleet | undefined
        providerStatuses?(): readonly {
          readonly providerId: string
          readonly displayName: string
          readonly state: string
        }[]
        subscribeFleetReady?(listener: (fleet: ProviderFleet) => Promise<void> | void): () => void
        readonly realtimeHub?: SessionRealtimeHub
        readonly localHistory?: LocalMultiRuntimeHistoryCatalog
      })
      | undefined
  },
) {
  if (!input.enabled || process.platform === 'win32') return undefined
  let activeOrigin: string | undefined
  let activePublicOrigin: string | undefined
  const cordisxVersion = await resolveOwningPackageVersion(import.meta.url, 'cordisx').catch(() => undefined)
  const localHistory = input.localHistory ?? input.platform?.()?.localHistory
  let resolveSelfNodeId: () => string | undefined = () => undefined
  const resolvedChannelBridgeInput = input.channelBridge
    ?? (input.channelOwner?.channel?.managerChannelOwner
      ? {
        configPath: input.channelOwner.configPath,
        configuredOwner: input.channelOwner.configuredOwner,
        lifecycle: input.channelOwner.lifecycle,
        getOwner: () => {
          const ch = input.channelOwner?.channel
          if (!ch?.managerChannelOwner) return undefined
          return {
            plugin: ch.channelLifecycle?.currentPlugin() ?? ch.managerChannelOwner.plugin,
            service: ch.managerChannelOwner.service,
          }
        },
        getConsumer: () => input.channelOwner?.channel?.channel?.consumer,
        getNodeId: () => resolveSelfNodeId(),
        getTaskBridge: () => input.platform?.() as unknown as MeshLocalTaskBridge | undefined,
      }
      : undefined)
  const localChannelBridge = resolvedChannelBridgeInput
    ? createLocalMeshChannelBridge({
      homeDir: input.homeDir,
      profileId: input.profileId,
      generation: input.generation,
      ...resolvedChannelBridgeInput,
    })
    : undefined
  const getLocalChannelBridge = input.getLocalChannelBridge
    ?? (localChannelBridge ? () => localChannelBridge : undefined)
  const meshService = new MeshNodeService({
    homeDir: input.homeDir,
    ...(cordisxVersion ? { cordisxVersion } : {}),
    getInstalledRuntimes: () => {
      const providerStatuses = input.platform?.()?.providerStatuses?.()
      return detectLocalMeshInstalledRuntimes({
        ...(providerStatuses ? { providerStatuses } : {}),
        localHistory: input.localHistory ?? input.platform?.()?.localHistory,
        env: input.environment,
        ...(cordisxVersion ? { cordisxVersion } : {}),
      })
    },
    getEndpoints: (): readonly MeshEndpoint[] => {
      const endpoints: MeshEndpoint[] = []
      if (activePublicOrigin) {
        endpoints.push({
          transport: activePublicOrigin.startsWith('https://') ? 'https' : 'lan-http',
          url: activePublicOrigin,
          priority: 10,
        })
      }
      if (activeOrigin && activeOrigin !== activePublicOrigin) {
        endpoints.push({
          transport: activeOrigin.startsWith('https://') ? 'https' : 'lan-http',
          url: activeOrigin,
          priority: 20,
        })
      }
      return endpoints
    },
    getLocalTaskBridge: () => input.platform?.() as unknown as MeshLocalTaskBridge | undefined,
    ...(getLocalChannelBridge ? { getLocalChannelBridge } : {}),
    getFleet: () => input.platform?.()?.getFleet?.(),
    getRealtimeHub: () => input.realtimeHub ?? input.platform?.()?.realtimeHub,
  })
  resolveSelfNodeId = () => meshService.getSelfNodeIdSync()
  const readSharedSession = input.platform
    ? async (target: { readonly providerId: string; readonly remoteSessionId: string }) => {
      const platform = input.platform?.()
      if (!platform) {
        return {
          ok: false as const,
          error: { code: 'adapter-unavailable' as const, message: 'Platform session reader unavailable' },
        }
      }
      return await platform.readTask({ session: target })
    }
    : undefined
  const manager = await startServiceManager({
    ...input,
    meshService,
    ...(readSharedSession ? { readSharedSession } : {}),
    ...(localHistory ? { localHistory } : {}),
  })
  activeOrigin = manager.origin
  activePublicOrigin = manager.publicListenerOrigin
  const unsubscribeFleetReady = input.platform?.()?.subscribeFleetReady?.(async fleet => {
    await meshService.syncFleetProviders(fleet)
  })
  await meshService.start().catch(() => undefined)
  const existingFleet = input.platform?.()?.getFleet?.()
  if (existingFleet) {
    await meshService.syncFleetProviders(existingFleet).catch(() => undefined)
  }
  return {
    ...manager,
    meshService,
    async close() {
      unsubscribeFleetReady?.()
      try {
        await meshService.close()
      } finally {
        await manager.close()
      }
    },
  }
}

export function ownerWebStatus(enabled: boolean, unavailable: boolean, manager: unknown) {
  return !enabled
    ? 'disabled' as const
    : unavailable || manager === undefined
    ? 'unavailable' as const
    : 'ready' as const
}

export async function closeRendererBootstrapStrict(
  bootstrap: { close(): Promise<boolean> } | undefined,
): Promise<void> {
  if (!bootstrap) return
  if (!await bootstrap.close()) throw new Error('renderer-bootstrap-retirement-unconfirmed')
}

export async function runOwnerCloseSteps(
  steps: readonly (() => unknown)[],
  initialFailure: unknown,
): Promise<unknown> {
  let failure = initialFailure
  for (const close of steps) {
    try {
      await close()
    } catch (error) {
      failure ??= error ?? new Error('service cleanup failed')
    }
  }
  return failure
}

export async function finalizeOwnerCleanup(input: {
  readonly supervisor: Awaited<ReturnType<typeof createSupervisorRuntime>>
  readonly serviceReady: boolean
  readonly failure: unknown
  readonly formatFailure: (error: unknown) => string
  readonly onFailure: (error: unknown) => void
}): Promise<unknown> {
  let { failure } = input
  let cleanupRecorded = false
  if (input.serviceReady) {
    try {
      cleanupRecorded = await input.supervisor.markServiceCleanup(
        failure === undefined ? { ok: true } : { ok: false, failure: input.formatFailure(failure) },
      )
    } catch (error) {
      failure ??= error ?? new Error('service cleanup receipt unavailable')
    }
    if (!cleanupRecorded) failure ??= new Error('service cleanup receipt unavailable')
  }
  if (failure !== undefined) {
    input.onFailure(failure)
    if (!cleanupRecorded) await input.supervisor.markFailed(input.formatFailure(failure)).catch(() => undefined)
  }
  await input.supervisor.close()
  return failure
}
