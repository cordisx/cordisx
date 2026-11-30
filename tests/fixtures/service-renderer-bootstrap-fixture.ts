import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { SIMULATOR_CHANNEL_SERVICE_CONFIG } from '../../packages/channel-runtime/src/simulator.js'
import { ServiceRendererBootstrap } from '../../packages/cli/src/cli/service-renderer-bootstrap.js'
import type { InstalledChannelOwner } from '../../packages/cli/src/cli/service-renderer-installed-channel.js'
import type { ServiceChannelLifecycle } from '../../packages/cli/src/launcher/service-channel-lifecycle.js'
import type { OwnerAdapterSessions } from '../../packages/cli/src/cli/owner-adapter-sessions.js'
import type { DesktopManagerConfigProjection } from '../../packages/cli/src/cli/desktop-manager-config-projection.js'
import { createConfiguredChannelOwner } from '../../packages/cli/src/cli/configured-channel-owner.js'
import { createManagerRendererServiceConfigChannel } from '../../packages/cli/src/cli/manager-renderer-service-config.js'
import { createManagerRendererChannelControl } from '../../packages/cli/src/cli/manager-renderer-channel-control.js'
import { createManagerRendererChannelCredentials } from '../../packages/cli/src/cli/manager-renderer-channel-credentials.js'
import { createManagerRendererManagementChannel } from '../../packages/cli/src/cli/manager-renderer-management.js'
import { ManagerPermissionProofAuthority } from '../../packages/cli/src/cli/manager-permission-proof-authority.js'
import { PermissionDecisionJournal } from '../../packages/cli/src/cli/permission-decision-journal.js'
import { createServiceRendererLifecycleReview } from '../../packages/cli/src/cli/service-renderer-lifecycle-review.js'
import { createServiceOwnerLifecyclePolicy } from '../../packages/cli/src/cli/service-owner-lifecycle-policy.js'
import { ServiceOwnerPermissionConsumers } from '../../packages/cli/src/cli/service-owner-permission-consumers.js'
import { fenceServiceOwnerOrigin } from '../../packages/cli/src/cli/manager-origin-fence.js'
import { openPluginManagementService } from '../../packages/cli/src/management/service.js'
import { channelConfigurationApi } from '../../packages/cli/src/cli/renderer-channel-composition.js'
import { ReadonlyChannelRendererBridge } from '../../packages/cli/src/cli/readonly-channel-renderer-bridge.js'
import { ServiceRendererParticipants } from '../../packages/cli/src/cli/service-renderer-participant.js'
import { createServiceRendererProjector } from '../../packages/cli/src/cli/service-renderer-projection.js'
import {
  type ManagerRendererChannel,
  type ManagerRendererChannelContext,
  ManagerRendererSessions,
} from '../../packages/cli/src/cli/manager-renderer-sessions.js'
import { createProductionManagedServiceLifecycle } from '../../packages/cli/src/cli/production-managed-services.js'
import { createManagerManagedServiceUIBridge } from '../../packages/cli/src/cli/manager-managed-service-ui.js'
import {
  includeClientLifecycleFence,
  reserveServiceOwnerLifecycle,
} from '../../packages/cli/src/cli/service-owner-lifecycle-fence.js'
import {
  detachedChannelSwitchEligible,
  requiresManagerLifecycleQuiescence,
  reserveQuiescedManagerLifecycle,
} from '../../packages/cli/src/cli/service-owner-lifecycle-quiescence.js'
import {
  isServiceOwnedPluginOperation,
  ServicePluginOperations,
} from '../../packages/cli/src/cli/service-plugin-operations.js'
import { fenceManagerConsumers } from '../../packages/cli/src/cli/manager-consumer-fence.js'
import { ServiceOwnerLifecycleRuntime } from '../../packages/cli/src/cli/service-owner-lifecycle-runtime.js'
import {
  createDefaultHomeConfig,
  type HomeConfigProfile,
  updateHomeConfigAtomic,
} from '../../packages/cli/src/config/home-config.js'
import { createLocalChannelService } from '../../packages/cli/src/launcher/channel-service.js'
import { loadConfig } from '../../packages/cli/src/launcher/config.js'
import { PluginActivationStore } from '../../packages/cli/src/launcher/plugin-activation.js'
import { PluginLifecycleCoordinator } from '../../packages/cli/src/launcher/plugin-lifecycle.js'
import { ManagerChannelCredentials } from '../../packages/cli/src/launcher/manager-channel-credentials.js'
import { LauncherSecretStore } from '../../packages/cli/src/launcher/secret-store.js'
import {
  loadServicePermissionPolicies,
  persistPermissionPolicies,
} from '../../packages/cli/src/launcher/permission-rpc.js'
import {
  type PluginGenerationGraphLease,
  startPluginGenerationArtifactServer,
} from '../../packages/cli/src/launcher/plugin-generation-artifact-server.js'
import { removeStagedPluginPackage } from '../../packages/cli/src/launcher/plugin-package.js'
import { attachmentHomeDigest } from '../../packages/cli/src/launcher/renderer-lifecycle-peer.js'
import { ServiceRendererLifecycle } from '../../packages/cli/src/launcher/service-renderer-lifecycle.js'
import { decision, localPackage, localPackageV4, request } from '../suites/plugin-lifecycle.fixtures.js'
import { allowedDecisionV2 } from '../../packages/cli/src/launcher/plugin-lifecycle-model.js'
import { CORDISX_PLUGIN_LIFECYCLE_OPERATION_SCHEMA_V1 } from '../../packages/cli/src/plugin-lifecycle-contracts.js'
import { stageServiceModePlugin } from './service-mode-plugin.js'
import { exactDomPermissionPolicies } from '../helpers/dom-permission.js'
import { CORDISX_PERMISSION_POLICY_SCHEMA_V2 } from '../../packages/cli/src/permission-contracts.js'

