import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { startHeadlessService } from './headless-service.js'
import { loadHomeConfig } from '../config/home-config.js'
import { loadServicePermissionPolicies } from '../launcher/permission-rpc.js'
import { loadConfig } from '../launcher/config.js'
import type { WebDevelopmentGeneration } from '../launcher/web-development-generation.js'
import { ownerWebDevelopmentSource, prepareOwnerWebDevelopment } from './service-web-development-launch.js'
import { mergeHomeEnvironment } from '../config/home-config-environment.js'
import { diagnostic, diagnosticError, diagnosticId, withDiagnostics } from '../diagnostics/context.js'
import { journalDirectory, SendJournal } from '../diagnostics/send-journal.js'
import { safeDiagnosticMessage } from '../launcher/diagnostic-redaction.js'
import { kernelOperationLockSupported } from '../launcher/kernel-operation-lock.js'
import { acquireProfileRuntimeOwner } from '../launcher/profile-runtime-owner.js'
import { PluginActivationStore } from '../launcher/plugin-activation.js'
import { PluginLifecycleCoordinator } from '../launcher/plugin-lifecycle.js'
import {
  type CoordinatorOptions,
  ModelApiLifecycleUnavailable,
  TerminalLifecycleUnavailable,
} from '../launcher/plugin-lifecycle-model.js'
import { ManagedCatalogComposition } from '../launcher/model-catalog/managed-catalog-composition.js'
import { resolveOwningPackageVersion } from '../launcher/package-version.js'
import { ServiceRendererLifecycle } from '../launcher/service-renderer-lifecycle.js'
import { attachmentHomeDigest, attachmentRecord } from '../launcher/renderer-lifecycle-peer.js'
import {
  handlePluginLifecycleBindingRequest,
  parsePluginLifecycleBindingRequest,
} from '../launcher/plugin-lifecycle-rpc.js'
import { handlePluginManagementRpcRequest, parsePluginManagementRpcRequest } from '../launcher/management-rpc.js'
import { ServiceRendererParticipants } from './service-renderer-participant.js'
import { createServiceRendererProjector } from './service-renderer-projection.js'
import { ServiceRendererBootstrap } from './service-renderer-bootstrap.js'
import { ReadonlyChannelRendererBridge } from './readonly-channel-renderer-bridge.js'
import { createManagerManagedServiceUIBridge } from './manager-managed-service-ui.js'
import { startServiceModelApi } from '../launcher/service-model-api.js'
import { createServiceRendererPlatformChannels } from './service-renderer-platform-channels.js'
import { createCertifiedWebSigner } from './certified-web-signer.js'
import { nativeMessageScopeCheck } from './owner-adapter-native-message-scope.js'
import { createOwnerAdapterNativeExecution } from './owner-adapter-native-execution.js'
import { createOwnerAdapterNativeSessionEvents } from './owner-adapter-native-session-events.js'
import { createOwnerAdapterPlatformTasks } from './owner-adapter-platform-tasks.js'
import { createServiceTerminalProvider } from '../launcher/service-terminal-provider.js'
import { serviceRuntimeSources } from './service-runtime-sources.js'
import { reserveManagedServiceClients } from '../launcher/managed-service-client-reservation.js'
import { createHeadlessCodexOperations } from '../launcher/headless-codex-operations.js'
import { OfficialPluginProvenanceAuthority } from '../launcher/official-plugin-provenance.js'
import { createProductionManagedServiceLifecycle } from './production-managed-services.js'
import { openProductionPluginManagementComposition } from './production-plugin-management.js'
import { createManagerChannelCredentials } from './manager-channel-credentials-composition.js'
import { startServiceManager } from './manager-supervisor.js'
import * as ownerWeb from './service-owner-web.js'
import { createConfiguredChannelOwner } from './configured-channel-owner.js'
import {
  includeClientLifecycleFence,
  lifecycleAffectedPlugins,
  reserveServiceOwnerLifecycle,
} from './service-owner-lifecycle-fence.js'
import { ServiceOwnerLifecycleRuntime } from './service-owner-lifecycle-runtime.js'
import { OwnerAdapterSessions } from './owner-adapter-sessions.js'
import {
  inspectMarketplaceArtifactPackage,
  parseMarketplaceArtifactBindingRequest,
  previewMarketplaceArtifactPackage,
} from '../launcher/marketplace-artifact.js'
import { createOwnerAdapterDocuments } from './owner-adapter-documents.js'
import { readModelServices } from '../launcher/model-service-store.js'
import { ManagerPermissionProofAuthority } from './manager-permission-proof-authority.js'
import { ServiceOwnerPermissionConsumers } from './service-owner-permission-consumers.js'
import { PermissionDecisionJournal } from './permission-decision-journal.js'
import { createOwnerAdapterPermissionHistory } from './owner-adapter-permission-history.js'
import { OwnerAdapterPermissionProof } from './owner-adapter-permission-proof.js'
import { createOwnerAdapterExecutionDefaults } from './owner-adapter-execution-defaults.js'
import { createOwnerAdapterRuntimeApprovals } from './owner-adapter-runtime-approvals.js'
import { createOwnerAdapterChannelTaskDefaults } from './owner-adapter-channel-task-defaults.js'
import { createOwnerAdapterPermissionPolicy } from './owner-adapter-permission-policy.js'
import { createOwnerAdapterManagedServiceUI, projectOwnerManagedServiceUI } from './owner-adapter-managed-service-ui.js'
import { createOwnerAdapterLifecycleReview } from './owner-adapter-lifecycle-review.js'
import { createOwnerAdapterLifecyclePolicy } from './owner-adapter-lifecycle-policy.js'
import {
  detachedChannelSwitchEligible,
  requiresManagerLifecycleQuiescence,
  reserveQuiescedManagerLifecycle,
} from './service-owner-lifecycle-quiescence.js'
import { ownerAdapterInstalledHistoryIdentity } from './owner-adapter-permission-target.js'
import { ownerAdapterConfiguredHistoryIdentity } from './owner-adapter-configured-history.js'
import { type CordisXCliRuntime, waitForAbort } from './run-support.js'
import { createStartupLifetime } from './startup-lifetime.js'
import { isServiceOwnedPluginOperation } from './service-plugin-operations.js'
import { createServiceOwnerLifecyclePolicy } from './service-owner-lifecycle-policy.js'
import { attachServiceOwnerWatchdog, stopEsbuildIfActive } from './service-owner-watchdog.js'
import { createSupervisorRuntime } from './supervisor-runtime.js'