const secret = () => randomBytes(32).toString('hex')
function defer<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => resolve = done)
  return { promise, resolve }
}

export async function fixture(
  options: {
    delayLease?: boolean
    managedBackend?: boolean
    managedUiVersion?: 14 | 15 | 16
    secondManagedService?: boolean
    managedWithoutStartup?: boolean
    managedChannelExact?: boolean
    managedUiSource?: string
    managedUiGrant?: boolean
    managedStartupConfig?: HomeConfigProfile['managedServiceStartupConfig']
    protectProfileInputs?: boolean
    writeDispatch?: (context: ManagerRendererChannelContext, payload: unknown) => Promise<unknown>
    readDispatch?: (context: ManagerRendererChannelContext) => Promise<unknown>
    extraChannels?: () => readonly (readonly [string, ManagerRendererChannel])[]
    channelArchive?: string
    channelUiGrant?: boolean
    channelGrantOtherSource?: boolean
    channelOwnerMismatch?: boolean
    channelServiceConfig?: boolean
    channelControls?: boolean
    channelReconnect?: boolean
    channelCredentials?: boolean
    channelCredentialValidate?: () => Promise<void>
    channelCredentialDiscoverTenant?: () => Promise<string>
    channelPendingCredential?: boolean
    channelCredentialCleanupFails?: boolean
    channelCredentialCommitUnknown?: boolean
    channelCredentialResolveUnknown?: boolean
    permissionProof?: ConstructorParameters<typeof ServiceRendererBootstrap>[0]['permissionProof']
    channelPermissionPolicy?: boolean
    configuredPluginPermissionPolicy?: boolean
    optionalModelsPlugin?: boolean
    initialModelPolicy?: 'allow-persistent' | 'deny-persistent'
    installedPermissionPolicy?: boolean
    browserManagement?: boolean
    detachedOperations?: boolean
    coordinateLifecycle?: boolean
    dynamicManagedServiceUI?: boolean
    onProjectionError?: (error: unknown) => void
    quiesceUnsupportedForNative?: boolean
    projectPluginConfig?: Pick<DesktopManagerConfigProjection, 'project' | 'clear'>
    selectedConfiguredPlugins?: ConstructorParameters<typeof ServiceRendererBootstrap>[0]['selectedConfiguredPlugins']
    nativeSessions?: () => OwnerAdapterSessions | undefined
    channelLifecycle?: () => ServiceChannelLifecycle | undefined
    installedChannel?: (input: {
      homeDir: string
      profileId: string
      generation: string
      store: PluginActivationStore
    }) => Promise<InstalledChannelOwner>
  } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cx-service-bootstrap-'))
  const homeDir = path.join(root, 'home')
  const configPath = path.join(homeDir, 'config.json')
  await mkdir(homeDir, { recursive: true, mode: 0o700 })
  await writeFile(configPath, JSON.stringify(createDefaultHomeConfig()))
  const profileId = 'default'
  const generation = 'fixture-owner'
  if (options.optionalModelsPlugin) {
    const offlineGeneration = 'fixture-setup'
    const setup = new PluginLifecycleCoordinator({
      homeDir,
      profileId,
      runtimeGeneration: offlineGeneration,
      permissionPolicies: [],
      runtime: { async stage() {}, async commit() {}, async abort() {}, async reload() {} },
    })
    const active = await setup.store.bindRuntimeGeneration()
    const scope = { profileId, runtimeGeneration: offlineGeneration, expectedRevision: active.revision }
    const planned = await setup.handle({
      $schema: CORDISX_PLUGIN_LIFECYCLE_OPERATION_SCHEMA_V1,
      schemaVersion: 1,
      requestId: crypto.randomUUID(),
      ...scope,
      operation: { kind: 'inspect-local', sourceDirectory: await localPackageV4(root, true) },
    })
    if (!planned.candidateId) throw new Error('fixture model plugin planning failed')
    const plan = await setup.permissionReviewPlanV2({
      ...scope,
      requestId: crypto.randomUUID(),
      target: { kind: 'candidate', candidateId: planned.candidateId },
    })
    if (!plan) throw new Error('fixture model plugin review failed')
    const applied = await setup.applyPermissionReviewV2({
      ...scope,
      requestId: crypto.randomUUID(),
      decision: allowedDecisionV2(plan),
    })
    if (applied.outcome !== 'applied') throw new Error('fixture model plugin activation failed')
    if (options.initialModelPolicy) {
      const model = plan.declarations.find(item => item.capability === 'models.read')
      if (!model) throw new Error('fixture model permission is missing')
      await persistPermissionPolicies({ configPath }, [{
        $schema: CORDISX_PERMISSION_POLICY_SCHEMA_V2,
        schemaVersion: 2,
        key: {
          profileId,
          identity: plan.identity,
          capability: model.capability,
          scope: model.scope,
          securityFingerprint: model.securityFingerprint,
        },
        policy: options.initialModelPolicy,
      }])
    }
  }
  let configuredChannel: {
    plugin: Awaited<ReturnType<typeof loadConfig>>['plugins'][number]
    service: ReturnType<typeof createLocalChannelService>
    configuration: unknown
  } | undefined
  if (options.channelArchive) {
    const configuration = {
      contract: 'cordisx.channel-service-config/v3',
      schemaVersion: 3,
      connections: [
        ...SIMULATOR_CHANNEL_SERVICE_CONFIG.connections,
        ...(options.channelCredentials
          ? [{
            ref: { adapterId: 'feishu', accountId: 'cli_fixture', tenantId: 'fixture-tenant' },
            adapterKind: 'feishu',
            enabled: false,
            transport: { mode: 'websocket' },
            secretRef: 'host-secret:channel/fixture-private-reference',
          }]
          : []),
      ],
      pendingConnections: [{
        account: { adapterId: 'feishu', accountId: 'cli_pending' },
        adapterKind: 'feishu',
        secretRef: options.channelPendingCredential
          ? 'keychain:cordisx/channel/default/pending-fixture'
          : 'host-secret:channel/fixture-private-reference',
        displayName: 'Pending',
      }],
    }
    await writeFile(
      configPath,
      JSON.stringify({
        ...createDefaultHomeConfig(),
        plugins: [{
          id: 'channel',
          entry: options.channelArchive,
          services: {
            runtime: { profiles: { [profileId]: { revision: 1, lastGoodRevision: 1, config: configuration } } },
          },
        }],
      }),
    )
    const plugin = (await loadConfig(configPath, { profileId, projectRoot: homeDir })).plugins[0]!
    if (!plugin.source) throw new Error('configured Channel source is missing')
    const service = createLocalChannelService({
      artifactDirectory: path.dirname(plugin.entry),
      ...(plugin.configuredServiceEntry === undefined ? {} : { runtimeEntry: plugin.configuredServiceEntry }),
      dataDir: path.join(root, 'channel-runtime'),
      source: plugin.source,
      environment: {},
    })
    await service.start(configuration)
    configuredChannel = { plugin, service, configuration }
    if (options.channelUiGrant) {
      const policies = exactDomPermissionPolicies(profileId, [{
        id: 'channel',
        entry: plugin.entry,
        pointIds: ['manager.settings.navigation-items', 'manager.content'],
      }]).map(policy => ({
        ...policy,
        key: {
          ...policy.key,
          identity: {
            ...policy.key.identity,
            source: options.channelGrantOtherSource ? 'https://example.test/unrelated-source' : plugin.source!,
          },
        },
      }))
      await persistPermissionPolicies({ configPath }, policies)
    }
  }
  if (options.managedBackend || options.managedUiVersion) {
    const managedSource = options.managedUiSource ?? 'https://example.test/fixtures'
    await stageServiceModePlugin(
      root,
      homeDir,
      profileId,
      true,
      managedSource,
      `export const inject = ['managedServices'];
       export async function apply(ctx) {
         const result = await ctx.managedServices.get({ serviceId: 'gateway' });
         globalThis.__fixtureManagedStatus = result.status;
         if (result.status === 'available') globalThis.__fixtureManagedSnapshot = (await result.service.snapshot()).status;
       }`,
      options.managedUiVersion === undefined ? {} : {
        version: options.managedUiVersion,
        withoutStartup: options.managedWithoutStartup,
        channelExact: options.managedChannelExact,
        nodeConfig: options.managedStartupConfig !== undefined,
        uiPoints: ['manager.settings.navigation-items', 'manager.content', 'workspace.toolbar.items'],
      },
    )
    if (options.managedUiGrant) {
      const policies = exactDomPermissionPolicies(profileId, [{
        id: 'fixture-service',
        entry: '/fixture/entry.js',
        pointIds: ['manager.settings.navigation-items', 'manager.content', 'workspace.toolbar.items'],
      }]).map(policy => ({
        ...policy,
        key: { ...policy.key, identity: { ...policy.key.identity, source: managedSource } },
      }))
      await persistPermissionPolicies({ configPath }, policies)
    }
  }
  if (options.secondManagedService) {
    await stageServiceModePlugin(
      root,
      homeDir,
      profileId,
      true,
      'https://example.test/second-fixture',
      'export function apply() {}',
      { version: 15, pluginId: 'fixture-service-2' },
    )
  }
  if (options.managedStartupConfig) {
    await updateHomeConfigAtomic(current => ({
      ...current,
      apps: {
        ...current.apps,
        codex: {
          ...current.apps.codex!,
          profiles: {
            ...current.apps.codex!.profiles,
            [profileId]: {
              ...current.apps.codex!.profiles[profileId]!,
              managedServiceStartupConfig: options.managedStartupConfig,
            },
          },
        },
      },
    }), configPath)
  }
  const scope = { homeDigest: attachmentHomeDigest(homeDir), ownerAppId: 'codex', profileId, generation }
  const participants = new ServiceRendererParticipants(scope)
  let bootstrap!: ServiceRendererBootstrap
  let sessions!: ManagerRendererSessions
  let managedUI!: ReturnType<typeof createManagerManagedServiceUIBridge>
  const leaseReady = defer<PluginGenerationGraphLease>()
  const releaseLease = defer<void>()
  const projectMutation = createServiceRendererProjector({
    homeDir,
    profileId,
    generation,
    isLive: identity => participants.isLive(identity) || options.nativeSessions?.()?.isLive(identity) === true,
    canMutate: identity => participants.canMutate(identity) || options.nativeSessions?.()?.isLive(identity) === true,
    isNativeAdapter: identity => options.nativeSessions?.()?.isLive(identity) === true,
    allowNativeChannelToggle: mutation => options.channelLifecycle?.()?.canSwitch(mutation) === true,
    ...(options.dynamicManagedServiceUI
      ? {
        projectManagedServiceUI: async (mutation, identity, owners) =>
          await managedUI.projectTransition(mutation, identity.rendererId, owners),
      }
      : {}),
    canProjectIdentity: identity => bootstrap?.canProjectLifecycle(identity) === true,
    projectIdentity: async (mutation, identity, stage) => {
      if (!bootstrap) throw new Error('renderer-projection-session-unavailable')
      return await bootstrap.projectLifecycleMutation(mutation, identity, stage)
    },
  })
  const lifecycle = new ServiceRendererLifecycle({
    scope,
    isNativeAdapter: identity => options.nativeSessions?.()?.isLive(identity) === true,
    projectMutation: async (mutation, identity) => {
      try {
        return await projectMutation(mutation, identity)
      } catch (error) {
        options.onProjectionError?.(error)
        throw error
      }
    },
    async createArtifactServer() {
      const server = await startPluginGenerationArtifactServer()
      return {
        origin: server.origin,
        close: async () => await server.close(),
        requestTrace: () => server.requestTrace(),
        async lease(...args) {
          const lease = await server.lease(...args)
          if (options.delayLease) {
            leaseReady.resolve(lease)
            await releaseLease.promise
          }
          return lease
        },
      }
    },
  })
  participants.bind(lifecycle)
  const channelBridge = configuredChannel === undefined ? undefined : new ReadonlyChannelRendererBridge({
    profileId,
    generation,
    isCurrent: context => {
      const peer = participants.peer(context.rendererId)
      return peer !== undefined && !peer.closed
    },
  })
  const store = new PluginActivationStore(homeDir, profileId, generation)
  const installedChannel = await options.installedChannel?.({ homeDir, profileId, generation, store })
  const managed = createProductionManagedServiceLifecycle({
    runtime: lifecycle,
    homeDir,
    profileId,
    generation,
    environment: { PATH: process.env.PATH, HOME: root },
    store,
    startupConfig: options.managedStartupConfig,
    dryRun: false,
    requireOwnedProcess: true,
  })
  const coordinatedRuntime = options.coordinateLifecycle
    ? new ServiceOwnerLifecycleRuntime({
      runtime: managed,
      reserve: mutation => {
        if (options.quiesceUnsupportedForNative && options.nativeSessions?.()) {
          return (async () => {
            const native = await options.nativeSessions!()!.reserveForLifecycle()
            try {
              if (!sessions?.hasLiveRenderers()) return includeClientLifecycleFence(native)
              if (
                ('originRendererId' in native || isServiceOwnedPluginOperation())
                && await requiresManagerLifecycleQuiescence(
                  homeDir,
                  mutation,
                  value => options.channelLifecycle?.()?.canSwitch(value) === true,
                )
              ) {
                const web = await reserveQuiescedManagerLifecycle({
                  quiesce: async () => await fenceManagerConsumers({ sessions, participants }),
                  managedUI,
                  ...(options.dynamicManagedServiceUI ? { mutation } : {}),
                })
                return includeClientLifecycleFence(native, web)
              }
              const web = await reserveServiceOwnerLifecycle({
                mutation,
                management: {
                  hasLive: () => sessions.hasLiveRenderers(),
                  admitted: peer => sessions.hasAdmittedPeer(peer),
                  reserveWrites: async () => await sessions.suspendMutationsForLifecycle(),
                },
                bootstrap,
                managedUI,
                lifecycle,
                participants,
                dynamicServiceUI: options.dynamicManagedServiceUI === true,
              })
              return includeClientLifecycleFence(native, web)
            } catch (error) {
              if (!native.release()) native.fence()
              throw error
            }
          })()
        }
        if (!sessions?.hasLiveRenderers()) return undefined
        return reserveServiceOwnerLifecycle({
          mutation,
          management: {
            hasLive: () => sessions.hasLiveRenderers(),
            admitted: peer => sessions.hasAdmittedPeer(peer),
            reserveWrites: async () => await sessions.suspendMutationsForLifecycle(),
          },
          bootstrap,
          managedUI,
          lifecycle,
          participants,
          dynamicServiceUI: options.dynamicManagedServiceUI === true,
        })
      },
    })
    : managed
  const coordinator = new PluginLifecycleCoordinator({
    homeDir,
    profileId,
    runtimeGeneration: generation,
    permissionPolicies: [],
    ...(options.detachedOperations
      ? { loadPermissionPolicies: async () => await loadServicePermissionPolicies(configPath, profileId) }
      : {}),
    runtime: coordinatedRuntime,
    headless: true,
    reservedPluginIds: configuredChannel === undefined ? [] : [configuredChannel.plugin.id],
  })
  await coordinator.recover()
  lifecycle.initialize(await store.bindRuntimeGeneration())
  const startup = await managed.initialize(await store.loadActive())
  await Promise.all([startup.coreReady, startup.adopted])
  await vi.waitFor(() => expect(managed.readManagedServiceUIFence()).toEqual(expect.any(Number)))
  managedUI = createManagerManagedServiceUIBridge({
    profileId,
    runtimeGeneration: generation,
    ownerGeneration: generation,
    ownerCurrent: () => true,
    readLifecycleFence: () => managed.readManagedServiceUIFence(),
    runtime: managed,
  })
  bootstrap = new ServiceRendererBootstrap({
    homeDir,
    configPath,
    appId: 'codex',
    profileId,
    generation,
    ownerStartupConfig: options.managedStartupConfig,
    lifecycle,
    participants,
    store,
    managedServiceUI: managedUI,
    dynamicManagedServiceUI: options.dynamicManagedServiceUI === true,
    protectProfileInputs: options.protectProfileInputs === true,
    ...(installedChannel === undefined ? {} : {
      installedChannelOwner: () => ({
        ...installedChannel,
        plugin: options.channelLifecycle?.()?.currentPlugin() ?? installedChannel.plugin,
      }),
      ...(options.detachedOperations
        ? { detachedChannelSwitch: active => detachedChannelSwitchEligible(active, options.channelLifecycle?.()) }
        : {}),
    }),
    ...(options.selectedConfiguredPlugins === undefined
      ? {}
      : { selectedConfiguredPlugins: options.selectedConfiguredPlugins }),
    ...(options.projectPluginConfig === undefined ? {} : { projectPluginConfig: options.projectPluginConfig }),
    ...(options.browserManagement && options.coordinateLifecycle
      ? {
        restrictedManagement: {
          available: () => management?.discardExecutionPlan !== undefined,
          discardPlan: (token: string) => {
            if (!management?.discardExecutionPlan) throw new Error('fixture plan cleanup unavailable')
            management.discardExecutionPlan(token)
          },
        },
      }
      : {}),
    experimentalChannelServiceConfig: options.channelServiceConfig === true,
    experimentalChannelControl: options.channelServiceConfig === true && options.channelControls === true,
    experimentalChannelReconnect: options.channelServiceConfig === true && options.channelReconnect === true,
    experimentalChannelCredentials: options.channelCredentials === true,
    experimentalConfiguredPermissionPolicy: options.channelPermissionPolicy === true,
    experimentalConfiguredPluginPermissionPolicy: options.configuredPluginPermissionPolicy === true,
    experimentalInstalledPermissionPolicy: options.installedPermissionPolicy === true,
    ...(options.permissionProof === undefined ? {} : { permissionProof: options.permissionProof }),
    ...(configuredChannel === undefined ? {} : {
      experimentalConfiguredChannel: {
        plugin: options.channelOwnerMismatch
          ? { ...configuredChannel.plugin, source: 'https://example.test/unrelated-owner' }
          : configuredChannel.plugin,
        service: configuredChannel.service,
        bridge: channelBridge!,
      },
    }),
  })
  const gateway = { pid: process.pid, processStartedAt: 'fixture', instanceToken: secret() }
  const configuredOwner = configuredChannel === undefined ? undefined : createConfiguredChannelOwner({
    homeDir,
    configPath,
    profileId,
    plugin: configuredChannel.plugin,
    service: configuredChannel.service,
    ownerCurrent: () => true,
  })
  const serviceConfigChannel = options.channelServiceConfig && configuredChannel && configuredOwner
    ? createManagerRendererServiceConfigChannel({
      profileId,
      generation,
      configPath,
      plugin: configuredChannel.plugin,
      service: configuredChannel.service,
      authority: configuredOwner,
      bootstrap,
      participants,
      lifecycle,
      sessions: () => sessions,
    })
    : undefined
  const channelActions = options.channelControls && channelBridge && configuredChannel && configuredOwner
    ? createManagerRendererChannelControl({
      readOnly: channelBridge.channel,
      allowReconnect: options.channelReconnect === true,
      profileId,
      generation,
      configPath,
      plugin: configuredChannel.plugin,
      service: configuredChannel.service,
      authority: configuredOwner,
      bootstrap,
      participants,
      lifecycle,
      sessions: () => sessions,
    })
    : channelBridge?.channel
  const credentialValues = new Map<string, string>()
  if (options.channelPendingCredential) {
    credentialValues.set('cordisx/channel/default/pending-fixture', 'synthetic-pending-secret')
  }
  let credentialCleanupFails = options.channelCredentialCleanupFails === true
  let credentialCommitUnknown = options.channelCredentialCommitUnknown === true
  const credentialBackend = {
    read: async (service: string, account: string) => credentialValues.get(`${service}/${account}`)!,
    upsert: async (service: string, account: string, value: string) => {
      credentialValues.set(`${service}/${account}`, value)
    },
    remove: async (service: string, account: string) => {
      if (credentialCleanupFails) throw new Error('synthetic cleanup failure')
      credentialValues.delete(`${service}/${account}`)
    },
    status: async () => 'set' as const,
  }
  const credentialStore = new LauncherSecretStore({
    platform: 'darwin',
    backend: credentialBackend,
    ...(options.channelPendingCredential ? { silentReadBackend: credentialBackend } : {}),
  })
  const credentialManager = options.channelCredentials && configuredChannel && configuredOwner
    ? new ManagerChannelCredentials({
      profileId,
      runtimeGeneration: generation,
      generation: () => configuredChannel!.service.generation(),
      withOwner: async action => await configuredOwner.withOwner(action),
      openService: expectedServiceGeneration =>
        channelConfigurationApi({
          token: secret(),
          profileId,
          generation,
          configPath,
          plugin: configuredChannel!.plugin,
          service: configuredChannel!.service,
          persistence: configuredOwner.persistence,
          expectedServiceGeneration,
        }),
      store: credentialStore,
      validateCredentials: options.channelCredentialValidate ?? (async () => {}),
      ...(options.channelCredentialDiscoverTenant === undefined
        ? {}
        : { discoverTenant: options.channelCredentialDiscoverTenant }),
    })
    : undefined
  const credentialsChannel = credentialManager && configuredChannel && configuredOwner
    ? createManagerRendererChannelCredentials({
      profileId,
      generation,
      configPath,
      plugin: configuredChannel.plugin,
      service: configuredChannel.service,
      authority: configuredOwner,
      bootstrap,
      participants,
      lifecycle,
      sessions: () => sessions,
      handle: async operation => {
        const result = await credentialManager.handle(operation)
        if (
          (credentialCommitUnknown && operation.action === 'commit'
            || options.channelCredentialResolveUnknown && operation.action === 'resolve-tenant')
          && result !== null && typeof result === 'object' && 'status' in result && result.status === 'applied'
        ) return { status: 'unknown', code: 'RESULT_UNKNOWN' }
        return result
      },
    })
    : undefined
  const baseManagement = options.browserManagement
    ? await openPluginManagementService({
      configPath,
      homeDir,
      appId: 'codex',
      profileId,
      watch: false,
      lifecycle: { coordinator, runtimeGeneration: generation, mode: 'service' },
    })
    : undefined
  const operations = options.detachedOperations && baseManagement
    ? new ServicePluginOperations({ homeDir, profileId, generation, service: baseManagement })
    : undefined
  const management = operations && baseManagement
    ? {
      ...baseManagement,
      submitPluginOperation: async (input: Parameters<ServicePluginOperations['submit']>[0], source: 'web' | 'cli') =>
        await operations.submit(input, source),
      queryPluginOperation: async (operationId: string) => await operations.query(operationId),
      queryPluginOperationReview: async (operationId: string) => await operations.queryReview(operationId),
    }
    : baseManagement
  const review = operations && management && options.permissionProof instanceof ManagerPermissionProofAuthority
    ? createServiceRendererLifecycleReview({
      homeDir,
      profileId,
      generation,
      coordinator,
      bootstrap,
      service: management,
      journal: new PermissionDecisionJournal({ homeDir, profileId }),
      proof: options.permissionProof,
      detachedOperations: operations,
      commitDetachedPolicy: async (requestId, policy) => {
        const loadPolicies = async () => await loadServicePermissionPolicies(configPath, profileId)
        const adapter = options.nativeSessions?.()
        const consumers = new ServiceOwnerPermissionConsumers({
          profileId,
          generation,
          participants,
          lifecycle,
          ownerCurrent: () => true,
          loadPolicies,
          ...(adapter ? { nativeAdapters: adapter } : {}),
        })
        try {
          await createServiceOwnerLifecyclePolicy({
            homeDir,
            configPath,
            profileId,
            generation,
            signal: new AbortController().signal,
            ownerCurrent: () => true,
            lifecycle,
            bootstrap,
            consumers,
            loadPolicies,
            fence: async () =>
              await fenceServiceOwnerOrigin({
                sessions,
                participants,
                lifecycle,
                ...(adapter ? { reserveAdditionalPeers: async () => await adapter.reserveForLifecycle() } : {}),
              }),
          })(requestId, policy)
        } finally {
          consumers.close()
        }
      },
    })
    : undefined
  sessions = new ManagerRendererSessions({
    profileId,
    ownerGeneration: generation,
    ownerCurrent: () => true,
    authenticateGateway: async value => value.instanceToken === gateway.instanceToken,
    writeLifetimes: bootstrap.writeLifetimes,
    readLifetimes: bootstrap.readLifetimes,
    ...(options.protectProfileInputs
      ? {
        waitForRetirement: async (rendererId: string) => {
          const results = await Promise.all([
            bootstrap.waitForRetirement(rendererId),
            credentialsChannel?.waitForRetirement(rendererId) ?? Promise.resolve(true),
          ])
          return results.every(Boolean)
        },
      }
      : {}),
    participant: participants.participant,
    channels: new Map([
      ...(management === undefined
        ? []
        : [['plugin-management', createManagerRendererManagementChannel(management, bootstrap, review)] as const]),
      ['manager-bootstrap', bootstrap.channel()],
      ['managed-service-ui', managedUI.channel],
      ...(options.extraChannels?.() ?? []),
      ...(channelActions === undefined ? [] : [['channel-actions', channelActions] as const]),
      ...(serviceConfigChannel === undefined ? [] : [['service-config', serviceConfigChannel] as const]),
      ...(credentialsChannel === undefined ? [] : [['channel-credentials', credentialsChannel.channel] as const]),
      ...(options.writeDispatch === undefined ? [] : [
        [
          'fixture-write',
          {
            prepare: (payload: unknown, context: ManagerRendererChannelContext) => ({
              mode: 'write' as const,
              dispatch: async () => await options.writeDispatch!(context, payload),
            }),
          },
        ] as const,
      ]),
      ...(options.readDispatch === undefined ? [] : [
        ['fixture-read', {
          prepare: (_payload: unknown, context: ManagerRendererChannelContext) => ({
            mode: 'read' as const,
            dispatch: async () => await options.readDispatch!(context),
          }),
        }] as const,
      ]),
    ]),
  })
  const browserSessionId = secret()
  const handle = (await sessions.open(gateway, browserSessionId))!
  const invocation = { gateway, browserSessionId, handle }
  async function call(payload: unknown) {
    return await sessions.call(invocation, 'manager-bootstrap', payload)
  }
  async function install(
    id: string,
    revision = 0,
    requiredCapability = false,
    code?: string,
    dependencies?: readonly { id: string; version: string }[],
    canonicalSource?: string,
  ) {
    const sourceDirectory = await localPackage({ root, id, requiredCapability, code, dependencies, canonicalSource })
    const plan = await coordinator.handle({
      ...request({ kind: 'inspect-local', sourceDirectory }, revision, generation),
      profileId,
    })
    expect(plan, JSON.stringify(plan)).toMatchObject({ outcome: 'planned', candidateId: expect.any(String) })
    return await coordinator.handle(
      {
        ...request(
          {
            kind: plan.operation === 'update' ? 'update' : 'install',
            candidateId: plan.candidateId!,
            authorizationDecision: decision(plan.authorizationPlan!),
          },
          revision,
          generation,
        ),
        profileId,
      },
    )
  }
  async function installThroughManagement(id: string) {
    if (!management) throw new Error('fixture management is unavailable')
    const sourceDirectory = await localPackage({ root, id })
    const planned = await management.plan({ kind: 'plugin-plan-local', sourceDirectory })
    if (planned.status !== 'planned' || !planned.executionRequest) {
      throw new Error('fixture management planning failed')
    }
    return await management.execute(planned.executionRequest, planned.snapshot.revision)
  }
  return {
    root,
    homeDir,
    configPath,
    profileId,
    generation,
    lifecycle,
    coordinator,
    management,
    bootstrap,
    channelBridge,
    managed,
    managedUI,
    gateway,
    participants,
    sessions,
    invocation,
    handle,
    call,
    install,
    installThroughManagement,
    leaseReady,
    releaseLease,
    configuredChannel,
    installedChannel,
    credentialValues,
    channelCredentialsEnabled: options.channelCredentials === true,
    setCredentialCleanupFailure(value: boolean) {
      credentialCleanupFails = value
    },
    setCredentialCommitUnknown(value: boolean) {
      credentialCommitUnknown = value
    },
    async close(options: { readonly preserveRoot?: boolean } = {}) {
      releaseLease.resolve()
      sessions.dispose()
      await bootstrap.close()
      await credentialManager?.close()
      await operations?.close()
      management?.close()
      channelBridge?.close()
      managedUI.dispose()
      participants.close()
      await lifecycle.close()
      await managed.dispose()
      await configuredChannel?.service.dispose()
      await installedChannel?.service.dispose()
      if (!options.preserveRoot) {
        const digests = await readdir(path.join(homeDir, 'packages', 'sha256')).catch(() => [])
        await Promise.all(digests.map(async digest => await removeStagedPluginPackage(homeDir, `sha256:${digest}`)))
        await rm(root, { recursive: true, force: true })
      }
    },
  }
}