/** Internal child entry. A published supervisor generation is required before opening any services. */
export async function runServiceOwner(runtime: CordisXCliRuntime): Promise<void> {
  const environment = runtime.env ?? process.env
  const homeDir = environment.CORDISX_SUPERVISOR_HOME
  const appId = environment.CORDISX_SUPERVISOR_APP
  const profileId = environment.CORDISX_SUPERVISOR_PROFILE
  if (
    !homeDir || !appId || !profileId || !environment.CORDISX_SUPERVISOR_TOKEN_FILE
    || environment.CORDISX_SUPERVISOR_FINGERPRINT !== 'service'
  ) {
    throw new Error('Use cordisx start --mode service')
  }
  const lifetime = createStartupLifetime(runtime.internalSignal)
  const journal = new SendJournal({
    directory: journalDirectory(homeDir, 'service:' + appId, profileId),
    version: await resolveOwningPackageVersion(import.meta.url, 'cordisx'),
    launchId: environment.CORDISX_DIAGNOSTIC_LAUNCH_ID ?? diagnosticId(),
  })
  try {
    await withDiagnostics(journal, async () => {
      const configPath = path.join(homeDir, 'config.json')
      const supervisor = await createSupervisorRuntime(environment)
      const watchdog = attachServiceOwnerWatchdog(homeDir, () => lifetime.abort())
      const generation = randomUUID()
      const store = new PluginActivationStore(homeDir, profileId, generation)
      let services: ReturnType<typeof createProductionManagedServiceLifecycle> | undefined
      let managed: ManagedCatalogComposition | undefined
      let api: Awaited<ReturnType<typeof startServiceModelApi>> | undefined
      let controlPlane: Awaited<ReturnType<typeof ownerWeb.startOwnerControlPlane>> | undefined
      let management: Awaited<ReturnType<typeof openProductionPluginManagementComposition>> | undefined
      let terminalProvider: ReturnType<typeof createServiceTerminalProvider> | undefined
      let channel: Awaited<ReturnType<typeof startHeadlessService>> | undefined
      let managerChannel: ReturnType<typeof createManagerChannelCredentials> = undefined
      let serviceManager: Awaited<ReturnType<typeof startServiceManager>> | undefined
      let webDevelopmentOwner: WebDevelopmentGeneration | undefined
      let releaseRuntimeOwner: (() => Promise<void>) | undefined
      let certified: OfficialPluginProvenanceAuthority | undefined
      const certifiedPermissionForArtifact: NonNullable<CoordinatorOptions['certifiedPermissionForArtifact']> =
        async artifact => (await certified?.lookupCurrent(artifact).catch(() => undefined))?.projection
      let rendererLifecycle: ServiceRendererLifecycle | undefined
      let rendererParticipants: ServiceRendererParticipants | undefined
      let nativeAdapters: OwnerAdapterSessions | undefined
      let rendererBootstrap: ServiceRendererBootstrap | undefined
      let rendererReadonlyChannel: ReadonlyChannelRendererBridge | undefined
      let rendererManagedServiceUI: ReturnType<typeof createManagerManagedServiceUIBridge> | undefined
      let rendererPermissionProof: ManagerPermissionProofAuthority | undefined
      let rendererPermissionConsumers: ServiceOwnerPermissionConsumers | undefined
      let nativePermissionProof: OwnerAdapterPermissionProof | undefined
      let ownerConfigured: Awaited<ReturnType<typeof loadConfig>> | undefined
      let ownerOpen = true
      let serviceReady = false
      let webUnavailable = false
      let webRetirement: Promise<void> | undefined
      let webRetirementFailure: unknown
      let failure: unknown
      const retireUnavailableWeb = () => {
        webRetirement ??= (async () => {
          try {
            await supervisor.markServiceWebUnavailable()
          } catch (error) {
            diagnostic({ event: 'service-web-status-failed', ...diagnosticError(error) })
          }
          try {
            await serviceManager?.close()
            serviceManager = undefined
          } catch (error) {
            webRetirementFailure ??= error ?? new Error('service web cleanup failed')
            diagnostic({ event: 'service-web-cleanup-failed', ...diagnosticError(error) })
          }
        })()
      }
      const stopServices = () => void services?.dispose().catch(() => undefined)
      lifetime.signal.addEventListener('abort', stopServices, { once: true })
      try {
        lifetime.signal.throwIfAborted()
        const webEnabled = environment.CORDISX_WEB_ENABLED
        if (webEnabled !== undefined && webEnabled !== '0' && webEnabled !== '1') {
          throw new Error('invalid CordisX Web setting')
        }
        releaseRuntimeOwner = await acquireProfileRuntimeOwner(homeDir, profileId)
        const protectProfileInputs = kernelOperationLockSupported()
        const serviceOwnerBundledChannel = protectProfileInputs && releaseRuntimeOwner !== undefined
        const loadPolicies = async () => await loadServicePermissionPolicies(configPath, profileId)
        const decisionJournal = new PermissionDecisionJournal({ homeDir, profileId })
        const permissionHistory = createOwnerAdapterPermissionHistory({
          homeDir,
          profileId,
          journal: decisionJournal,
          loadPolicies,
          reviewIdentity: async (pluginId, context) => {
            if (!rendererLifecycle) return undefined
            const scope = { homeDir, profileId, generation, pluginId, context, lifecycle: rendererLifecycle }
            const target = await ownerAdapterInstalledHistoryIdentity(scope).catch(() => undefined)
            if (target || !ownerConfigured) return target
            return await ownerAdapterConfiguredHistoryIdentity({
              ...scope,
              config: ownerConfigured,
              signal: lifetime.signal,
            }).catch(() => undefined)
          },
        })
        const config = await loadHomeConfig(configPath)
        const rendererScope = { homeDigest: attachmentHomeDigest(homeDir), ownerAppId: appId, profileId, generation }
        rendererParticipants = new ServiceRendererParticipants(rendererScope)
        rendererLifecycle = new ServiceRendererLifecycle({
          scope: rendererScope,
          isNativeAdapter: identity => nativeAdapters?.isLive(identity) === true,
          projectMutation: createServiceRendererProjector({
            homeDir,
            profileId,
            generation,
            isLive: identity => rendererParticipants!.isLive(identity) || nativeAdapters?.isLive(identity) === true,
            canMutate: identity =>
              rendererParticipants!.canMutate(identity) || nativeAdapters?.isLive(identity) === true,
            isNativeAdapter: identity => nativeAdapters?.isLive(identity) === true,
            allowNativeChannelToggle: mutation => channel?.channelLifecycle?.canSwitch(mutation) === true,
            projectManagedServiceUI: async (mutation, identity, owners) => {
              if (!rendererManagedServiceUI) throw new Error('renderer-projection-session-unavailable')
              return await projectOwnerManagedServiceUI(
                rendererManagedServiceUI,
                mutation,
                identity.rendererId,
                owners,
                nativeAdapters?.isLive(identity) === true,
              )
            },
            canProjectIdentity: identity => rendererBootstrap?.canProjectLifecycle(identity) === true,
            projectIdentity: async (mutation, identity, stage) => {
              if (!rendererBootstrap) throw new Error('renderer-projection-session-unavailable')
              return await rendererBootstrap.projectLifecycleMutation(mutation, identity, stage)
            },
          }),
        })
        rendererParticipants.bind(rendererLifecycle)
        services = createProductionManagedServiceLifecycle({
          runtime: rendererLifecycle,
          homeDir,
          profileId,
          generation,
          environment,
          store,
          startupConfig: config.apps[appId]?.profiles[profileId]?.managedServiceStartupConfig,
          managedServiceOptions: config.apps[appId]?.profiles[profileId]?.managedServiceOptions,
          dryRun: false,
          requireOwnedProcess: true,
        })
        const managerConsoleOrigins = await services.browserConsoleLaunch.prepareStandalone(lifetime.signal)
          .catch(() => undefined)
        rendererManagedServiceUI = createManagerManagedServiceUIBridge({
          profileId,
          runtimeGeneration: generation,
          ownerGeneration: generation,
          ownerCurrent: () => ownerOpen && !lifetime.signal.aborted,
          readLifecycleFence: () => services!.readManagedServiceUIFence(),
          allowAuthentication: true,
          allowLogout: true,
          allowAccountReads: true,
          allowAccountToggle: true,
          ...(managerConsoleOrigins === undefined ? {} : { browserConsoleOrigins: managerConsoleOrigins }),
          runtime: services,
        })
        certified = await OfficialPluginProvenanceAuthority.open({ homeDir, configPath, profileId })
          .catch(() => undefined)
        const coordinatorRuntime = new ServiceOwnerLifecycleRuntime({
          runtime: services,
          reserve: mutation => {
            const affected = lifecycleAffectedPlugins(mutation)
            const terminal = terminalProvider?.reserveForLifecycle(affected)
            if (terminalProvider && !terminal) throw new TerminalLifecycleUnavailable()
            const release = (reservation: typeof terminal) => {
              if (!reservation) return
              try {
                if (!reservation.release()) reservation.fence()
              } catch {
                try {
                  reservation.fence()
                } catch { /* Preserve the original admission failure. */ }
              }
            }
            let modelApi: ReturnType<NonNullable<typeof api>['reserveForLifecycle']>
            try {
              modelApi = api?.reserveForLifecycle(affected)
              if (api && !modelApi) throw new ModelApiLifecycleUnavailable()
            } catch (error) {
              release(modelApi)
              release(terminal)
              throw error
            }
            const withAdapters = (adapters?: ReturnType<OwnerAdapterSessions['reserve']>, nativeOrigin = false) => {
              const releaseClients = () => {
                release(adapters)
                release(modelApi)
                release(terminal)
              }
              const withClients = (
                manager?: import('./service-owner-lifecycle-fence.js').ServiceOwnerLifecycleFence,
              ) => {
                let fence = manager
                if (terminal) fence = includeClientLifecycleFence(terminal, fence)
                if (modelApi) fence = includeClientLifecycleFence(modelApi, fence)
                if (adapters) fence = includeClientLifecycleFence(adapters, fence)
                return fence
              }
              const managers = management?.lifecycleParticipants
              if (!managers || !managers.hasLive()) {
                if (!rendererManagedServiceUI?.hasSessions()) return withClients()
                return reserveQuiescedManagerLifecycle({
                  quiesce: async () => ({ isCurrent: () => true, release: () => true, fence: () => {} }),
                  managedUI: rendererManagedServiceUI,
                  mutation,
                }).then(
                  manager => withClients(manager),
                  error => {
                    releaseClients()
                    throw error
                  },
                )
              }
              if (!rendererBootstrap || !rendererManagedServiceUI || !rendererLifecycle || !rendererParticipants) {
                releaseClients()
                throw new Error('manager-lifecycle-fence-unavailable')
              }
              const reserveManagers = async () => {
                if (
                  (nativeOrigin || isServiceOwnedPluginOperation()) && management?.quiesceManagersForLifecycle
                  && await requiresManagerLifecycleQuiescence(
                    homeDir,
                    mutation,
                    value => channel?.channelLifecycle?.canSwitch(value) === true,
                  )
                ) {
                  return await reserveQuiescedManagerLifecycle({
                    quiesce: management.quiesceManagersForLifecycle,
                    managedUI: rendererManagedServiceUI!,
                    mutation,
                  })
                }
                return await reserveServiceOwnerLifecycle({
                  mutation,
                  management: managers,
                  bootstrap: rendererBootstrap!,
                  managedUI: rendererManagedServiceUI!,
                  lifecycle: rendererLifecycle!,
                  participants: rendererParticipants!,
                  dynamicServiceUI: true,
                })
              }
              return reserveManagers().then(
                manager => withClients(manager),
                error => {
                  releaseClients()
                  throw error
                },
              )
            }
            if (management !== undefined && nativeAdapters) {
              return nativeAdapters.reserveForLifecycle().then(
                adapters => withAdapters(adapters, 'originRendererId' in adapters),
                error => {
                  release(modelApi)
                  release(terminal)
                  throw error
                },
              )
            }
            return withAdapters()
          },
        })
        const coordinator = new PluginLifecycleCoordinator({
          homeDir,
          profileId,
          runtimeGeneration: generation,
          runtime: coordinatorRuntime,
          headless: true,
          permissionPolicies: await loadPolicies(),
          loadPermissionPolicies: loadPolicies,
          reservedPluginIds: config.plugins.map(plugin => plugin.id),
          ...(certified === undefined ? {} : { certifiedPermissionForArtifact }),
        })
        await coordinator.recover()
        managed = await ManagedCatalogComposition.open({
          homeDir,
          profileId,
          responsesAvailable: true,
          environment: () => mergeHomeEnvironment(environment, config.environmentVariables),
        }).catch(error => {
          diagnostic({ event: 'service-managed-catalog-unavailable', ...diagnosticError(error) })
          return undefined
        })
        api = await startServiceModelApi({
          homeDir,
          profileId,
          configPath,
          environment,
          activation: services.nativeActivation(),
          ...(managed === undefined ? {} : { managed }),
        })
        const active = await store.bindRuntimeGeneration()
        rendererLifecycle.initialize(active)
        if (appId === 'codex') {
          const adapterLifecycleHandler = { token: randomUUID(), profileId, generation, coordinator }
          const adapterLifecycleReview = createOwnerAdapterLifecycleReview({
            homeDir,
            coordinator,
            journal: decisionJournal,
            runtimeGrants: () => rendererBootstrap?.permissionAccess.runtimeOnceGrants,
            loadPolicies,
            commitPolicy: createOwnerAdapterLifecyclePolicy({
              homeDir,
              configPath,
              profileId,
              generation,
              lifecycle: rendererLifecycle,
              loadPolicies,
              runtime: () => {
                const fence = management?.fenceAdapterPermissionOrigin
                if (!rendererBootstrap || !rendererPermissionConsumers || !fence) return undefined
                return { bootstrap: rendererBootstrap, consumers: rendererPermissionConsumers, fence }
              },
            }),
            dispatch: async request => await handlePluginLifecycleBindingRequest(adapterLifecycleHandler, request),
          })
          nativePermissionProof = new OwnerAdapterPermissionProof({ profileId, generation })
          const nativeExecutionDefaults = createOwnerAdapterExecutionDefaults({
            proof: nativePermissionProof,
            call: async (operation, args) => {
              if (!channel?.codex) throw new Error('EXECUTION_SETTINGS_UNAVAILABLE')
              return await channel.codex(operation, args)
            },
          })
          const nativeRuntimeApprovals = createOwnerAdapterRuntimeApprovals({
            proof: nativePermissionProof,
            registry: () => channel?.approvals,
            reviewedExecution: (action, current, actor) =>
              channel?.platform.reviewedExecution?.(action, current, actor)
                ?? Promise.resolve({ status: 'unavailable' }),
          })
          const nativeChannelTasks = createOwnerAdapterChannelTaskDefaults({
            proof: nativePermissionProof,
            call: () => channel?.channelTasks,
          })
          const nativePermissionPolicy = createOwnerAdapterPermissionPolicy({
            homeDir,
            configPath,
            profileId,
            generation,
            lifecycle: rendererLifecycle,
            loadPolicies,
            journal: decisionJournal,
            proof: nativePermissionProof,
            ...(certified === undefined ? {} : { certifiedPermissionForArtifact }),
            configured: () =>
              ownerConfigured === undefined ? undefined : { config: ownerConfigured, signal: lifetime.signal },
            runtime: () => {
              const fence = management?.fenceAdapterPermissionOrigin
              if (!rendererBootstrap || !rendererPermissionConsumers || !fence) return undefined
              return { bootstrap: rendererBootstrap, consumers: rendererPermissionConsumers, fence }
            },
          })
          const configured = await loadConfig(configPath, {
            profileId,
            projectRoot: homeDir,
            serviceOwnerBundledChannel,
          })
          ownerConfigured = configured
          const documents = createOwnerAdapterDocuments({
            homeDir,
            configPath,
            profileId,
            generation,
            configured: configured.plugins,
            snapshot: () => rendererLifecycle!.snapshot(),
          })
          const platformTasks = createOwnerAdapterPlatformTasks({
            homeDir,
            profileId,
            generation,
            lifecycle: rendererLifecycle,
            loadPolicies,
            ...(certified === undefined ? {} : { certifiedPermissionForArtifact }),
            configured: () =>
              ownerConfigured === undefined ? undefined : { config: ownerConfigured, signal: lifetime.signal },
            runtime: () =>
              channel?.platform && rendererBootstrap
                ? { platform: channel.platform, grants: rendererBootstrap.permissionAccess.runtimeOnceGrants }
                : undefined,
          })
          const nativeManagedServiceUI = createOwnerAdapterManagedServiceUI({
            profileId,
            generation,
            snapshot: () => rendererLifecycle!.snapshot(),
            capabilities: () => services!.capabilities(),
            bridge: rendererManagedServiceUI!,
          })
          nativeAdapters = new OwnerAdapterSessions({
            scope: rendererScope,
            adapter: { appId: 'codex', adapterId: 'codex-desktop' },
            snapshot: () => rendererLifecycle!.snapshot(),
            attach: async peer => await rendererLifecycle!.attach(peer),
            isTransitionRead: (raw, rendererId, signal) => {
              if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
              const operation = raw as Record<string, unknown>
              return operation.kind === 'managed-ui-read' && rendererManagedServiceUI?.isTransitionRead(
                    operation.payload,
                    { profileId, ownerGeneration: generation, rendererId, signal, admitted: true },
                  ) === true
            },
            ...(!kernelOperationLockSupported() ? {} : {
              acquirePermissionFence: async () => {
                if (!rendererBootstrap) throw new Error('adapter-permission-fence-unavailable')
                return await rendererBootstrap.permissionAccess.acquireAdapterPermissionFence()
              },
            }),
            document: documents,
            platformTasks,
            nativeMessageScope: nativeMessageScopeCheck(() => channel, lifetime.signal),
            nativeExecution: createOwnerAdapterNativeExecution({ owner: () => channel }),
            nativeSessionEvents: createOwnerAdapterNativeSessionEvents({ hub: () => channel?.platform.realtimeHub }),
            modelServicesRead: async () => await readModelServices(configPath, environment),
            ...(certified === undefined ? {} : { certifiedSnapshot: () => certified!.snapshot() }),
            artifact: async (value, signal) => {
              const request = parseMarketplaceArtifactBindingRequest(value)
              if (request.kind === 'cancel') throw new Error('adapter-artifact-request-invalid')
              return request.kind === 'preview'
                ? await previewMarketplaceArtifactPackage(adapterLifecycleHandler, request.request, signal)
                : await inspectMarketplaceArtifactPackage(adapterLifecycleHandler, request.request, signal)
            },
            lifecycle: async (value, context) => {
              const envelope = attachmentRecord(value)
              if (Object.hasOwn(envelope, 'token')) throw new Error('adapter-lifecycle-request-invalid')
              const request = parsePluginLifecycleBindingRequest(
                { ...envelope, token: adapterLifecycleHandler.token },
                adapterLifecycleHandler,
              )
              return await adapterLifecycleReview(request, context)
            },
            management: async (value, context) => {
              const operation = attachmentRecord(value)
              if (operation.kind === 'managed-ui-bootstrap' || operation.kind === 'managed-ui-read') {
                return await nativeManagedServiceUI(operation, context)
              }
              if (operation.kind === 'execution-defaults') return await nativeExecutionDefaults(operation, context)
              if (operation.kind === 'runtime-approvals') return await nativeRuntimeApprovals(operation, context)
              if (operation.kind === 'channel-task-defaults') return await nativeChannelTasks(operation, context)
              if (operation.kind === 'permission-history' || operation.kind === 'plugin-authorization-history') {
                return await permissionHistory(operation, context)
              }
              if (
                operation.kind === 'permission-key-register' || operation.kind === 'permission-policy-write'
                || operation.kind === 'permission-once'
              ) {
                return await nativePermissionPolicy(operation, context)
              }
              if (
                ![
                  'query',
                  'refresh-catalog',
                  'query-catalog',
                  'plugin-info',
                  'plan',
                  'execute',
                  'migrate-legacy-sources',
                ].includes(String(operation.kind)) || !management
              ) throw new Error('adapter-management-unavailable')
              const scope = { token: adapterLifecycleHandler.token, profileId }
              const request = parsePluginManagementRpcRequest({
                version: 1,
                requestId: `adapter-${randomUUID()}`,
                ...scope,
                operation,
              }, scope)
              return await handlePluginManagementRpcRequest(management.handler.service, request)
            },
            ownerCurrent: () => ownerOpen && management !== undefined && !lifetime.signal.aborted,
          })
        }
        const startup = await services.initialize(active)
        await startup.coreReady
        terminalProvider = createServiceTerminalProvider({
          activation: services.nativeActivation(),
          ...(managed === undefined ? {} : { managed }),
        })
        lifetime.signal.removeEventListener('abort', stopServices)
        lifetime.signal.throwIfAborted()
        if (appId === 'codex') {
          const userHome = environment.HOME || os.homedir()
          channel = await startHeadlessService({
            configPath,
            homeDir,
            appId,
            profileId,
            generation,
            managedRuntime: serviceRuntimeSources({
              managed: api.managedRuntime,
              configPath,
              codexHome: environment.CODEX_HOME || path.join(userHome, '.codex'),
              profileId,
              environment,
              ...(managed ? { preferences: managed.preferenceStore } : {}),
            }),
            profileOwnerVerified: releaseRuntimeOwner !== undefined,
            serviceOwnerBundledChannel,
            userHome,
            codexHome: environment.CODEX_HOME || path.join(userHome, '.codex'),
            codexExecutable: 'codex',
            cwd: userHome,
            environment,
            report: code => diagnostic({ event: 'service-channel-error', errorCode: code }),
          })
        }
        lifetime.signal.throwIfAborted()
        managerChannel = createManagerChannelCredentials({
          plugin: channel?.managerChannelOwner?.plugin,
          service: channel?.managerChannelOwner?.service,
          lifecycle: services,
          configPath,
          profileId,
          generation,
          ownerCurrent: () => ownerOpen && !lifetime.signal.aborted,
        }, releaseRuntimeOwner !== undefined)
        if (channel?.channelLifecycle && channel.managerChannelOwner) {
          const controller = channel.channelLifecycle
          const service = channel.managerChannelOwner.service
          controller.bindFinalization(async plugin => {
            const next = createManagerChannelCredentials({
              plugin,
              service,
              lifecycle: services!,
              configPath,
              profileId,
              generation,
              ownerCurrent: () => ownerOpen && !lifetime.signal.aborted,
            }, releaseRuntimeOwner !== undefined)
            if (plugin.enabled && !next) throw new Error('Channel management could not be rebound')
            const previous = managerChannel
            managerChannel = next
            await previous?.close()
          })
          rendererLifecycle.bindChannelLifecycle(controller)
        }
        const channelOwner = channel?.managerChannelOwner
        if (
          protectProfileInputs && releaseRuntimeOwner !== undefined && channelOwner
          && channelOwner.plugin.configuredArchiveDigest !== undefined
          && channelOwner.plugin.package === undefined && channelOwner.plugin.development === undefined
        ) {
          rendererReadonlyChannel = new ReadonlyChannelRendererBridge({
            profileId,
            generation,
            isCurrent: context =>
              ownerOpen && !lifetime.signal.aborted
              && rendererParticipants?.peer(context.rendererId) !== undefined,
          })
        }
        const configuredServiceOwner = rendererReadonlyChannel && channelOwner
          ? createConfiguredChannelOwner({
            homeDir,
            configPath,
            profileId,
            plugin: channelOwner.plugin,
            service: channelOwner.service,
            ownerCurrent: () => ownerOpen && !lifetime.signal.aborted,
          })
          : undefined
        if (protectProfileInputs && releaseRuntimeOwner !== undefined) {
          rendererPermissionProof = new ManagerPermissionProofAuthority({
            profileId,
            generation,
            isCurrent: context =>
              ownerOpen && !lifetime.signal.aborted
              && rendererParticipants?.peer(context.rendererId) !== undefined,
          })
          rendererPermissionConsumers = new ServiceOwnerPermissionConsumers({
            profileId,
            generation,
            ...(channelOwner?.plugin.source === undefined ? {} : { channelSource: channelOwner.plugin.source }),
            participants: rendererParticipants,
            lifecycle: rendererLifecycle,
            ownerCurrent: () => ownerOpen && !lifetime.signal.aborted,
            loadPolicies,
            ...(nativeAdapters === undefined ? {} : { nativeAdapters }),
          })
        }
        const certifiedWebSigner = certified === undefined ? undefined : createCertifiedWebSigner()
        const webDevelopment = await prepareOwnerWebDevelopment({
          environment,
          homeDir,
          profileId,
          generation,
          server: async () => await rendererLifecycle!.artifactServer(),
          current: () => ownerOpen && !lifetime.signal.aborted,
        })
        webDevelopmentOwner = webDevelopment?.owner
        rendererBootstrap = new ServiceRendererBootstrap({
          homeDir,
          configPath,
          appId,
          profileId,
          generation,
          ...(webDevelopment === undefined ? {} : { webDevelopment }),
          ...(certifiedWebSigner === undefined ? {} : { certifiedWebSigner }),
          ownerStartupConfig: config.apps[appId]?.profiles[profileId]?.managedServiceStartupConfig,
          lifecycle: rendererLifecycle,
          participants: rendererParticipants,
          store,
          managedServiceUI: rendererManagedServiceUI,
          protectProfileInputs,
          serviceOwnerBundledChannel,
          dynamicManagedServiceUI: true,
          ...(channel?.channelLifecycle && channel.managerChannelOwner
            ? {
              installedChannelOwner: () => ({
                plugin: channel!.channelLifecycle!.currentPlugin(),
                service: channel!.managerChannelOwner!.service,
              }),
              detachedChannelSwitch: active => detachedChannelSwitchEligible(active, channel?.channelLifecycle),
            }
            : {}),
          experimentalInstalledPermissionPolicy: rendererPermissionProof !== undefined
            && rendererPermissionConsumers !== undefined,
          experimentalConfiguredPluginPermissionPolicy: rendererPermissionProof !== undefined
            && rendererPermissionConsumers !== undefined,
          experimentalConfiguredPermissionPolicy: configuredServiceOwner !== undefined
            && rendererPermissionProof !== undefined && rendererPermissionConsumers !== undefined,
          ...(rendererPermissionProof === undefined ? {} : { permissionProof: rendererPermissionProof }),
          restrictedManagement: {
            available: () =>
              ownerOpen && !lifetime.signal.aborted
              && management?.lifecycleParticipants !== undefined
              && management.handler.service.discardExecutionPlan !== undefined,
            discardPlan: token => {
              const discard = management?.handler.service.discardExecutionPlan
              if (!discard) throw new Error('renderer-management-plan-cleanup-unavailable')
              discard(token)
            },
          },
          experimentalChannelServiceConfig: configuredServiceOwner !== undefined,
          experimentalChannelControl: configuredServiceOwner !== undefined,
          experimentalChannelReconnect: configuredServiceOwner !== undefined,
          experimentalChannelCredentials: configuredServiceOwner !== undefined && managerChannel !== undefined,
          ...(rendererReadonlyChannel === undefined || channelOwner === undefined ? {} : {
            experimentalConfiguredChannel: { ...channelOwner, bridge: rendererReadonlyChannel },
          }),
        })
        const codex = channel?.codex ?? createHeadlessCodexOperations({
          configPath,
          environment,
          closed: () => lifetime.signal.aborted,
        })
        const { rendererModelServices, rendererNativeCatalog } = ownerWeb.createOwnerModelChannels({
          profileId,
          generation,
          appId,
          configPath,
          codexHome: environment.CODEX_HOME || path.join(environment.HOME || os.homedir(), '.codex'),
          current: (rendererId, requireOpen) =>
            ownerOpen && !lifetime.signal.aborted
            && (requireOpen
              ? rendererParticipants?.peer(rendererId)?.closed === false
              : rendererParticipants?.peer(rendererId) !== undefined),
          call: codex,
        })
        management = await openProductionPluginManagementComposition({
          homeDir,
          profileId,
          configPath,
          appId,
          runtimeGeneration: generation,
          ...(managerConsoleOrigins === undefined ? {} : { managerConsoleOrigins }),
          token: randomUUID(),
          coordinator,
          ...(nativeAdapters === undefined ? {} : { ownerAdapterSessions: nativeAdapters }),
          rendererParticipant: rendererParticipants.participant,
          rendererParticipants,
          rendererLifecycle,
          rendererBootstrap: rendererBootstrap.channel(),
          ...(rendererBootstrap.documentChannel() === undefined
            ? {}
            : { rendererDocuments: rendererBootstrap.documentChannel()! }),
          ...createServiceRendererPlatformChannels({
            homeDir,
            profileId,
            bootstrap: rendererBootstrap,
            catalog: api.catalog,
            hasPermissionAuthority: rendererPermissionProof !== undefined,
            platform: channel?.platform,
            signer: certifiedWebSigner,
            lookup: certified === undefined ? undefined : certifiedPermissionForArtifact,
            signal: lifetime.signal,
          }),
          rendererManagementAuthority: rendererBootstrap,
          rendererRetirement: rendererId => rendererBootstrap!.waitForRetirement(rendererId),
          rendererWriteLifetimes: rendererBootstrap.writeLifetimes,
          rendererReadLifetimes: rendererBootstrap.readLifetimes,
          rendererManagedServiceUI: rendererManagedServiceUI.channel,
          rendererModelServices,
          ...(rendererPermissionProof === undefined ? {} : {
            rendererExecutionDefaults: {
              proof: rendererPermissionProof,
              isCurrent: (context: import('./manager-renderer-sessions.js').ManagerRendererChannelContext) =>
                ownerOpen && !lifetime.signal.aborted
                && rendererParticipants?.peer(context.rendererId)?.closed === false,
              call: codex,
              approvals: () => channel?.approvals,
              reviewedExecution: (action, current, actor) =>
                channel?.platform.reviewedExecution?.(action, current, actor)
                  ?? Promise.resolve({ status: 'unavailable' }),
              reviewedContinuation: async (action, context, current) => {
                if (!channel || !rendererBootstrap || !current()) throw Error('SESSION_CONTINUATION_REVIEW_UNAVAILABLE')
                const { createReviewedWebContinuation } = await import('./service-reviewed-continuation.js')
                return await createReviewedWebContinuation({
                  homeDir,
                  profileId,
                  bootstrap: rendererBootstrap,
                  platform: channel.platform,
                  ...(certified === undefined ? {} : { certifiedPermissionForArtifact }),
                })(action, context, current)
              },
              channelTasks: () => channel?.channelTasks,
            },
          }),
          ...(rendererNativeCatalog === undefined ? {} : { rendererNativeCatalog }),
          ...(rendererReadonlyChannel === undefined
            ? {}
            : { rendererReadonlyChannel: rendererReadonlyChannel.channel }),
          ...(configuredServiceOwner === undefined || channelOwner === undefined ? {} : {
            rendererConfiguredChannelService: {
              bootstrap: rendererBootstrap,
              plugin: channelOwner.plugin,
              service: channelOwner.service,
              authority: configuredServiceOwner,
            },
          }),
          ...(rendererPermissionProof === undefined || rendererPermissionConsumers === undefined ? {} : {
            rendererPermissionPolicy: {
              bootstrap: rendererBootstrap,
              proof: rendererPermissionProof,
              commitDetachedPolicy: async (requestId, policy) => {
                if (!management?.fenceServicePermissionOrigin || !rendererPermissionConsumers) {
                  throw new Error('owner-reviewed-policy-unavailable')
                }
                await createServiceOwnerLifecyclePolicy({
                  homeDir,
                  configPath,
                  profileId,
                  generation,
                  signal: lifetime.signal,
                  ownerCurrent: () => ownerOpen && !lifetime.signal.aborted,
                  lifecycle: rendererLifecycle!,
                  bootstrap: rendererBootstrap!,
                  consumers: rendererPermissionConsumers,
                  loadPolicies,
                  fence: management.fenceServicePermissionOrigin,
                })(requestId, policy)
              },
              onFailure: (phase, error) =>
                diagnostic({
                  event: 'service-permission-handoff-failed',
                  phase,
                  ...diagnosticError(error),
                }),
              ...(nativeAdapters === undefined ? {} : {
                reserveAdditionalPeers: async () => await nativeAdapters!.reserveForLifecycle(),
              }),
              reserveOtherConsumers: async (origin, evidence) => {
                const consumers = rendererPermissionConsumers!.reserve(origin, {
                  identity: evidence.ownerIdentity,
                  moduleGeneration: evidence.moduleGeneration,
                  kind: evidence.kind,
                  artifact: evidence.artifact,
                  isCurrent: () => rendererBootstrap!.permissionAccess.isCurrentEvidence(evidence),
                  ...(evidence.validateAgentRuntime === undefined
                    ? {}
                    : { validateAgentRuntime: evidence.validateAgentRuntime }),
                })
                try {
                  await consumers.prepare()
                  return consumers
                } catch (error) {
                  consumers.fence()
                  throw error
                }
              },
            },
          }),
          mode: 'service',
          managerServiceAuth: operation => services!.managerAuth(operation),
          ...(managerChannel === undefined && !channel?.channelLifecycle
            ? {}
            : {
              managerChannelCredentials: operation =>
                managerChannel?.handle(operation)
                  ?? Promise.resolve({ status: 'unavailable', code: 'CHANNEL_UNAVAILABLE' }),
            }),
          terminalProvider: request => terminalProvider!.request(request),
          reserveServiceClients: identity =>
            reserveManagedServiceClients(identity, [
              value => terminalProvider!.reserveForService(value),
              value => services!.reserveServiceClients(value),
            ]),
          reserveManagedAccountUI: async current => await rendererManagedServiceUI!.reserveAccountAction(current),
          ...(channel?.channel === undefined
            ? {}
            : {
              channel: (operation: string, value: unknown, metadata?: unknown) =>
                channel!.channel!.tools.callLocal(operation, value, metadata),
            }),
          codex,
        })
        controlPlane = await ownerWeb.startOwnerControlPlane({
          homeDir,
          appId,
          profileId,
          configPath,
          generation,
          environment,
          modelApiUrl: api.baseUrl,
          managedCatalog: api.catalog,
          platform: () => channel?.platform,
          pluginManagement: () => management?.handler.service,
        })
        channel?.channel?.consumer?.setControlPlane(controlPlane.service)
        serviceManager = await ownerWeb.startOwnerWebManager({
          enabled: webEnabled !== '0',
          homeDir,
          profileId,
          appId,
          generation,
          environment,
          development: ownerWebDevelopmentSource(webDevelopmentOwner),
          channelOwner: { channel, configPath, configuredOwner: configuredServiceOwner, lifecycle: services },
          ...(channel?.platform
            ? { platform: () => channel?.platform, realtimeHub: channel.platform.realtimeHub }
            : {}),
          onUnavailable: () => {
            webUnavailable = true
            if (serviceReady) retireUnavailableWeb()
          },
        })
        const webStatus = ownerWeb.ownerWebStatus(webEnabled !== '0', webUnavailable, serviceManager)
        await ownerWeb.markOwnerWebReady(supervisor, api.baseUrl, lifetime.signal, webStatus, serviceManager)
        serviceReady = true
        if (webStatus === 'ready') rendererBootstrap?.prewarmRuntime()
        if (webUnavailable) retireUnavailableWeb()
        diagnostic({ event: 'service-ready' })
        await waitForAbort(lifetime.signal)
      } catch (error) {
        if (!lifetime.signal.aborted) failure = error ?? new Error('service owner failed')
      } finally {
        ownerOpen = false
        watchdog.stop()
        lifetime.signal.removeEventListener('abort', stopServices)
        failure = await ownerWeb.runOwnerCloseSteps([
          () => webRetirement,
          () => serviceManager?.close(),
          () => controlPlane?.close(),
          () => api?.close(),
          () => nativeAdapters?.close(),
          () =>
            rendererBootstrap?.close().then(closed => {
              if (!closed) throw new Error('renderer-bootstrap-retirement-unconfirmed')
            }),
          () => rendererReadonlyChannel?.close(),
          () => webDevelopmentOwner?.close(),
          () => rendererManagedServiceUI?.dispose(),
          () => services?.browserConsoleLaunch.close(),
          () => rendererParticipants?.close(),
          () => rendererLifecycle?.close(),
          () => management?.close(),
          () => rendererPermissionConsumers?.close(),
          () => rendererPermissionProof?.close(),
          () => nativePermissionProof?.close(),
          () => managerChannel?.close(),
          () => terminalProvider?.close(),
          () => channel?.close(),
          () => services?.dispose(),
          () => managed?.close(),
          () => certified?.dispose(),
          () => releaseRuntimeOwner?.(),
          () => stopEsbuildIfActive(),
        ], failure)
        if (webRetirementFailure !== undefined) failure ??= webRetirementFailure
        let cleanupRecorded = false
        if (serviceReady) {
          try {
            cleanupRecorded = await supervisor.markServiceCleanup(
              failure === undefined ? { ok: true } : { ok: false, failure: safeDiagnosticMessage(failure) },
            )
          } catch (error) {
            failure ??= error ?? new Error('service cleanup receipt unavailable')
          }
          if (!cleanupRecorded) failure ??= new Error('service cleanup receipt unavailable')
        }
        if (failure !== undefined) {
          diagnostic({ event: 'service-failed', ...diagnosticError(failure) })
          if (!cleanupRecorded) await supervisor.markFailed(safeDiagnosticMessage(failure)).catch(() => undefined)
        }
        await supervisor.close()
      }
      if (failure !== undefined) throw failure
    })
  } finally {
    lifetime.close()
    await journal.close()
  }
}
