import { isolateRuntimeOwnerServices } from './runtime-owner-context.js'
import { PluginActivationFailure } from './runtime-startup-plugins.js'
import { disposePluginProfileSurfaces, installPluginProfileSurfaces } from './plugin-profile-surfaces.js'
import { installPluginDialogs } from './dialogs/plugin.js'
import { notificationCenterForDocument } from './notifications/host.js'
import { nativeAgentTaskClient } from './native-agent-session-recovery.js'
import { disposePluginTransports, installPluginTransports } from './plugin-transports.js'
import { installAgentTasks } from './agent-tasks-install.js'
import { registerNativeSessionOwner } from './native-agent-session-recovery.js'
import { isAgentRuntimePermission } from './platform/platform-permission-types.js'
import { installAgentTools } from './plugin-agent-tools.js'
import { Context, type Fiber, type FiberState, type Plugin } from '@deepseek-ai/cordis'
import { CORDISX_PLATFORM_CAPABILITIES, CORDISX_PLUGIN_ACTIVATION_SCHEMA_V1 } from '../contracts.js'
import type {
  CordisXBrowserPlugin,
  CordisXCapabilityScope,
  CordisXCommandReference,
  CordisXExtensionPointControlMode,
  CordisXLocalizedText,
  CordisXManagerSettingsNavigationItem,
  CordisXManagerSettingsTabItem,
  CordisXPermissionAuthorizationDecisionV1,
  CordisXPermissionAuthorizationPlanV1,
  CordisXPermissionPolicy,
  CordisXPlatformCapability,
  CordisXPluginActivationRecordV1,
  CordisXPluginBundleLifecycleOperationV1,
  CordisXPluginBundleLifecycleResultV1,
  CordisXPluginBundleManagerSnapshotV1,
  CordisXPluginConsoleFacade,
  CordisXPluginIdentity,
  CordisXPluginLifecycleOperationV1,
  CordisXPluginLifecycleResultV1,
  CordisXPluginManifestV1,
  CordisXPluginManifestV12,
  CordisXPluginManifestV13,
  CordisXPluginManifestV4,
  CordisXPluginManifestV5,
  CordisXPluginManifestV6,
  CordisXPluginManifestV7,
  CordisXPluginManifestV8,
  CordisXPluginModule,
  CordisXPluginPackageManifestV1,
  CordisXPointPolicy,
  CordisXRouteReference,
} from '../contracts.js'
import type { CordisXLocalDevelopmentSnapshot } from '../local-development-contracts.js'
import {
  type CordisXPersistedPermissionPolicyRecord,
  isPermissionPolicyRecordV2,
  isPermissionPolicyRecordV3,
  isPermissionPolicyRecordV4,
} from '../permission-persistence.js'
import type { HomeConfigIconThemePreference } from '../config/home-config.js'
import type {
  CordisXPermissionAuthorizationDecisionV2,
  CordisXPermissionAuthorizationDecisionV4,
  CordisXPermissionAuthorizationPlanV2,
  CordisXPermissionAuthorizationPlanV4,
  CordisXPermissionCapabilityV4,
  CordisXPermissionScopeV4,
} from '../permission-contracts.js'
import { type CodexAdapterHandle, installCodexAdapter, installPlaygroundAdapter } from './adapter.js'
import { UnavailableCodexHostAdapter } from '../adapters/codex-agent.js'
import { createCodexAgentConnector } from '../adapters/codex-agent-connector.js'
import { CordisXHostAgentRuntime, CordisXSystemPromptService } from './agent.js'
import { PageAdmissionBindingRegistry } from './page-admission-lifecycle.js'
import { createPageComposerAdapter } from './page-admission-adapter.js'
import {
  CordisXAgentAdmissionBootstrapReservationService,
  CordisXAgentAdmissionBootstrapRoomReservationService,
  CordisXAgentAdmissionBootstrapRoomTargetService,
  CordisXAgentAdmissionBootstrapRouteDeclarationService,
  CordisXAgentAdmissionBootstrapRouteReservationService,
  CordisXAgentAdmissionBootstrapTargetService,
  CordisXAgentAdmissionReservationService,
  CordisXAgentAdmissionTargetOriginService,
  CordisXAgentAdmissionTargetReservationService,
  CordisXAgentDetailNavigationService,
  CordisXAgentPageAdmissionReservationService,
  CordisXAgentPageAdmissionRouteDeclarationService,
  CordisXAgentPageAdmissionRouteReservationService,
  CordisXAgentPageAdmissionTargetService,
  CordisXAgentPageFreshRoomNavigationService,
  CordisXAgentRegistryServiceV1,
  CordisXAgentSessionDetailReferenceService,
  CordisXAgentSessionRuntime,
  CordisXApprovalServiceV1,
  type CordisXPrivateAgentDriver,
  CordisXSessionRegistryServiceV1,
} from './agent-session-runtime.js'
import {
  CodexDesktopAgentSessionTransport,
  UnavailableAgentSessionTransport,
} from './codex-desktop-agent-session-transport.js'
import { DeterministicAgentSessionTransport } from './deterministic-agent-session-transport.js'
import { PlaygroundScenarioSessionScopeAuthority } from './playground-scenario-session-scope.js'
import { projectPlaygroundAgentSessions } from './playground-agent-session-projection.js'
import {
  type AgentActiveRoute,
  AgentRouteSessionScopeAuthority,
  type AgentRuntimePermissionDeclaration,
} from './agent-route-session-scope.js'
import {
  type CordisXBoundConnectorClient,
  type CordisXConnectorAuthorization,
  CordisXConnectorBroker,
  type CordisXConnectorClientCapability,
  type CordisXConnectorRegistrationIdentity,
} from './connectors.js'
import {
  type ManagerModel,
  type ManagerPluginSnapshot,
  type ManagerPluginStatus,
  type ManagerSettingsNavigationItemSnapshot,
  type ManagerSettingsTabSnapshot,
  type ManagerSnapshot,
} from './manager.js'
import { installReactCordisXManager } from './manager/install.js'
import { HostManagerNavigationController } from './manager/navigation-controller.js'
import { selectPluginReadme } from './readme.js'
import { CordisXCommandService } from './commands.js'
import { CordisXI18nService } from './i18n.js'
import { CordisXVisualService } from './visuals.js'
import { CordisXManagerContentNavigationService, CordisXPageService, CordisXRouteService } from './navigation.js'
import { BrowserRouteHistoryAdapter, CodexRouterHistoryAdapter } from './codex-router-history.js'
import {
  HostAgentTaskDetailsNavigator,
  navigateHostTaskDetailsSameDocument,
} from './host-ui/AgentTaskDetailsNavigator.js'
import {
  type AgentRuntimeConnection,
  type AgentRuntimeRouteScope,
  BrowserPermissionAuthorizationPromptV2,
  BrowserPermissionPolicyStore,
  BrowserPermissionPrompt,
  CordisXPlatformService,
  MemoryPermissionPolicyStore,
  normalizePluginManifest,
  PermissionBroker,
  type PlatformPermissionSnapshot,
} from './platform.js'
import { CORDISX_PLUGIN_GENERATION, CORDISX_PLUGIN_ID, CORDISX_PLUGIN_SOURCE, CordisXSlotService } from './service.js'
import type { SurfaceContributionSnapshot } from './surfaces.js'
import type { ControlledSurfaceGroupChoice } from './controlled-surfaces.js'
import {
  BrowserExtensionPointPolicyStore,
  buildExtensionPointRuntimeSnapshot,
  CORDISX_EXTENSION_POINT_LOCALE_CATALOGS,
  CORDISX_MANAGER_EXTENSION_POINT_CATALOG,
  ExtensionPointDescriptorRegistry,
  ExtensionPointPolicyBroker,
  MemoryExtensionPointPolicyStore,
} from './extension-points.js'
import { projectPublicRuntimeSnapshot } from './public-runtime-snapshot.js'
import { sortManagerSettingsNavigationItems } from './manager-settings-navigation.js'
import { BindingPlatformAdapter } from './provider-binding.js'
import {
  BindingAgentLoopHost,
  type CordisXAgentLoopAuthorizationRequestV4,
  CordisXAgentLoopBroker,
  type CordisXBoundAgentLoopClientOptions,
  UnavailableAgentLoopHost,
} from './agent-loop.js'
import { combineAgentLoopClients, CordisXAgentLoopBrokerV2 } from './agent-loop-v2.js'
import { adaptAgentLoopV3 } from './agent-loop-v3-compat.js'
import { CordisXAgentLoopBrokerV4 } from './agent-loop-v4.js'
import {
  PLAYGROUND_MOCK_AGENT_LOOP_NAMESPACE,
  PlaygroundMockAgentLoopHost,
  type PlaygroundMockAgentLoopSnapshot,
  PlaygroundMockAgentLoopV4Transport,
} from './playground-mock-agent-loop.js'
import {
  CordisXPlaygroundRoomSimulationBridgeService,
  PlaygroundRoomSimulationBridgeRegistry,
  type PlaygroundRoomSimulationForwardingClient,
} from './playground-room-simulation-bridge.js'
import type { CompatibleBoundAgentLoopClient } from '../agent-loop-contracts.js'
import {
  BrowserConfigBridge,
  type ConfigCandidate,
  type ConfigMutationOperation,
  ConfigRendererRegistry,
  CordisXConfigRendererService,
  CordisXPluginSettingsService,
  moduleConfigApplies,
  moduleConfigSchema,
  PluginConfigurationRegistry,
} from './configuration.js'
import { ManagerContentConfigAuthority } from './manager-content-config.js'
import { BrowserServiceConfigBridge } from './service-config-binding.js'
import { BrowserChannelCredentialBridge } from './channel-credential-binding.js'
import { BrowserChannelActionsBridge } from './channel-actions-binding.js'
import type {
  HostServiceConfigDescriptor,
  HostServiceConfigMutation,
  HostServiceConfigMutationResult,
} from '../launcher/service-config.js'
import { BindingPermissionPolicyStore } from './permission-binding.js'
import { CORDISX_PERMISSION_LOCALE_CATALOGS } from '../permission-locales.js'
import { pluginBrandIconDataUrl } from './plugin-branding.js'
import { BrowserPluginLifecycleBridge } from './plugin-lifecycle-binding.js'
import {
  CapabilityAvailabilityRegistry,
  CORDISX_CAPABILITY_AVAILABILITY_LOCALE_CATALOGS,
  externalProviderCapabilityProviders,
  hostLocalCapabilityProviders,
  platformAdapterCapabilityProvider,
} from './capability-availability.js'
import { CORDISX_PLUGIN_PRINCIPAL, PluginConsoleAspect, type PluginPrincipalToken } from './plugin-console.js'
import {
  CORDISX_GENERATION_VISIBILITY_COORDINATOR,
  GenerationVisibilityCoordinator,
  type PluginGenerationPublication,
  type PluginGenerationReadinessReceipt,
  type PluginGenerationTransitionHandle,
  type PluginGenerationView,
} from './generation-visibility.js'
import { type ChannelManagerProjectionV1, CordisXChannelManagerService } from './channel-manager.js'
import { installSharedReactRuntime } from './react-runtime.js'
import { IconThemeRegistry } from './icon-theme-registry.js'
import { CordisXIconThemeService } from './icon-theme-service.js'
import { bindIconThemeRegistry } from './icons.js'
import { BrowserIconThemePreferenceBridge } from './icon-theme-preference-binding.js'
import { reconcileIconThemePreference, selectAndPersistIconTheme } from './icon-theme-selection.js'
import {
  type CertifiedPermissionDocumentChannel,
  createCertifiedPermissionDocumentChannel,
} from './certified-permission-channel.js'
import { createCordisXHostDomRootDefinitions, HostDomAuthority } from './host-dom.js'
import {
  createBrowserHostDomWorkerEnvironment,
  createHostDomWorkerBoundary,
  type HostDomWorkerBoundary,
  type HostDomWorkerEnvironment,
} from './host-dom-worker.js'
import { TransientCanvasCoordinator } from './transient-canvas.js'
import { BrowserOwnerDocumentBridge, CordisXOwnerDocumentBroker } from './owner-documents.js'
import { CordisXEntityRegistryServiceV1, type EntityPrincipalBinding } from './entities.js'
import type { EntityRegistry } from '@cordisx/protocol/entities/v1'
import { BrowserPlaygroundAgentSessionPersistence } from './playground-agent-session-persistence.js'
import type { PlaygroundSessionScenarioCatalogV1 } from '../playground/session-scenario-catalog.js'
import type { CordisXOwnerDocumentsV1 } from '../durable-document-contracts.js'
import type { RuntimeClosureScope } from './runtime-closure-scope.js'
import {
  errorMessage,
  manifestUsesHostDom,
  manifestUsesTransientCanvas,
  PluginController,
  pluginFromModule,
  pluginInject,
} from './runtime-shared.js'

const AGENT_ADMISSION_INJECT_NAMES = [
  'agentAdmission',
  'agentAdmissionOrigins',
  'agentAdmissionReservations',
  'agentAdmissionBootstrapTargets',
  'agentAdmissionBootstrapReservations',
  'agentAdmissionBootstrapRoomTargets',
  'agentAdmissionBootstrapRoomReservations',
  'agentAdmissionBootstrapRouteDeclarations',
  'agentAdmissionBootstrapRouteReservations',
  'agentPageAdmissionTargets',
  'agentPageAdmissionReservations',
  'agentPageAdmissionRouteDeclarations',
  'agentPageAdmissionRouteReservations',
  'agentPageFreshRoomNavigation',
] as const

const AGENT_ADMISSION_FIBER_BINDINGS = [
  ['agentAdmissionReservationFiber', CordisXAgentAdmissionReservationService],
  ['agentAdmissionTargetOriginFiber', CordisXAgentAdmissionTargetOriginService],
  ['agentAdmissionTargetReservationFiber', CordisXAgentAdmissionTargetReservationService],
  ['agentAdmissionBootstrapTargetFiber', CordisXAgentAdmissionBootstrapTargetService],
  ['agentAdmissionBootstrapReservationFiber', CordisXAgentAdmissionBootstrapReservationService],
  ['agentAdmissionBootstrapRoomTargetFiber', CordisXAgentAdmissionBootstrapRoomTargetService],
  ['agentAdmissionBootstrapRoomReservationFiber', CordisXAgentAdmissionBootstrapRoomReservationService],
  ['agentAdmissionBootstrapRouteDeclarationFiber', CordisXAgentAdmissionBootstrapRouteDeclarationService],
  ['agentAdmissionBootstrapRouteReservationFiber', CordisXAgentAdmissionBootstrapRouteReservationService],
  ['agentPageAdmissionTargetFiber', CordisXAgentPageAdmissionTargetService],
  ['agentPageAdmissionReservationFiber', CordisXAgentPageAdmissionReservationService],
  ['agentPageAdmissionRouteDeclarationFiber', CordisXAgentPageAdmissionRouteDeclarationService],
  ['agentPageAdmissionRouteReservationFiber', CordisXAgentPageAdmissionRouteReservationService],
  ['agentPageFreshRoomNavigationFiber', CordisXAgentPageFreshRoomNavigationService],
] as const

export const createRuntimeMountPlugin = async (
  runtimeScope: RuntimeClosureScope,
  controller: PluginController,
  signal?: AbortSignal,
): Promise<void> => {
  signal?.throwIfAborted()
  runtimeScope.renewPrincipal()!(controller)
  let module = controller.item.module
  const isolatedArtifactSource = controller.item.isolatedArtifactSource
  const hasLazyLoader = typeof controller.item.loadModule === 'function'
  if (module === undefined && isolatedArtifactSource === undefined && !hasLazyLoader) {
    throw new Error(`plugin ${controller.item.id} is not bundled because it is disabled in configuration`)
  }
  const blockedReason = runtimeScope.requiredBlockReason()!(controller)
  if (blockedReason !== undefined) {
    controller.status = 'permission-blocked'
    controller.blockedReason = blockedReason
    controller.activationState = 'activated'
    return
  }
  if (module === undefined && isolatedArtifactSource === undefined && hasLazyLoader) {
    try {
      const loaded = await controller.item.loadModule!()
      signal?.throwIfAborted()
      if (runtimeScope.disposed || !controller.principalLive || !runtimeScope.controllers()!.includes(controller)) {
        return
      }
      if (loaded === null || typeof loaded !== 'object') {
        throw new Error(`plugin ${controller.item.id} lazy graph module is invalid`)
      }
      module = loaded
      controller.item = { ...controller.item, module: loaded }
      runtimeScope.configuration()!.unregister(controller.item.id, runtimeScope.moduleGenerationOf()!(controller))
      runtimeScope.registerController()!(controller, false)
    } catch (error) {
      signal?.throwIfAborted()
      if (runtimeScope.disposed || !controller.principalLive || !runtimeScope.controllers()!.includes(controller)) {
        return
      }
      controller.status = 'failed'
      controller.error = errorMessage(error)
      controller.activationState = 'activated'
      runtimeScope.pluginConsole()!.diagnostic(
        controller.principal,
        'plugin.activation',
        'Lazy plugin graph load failed',
        error,
      )
      runtimeScope.retirePrincipal()!(controller, 'Plugin disposed after lazy graph load failure')
      throw new PluginActivationFailure(error)
    }
  }
  if (isolatedArtifactSource !== undefined) {
    if (runtimeScope.hostDomWorkerEnvironment === undefined) {
      throw new Error('native browser primitives are unavailable for Host DOM worker isolation')
    }
    const hostDom = !manifestUsesHostDom(controller.manifest) ? undefined : runtimeScope.hostDomAuthority()!.bind({
      ownerKey: JSON.stringify([
        runtimeScope.metadata()!.profileId,
        controller.identity.source,
        controller.identity.id,
        runtimeScope.generation()!,
        runtimeScope.moduleGenerationOf()!(controller),
      ]),
      profileId: runtimeScope.metadata()!.profileId,
      identity: { source: controller.identity.source, pluginId: controller.identity.id },
      runtimeGeneration: runtimeScope.generation()!,
      moduleGeneration: runtimeScope.moduleGenerationOf()!(controller),
      state: () =>
        !runtimeScope.controllers()!.includes(controller)
          ? 'uninstalled'
          : !controller.principalLive
          ? 'generation-replaced'
          : !controller.item.enabled
          ? 'disabled'
          : 'active',
      authorize: async (capability, rootId, operations) =>
        await runtimeScope.broker()!.authorizeHostDom(
          controller.identity,
          capability,
          rootId,
          operations,
          controller.generationView,
        ),
      leaseActive: leaseId =>
        runtimeScope.broker()!.isHostDomLeaseActive(controller.identity, leaseId, controller.generationView),
      subscribeInvalidation: listener => runtimeScope.broker()!.subscribe(listener),
    })
    let boundary: HostDomWorkerBoundary | undefined
    const transientCanvas =
      !manifestUsesTransientCanvas(controller.manifest) || runtimeScope.transientCanvasCoordinator === undefined
        ? undefined
        : runtimeScope.transientCanvasCoordinator.bind({
          owner: controller.item.id,
          source: controller.identity.source,
          moduleGeneration: runtimeScope.moduleGenerationOf()!(controller),
          generation: Object.freeze({
            pluginId: controller.item.id,
            moduleGeneration: runtimeScope.moduleGenerationOf()!(controller),
            ...(controller.generationView?.transactionId === undefined ? {} : {
              transactionId: controller.generationView.transactionId,
              transactionEpoch: controller.generationView.transactionEpoch,
            }),
          }),
          ...(controller.generationView === undefined ? {} : { candidateView: controller.generationView }),
          sink: {
            start: input => boundary?.startTransientCanvas(input),
            stop: sessionId => boundary?.stopTransientCanvas(sessionId),
          },
        })
    try {
      runtimeScope.pluginConsole()!.lifecycle(
        controller.principal,
        controller.activation === 1 ? 'activate' : 'reload',
        'Isolated plugin activation started',
      )
      boundary = createHostDomWorkerBoundary({
        document,
        artifactSource: isolatedArtifactSource,
        config: runtimeScope.configuration()!.get(controller.item.id, controller.generationView),
        ...(hostDom === undefined ? {} : { hostDom }),
        ...(transientCanvas === undefined ? {} : { transientCanvas }),
        environment: runtimeScope.hostDomWorkerEnvironment,
        onStatus: status => {
          if (status.status !== 'error' || controller.hostDomWorker !== boundary) {
            return
          }
          controller.status = 'failed'
          controller.error = status.error
          runtimeScope.notify()!('isolated-worker')
        },
      })
      controller.hostDomWorker = boundary
      await boundary.ready
      signal?.throwIfAborted()
      controller.status = 'active'
      controller.activationState = 'activated'
      delete controller.error
      delete controller.blockedReason
      runtimeScope.pluginConsole()!.lifecycle(
        controller.principal,
        controller.activation === 1 ? 'activate' : 'reload',
        'Isolated plugin activation completed',
      )
      return
    } catch (error) {
      await boundary?.dispose().catch(() => undefined)
      hostDom?.dispose()
      transientCanvas?.dispose()
      delete controller.hostDomWorker
      controller.status = 'failed'
      controller.error = errorMessage(error)
      runtimeScope.pluginConsole()!.diagnostic(
        controller.principal,
        'plugin.activation',
        'Isolated plugin activation failed',
        error,
      )
      runtimeScope.retirePrincipal()!(controller, 'Plugin disposed after isolated activation failure')
      throw error
    }
  }
  if (module === undefined) {
    throw new Error(`plugin ${controller.item.id} has no renderer module`)
  }
  let pluginContext: Context
  const connectorAuthorization = async (
    capability: CordisXConnectorClientCapability,
    _registration?: CordisXConnectorRegistrationIdentity,
  ): Promise<CordisXConnectorAuthorization> => {
    if (!controller.principalLive) {
      return { capability, state: 'unavailable', code: 'principal-unavailable' }
    }
    try {
      const identity = runtimeScope.pluginConsole()!.owner(controller.principal)
      const permissionCapability: CordisXPlatformCapability = capability === 'connector.command.execute'
        ? 'agent.messages.append'
        : 'agent.events.read'
      // Connector calls never open an implicit permission prompt. A plugin
      // must have an explicit allow policy before this bound surface can use
      // the PermissionBroker; ask and deny both fail closed.
      if (
        runtimeScope.broker()!.policy(
          identity,
          permissionCapability,
          runtimeScope.generationVisibility()!.view(pluginContext),
        ) !== 'allow'
      ) {
        return { capability, state: 'denied', code: 'policy-denied' }
      }
      // Conversation handles are opaque and cannot be safely translated into
      // a native Agent session scope. This conservative all-session request
      // therefore never expands a manifest's declared session authority.
      const authorization = await runtimeScope.broker()!.authorize(identity, permissionCapability, {
        allAgentSessions: true,
      }, runtimeScope.generationVisibility()!.view(pluginContext))
      if (!authorization.ok) {
        return { capability, state: 'denied', code: 'policy-denied' }
      }
      return { capability, state: 'allowed', code: 'allowed' }
    } catch {
      return { capability, state: 'unavailable', code: 'principal-unavailable' }
    }
  }
  const connectorClient = runtimeScope.connectorBroker()!.bind({
    active: () => {
      if (!controller.principalLive) {
        return false
      }
      try {
        const identity = runtimeScope.pluginConsole()!.owner(controller.principal)
        return identity.id === controller.identity.id && identity.source === controller.identity.source
      } catch {
        return false
      }
    },
    authorize: connectorAuthorization,
  })
  const agentLoopAuthorizationV4 = async (
    request: Omit<CordisXAgentLoopAuthorizationRequestV4, 'capability'> & {
      readonly capability: CordisXAgentLoopAuthorizationRequestV4['capability'] | 'turns.control'
    },
  ) => {
    if (!controller.principalLive) {
      return { capability: request.capability, state: 'unavailable' as const, code: 'host-unavailable' as const }
    }
    try {
      const identity = runtimeScope.pluginConsole()!.owner(controller.principal)
      const authorization = await runtimeScope.broker()!.authorize(identity, request.capability, {
        ...(request.model === undefined ? {} : { providerId: request.model.providerId, model: request.model }),
        ...(request.session === undefined
          ? {}
          : { providerId: request.session.providerId, session: request.session }),
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      }, runtimeScope.generationVisibility()!.view(pluginContext))
      if (authorization.ok) {
        return { capability: request.capability, state: 'allowed' as const, code: 'allowed' as const }
      }
      if (authorization.error.code === 'permission-denied') {
        return { capability: request.capability, state: 'denied' as const, code: 'user-denied' as const }
      }
      if (
        authorization.error.code === 'permission-undeclared'
        || authorization.error.code === 'permission-scope-denied' || authorization.error.code === 'timeout'
      ) {
        return { capability: request.capability, state: 'denied' as const, code: 'policy-denied' as const }
      }
      return { capability: request.capability, state: 'unavailable' as const, code: 'host-unavailable' as const }
    } catch {
      return { capability: request.capability, state: 'unavailable' as const, code: 'host-unavailable' as const }
    }
  }
  const agentLoopOptions: CordisXBoundAgentLoopClientOptions = {
    // v2 operation identities survive client generations for this exact
    // source-owned plugin principal. Provider affinity is broker-fenced.
    ownerKey: JSON.stringify([controller.identity.source, controller.identity.id]),
    active: () => {
      if (!controller.principalLive) {
        return false
      }
      try {
        const identity = runtimeScope.pluginConsole()!.owner(controller.principal)
        return identity.id === controller.identity.id && identity.source === controller.identity.source
      } catch {
        return false
      }
    },
    authorize: request =>
      agentLoopAuthorizationV4(request) as ReturnType<CordisXBoundAgentLoopClientOptions['authorize']>,
    authorizeV4: request =>
      agentLoopAuthorizationV4(request) as ReturnType<NonNullable<CordisXBoundAgentLoopClientOptions['authorizeV4']>>,
    registerPrompt: (sessionId, definition) =>
      (definition.promptSections ?? []).map((section, order) =>
        runtimeScope.agentRuntime()!.registerPrompt(controller.identity, 'section', {
          sessionId,
          id: `agent-definition:${definition.identity.agentId}:${definition.identity.revision}:${section.sectionId}`,
          content: section.text,
          order,
        }, runtimeScope.moduleGenerationOf()!(controller))
      ),
  }
  const agentLoopClientV4 = runtimeScope.agentLoopBrokerV4()!.bind(agentLoopOptions)
  const agentLoopClient = combineAgentLoopClients(
    runtimeScope.agentLoopBroker()!.bind(agentLoopOptions),
    runtimeScope.agentLoopBrokerV2()!.bind(agentLoopOptions),
    adaptAgentLoopV3(agentLoopClientV4),
    agentLoopClientV4,
  )
  controller.unregisterAgentSessionMigration = runtimeScope.agentSessionRuntime.installLegacyBindingResolver(
    `${controller.item.source}:${controller.item.id}`,
    async (binding) => await runtimeScope.agentLoopBrokerV4()!.resolveLegacySession(agentLoopOptions, binding),
  )
  const documentsClient = runtimeScope.ownerDocumentBroker()!.bind({
    identity: controller.identity,
    moduleGeneration: runtimeScope.moduleGenerationOf()!(controller),
    active: () => {
      if (!controller.principalLive) {
        return false
      }
      try {
        const identity = runtimeScope.pluginConsole()!.owner(controller.principal)
        return identity.id === controller.identity.id && identity.source === controller.identity.source
      } catch {
        return false
      }
    },
  })
  pluginContext = isolateRuntimeOwnerServices(runtimeScope.ctx).extend({
    [CORDISX_PLUGIN_ID]: controller.item.id,
    [CORDISX_PLUGIN_SOURCE]: controller.item.source,
    [CORDISX_PLUGIN_GENERATION]: runtimeScope.moduleGenerationOf()!(controller),
    [CORDISX_PLUGIN_PRINCIPAL]: controller.principal,
    ...(controller.generationContext ?? {}),
  })
  controller.connectorClient = connectorClient
  controller.unregisterConnector = pluginContext.reflect.provide('connectors', connectorClient)
  controller.agentLoopClient = agentLoopClient
  controller.unregisterAgentLoop = pluginContext.reflect.provide('agentLoop', agentLoopClient)
  controller.agentLoopControl = runtimeScope.agentLoopBrokerV4()!.bindControl(
    agentLoopOptions,
    async (capability, binding) =>
      (await agentLoopAuthorizationV4({ capability, ...(binding === undefined ? {} : { task: binding.task }) })).state
        === 'allowed',
  )
  controller.unregisterAgentLoopControl = pluginContext.reflect.provide('agentLoopControl', controller.agentLoopControl)
  const notificationBinding = notificationCenterForDocument(document)?.bind({
    key: agentLoopOptions.ownerKey,
    pluginId: controller.item.id,
    active: () => agentLoopOptions.active() && runtimeScope.activeControllers()().includes(controller),
    presentation: () => {
      const plugin = runtimeScope.publicSnapshot()().plugins.find(item =>
        item.id === controller.item.id && item.source === controller.identity.source
      )
      return {
        name: plugin?.name ?? controller.manifest.name ?? controller.item.id,
        ...(plugin?.icon ? { icon: plugin.icon } : {}),
      }
    },
    canOpen: () =>
      runtimeScope.routeService?.snapshot().routes.some(item =>
        item.owner === controller.item.id && item.valid && item.authorized && !item.definition.path.includes(':')
      ) ?? false,
    open: async () => {
      const route = runtimeScope.routeService?.snapshot().routes.find(item =>
        item.owner === controller.item.id && item.valid && item.authorized && !item.definition.path.includes(':')
      )
      if (!route || !runtimeScope.routeService) throw new Error('Plugin page unavailable')
      await runtimeScope.routeService.navigateFor(controller.item.id, { id: route.id })
    },
  })
  if (notificationBinding) {
    const release = pluginContext.reflect.provide('notifications', notificationBinding.api)
    controller.unregisterNotifications = () => {
      release()
      notificationBinding.dispose()
    }
  }
  controller.unregisterDialogs = installPluginDialogs(pluginContext, document, {
    key: agentLoopOptions.ownerKey,
    name: () => controller.manifest.name ?? controller.item.id,
    active: () => agentLoopOptions.active() && runtimeScope.activeControllers()().includes(controller),
  }, notificationBinding?.api)
  installPluginProfileSurfaces(pluginContext, controller, document, agentLoopOptions)
  controller.documentsClient = documentsClient
  controller.unregisterDocuments = pluginContext.reflect.provide('documents', documentsClient)
  const managedServices = runtimeScope.managedServiceBridge()?.bind({
    pluginId: controller.item.id,
    pluginGeneration: runtimeScope.moduleGenerationOf()!(controller),
  })
  const modelProviderBinding = runtimeScope.modelProviders()!.bind(
    controller.item.id,
    runtimeScope.moduleGenerationOf()!(controller),
    () => controller.principalLive,
  )
  const unprovideModelProviders = pluginContext.reflect.provide('modelProviders', modelProviderBinding.facade)
  controller.unregisterModelProviders = async () => {
    modelProviderBinding.dispose()
    await unprovideModelProviders()
  }
  const startupOwner = {
    pluginId: controller.item.id,
    pluginGeneration: runtimeScope.moduleGenerationOf()!(controller),
  }
  const startup = runtimeScope.managedServiceBridge()?.bindStartup(startupOwner)
  const unprovideStartup = startup === undefined ? undefined : pluginContext.reflect.provide('startup', startup)
  const unprovideManagedServices = managedServices === undefined
    ? undefined
    : pluginContext.reflect.provide('managedServices', managedServices)
  controller.unregisterManagedServices = async () => {
    runtimeScope.managedServiceBridge()?.disposeStartupOwner(startupOwner)
    await unprovideStartup?.()
    await unprovideManagedServices?.()
  }
  let activatingPlugin = false
  try {
    const owner = runtimeScope.agentSessionRuntime.ownerFromContext(pluginContext)
    const entityPrincipal = runtimeScope.entityPrincipalBindings()!.get(JSON.stringify([
      controller.identity.source,
      controller.identity.id,
      runtimeScope.moduleGenerationOf()!(controller),
    ]))
    const unregisterNativeSessionOwner = registerNativeSessionOwner(
      owner,
      entityPrincipal,
      () => controller.principalLive,
      runtimeScope.metadata()?.nativeOwnerPermissionReview === true
        && controller.manifest.schemaVersion !== 1
        && controller.manifest.capabilities.some(item => isAgentRuntimePermission(item.name))
        ? sessionIds => {
          try {
            if (controller.principalLive) {
              runtimeScope.broker()?.observeOwnerAgentSessions(controller.identity, sessionIds)
            }
          } catch { /* The owner or plugin generation may have changed. */ }
        }
        : undefined,
    )
    installPluginTransports(pluginContext, controller, {
      diagnostic: (_, message) =>
        runtimeScope.pluginConsole()!.diagnostic(controller.principal, 'http.transport', message),
      authorizeWork: async () => {
        const broker = runtimeScope.broker()!, generation = runtimeScope.moduleGenerationOf()!(controller)
        const fence = broker.usageFence(controller.identity, generation)
        return fence() && await broker.authorizeUsage(controller.identity) && fence()
          && broker.usageAllowed(controller.identity)
      },
      development: () =>
        runtimeScope.broker()!.isLocalDevelopment(
          controller.identity,
          runtimeScope.moduleGenerationOf()!(controller),
          controller.generationView,
        ),
      workPermissionFence: () =>
        runtimeScope.broker()!.usageOperationFence(
          controller.identity,
          runtimeScope.moduleGenerationOf()!(controller),
        ),
      subscribeWorkPermission: listener => runtimeScope.broker()!.subscribe(listener),
      bridge: runtimeScope.ownerDocumentBridge(),
      principal: entityPrincipal,
      active: () => controller.principalLive,
      configuredOrigins: () =>
        runtimeScope.configuration()!.configuredHttpOrigins(controller.item.id, controller.generationView),
    })
    const tools = installAgentTools(pluginContext, {
      bridge: runtimeScope.ownerDocumentBridge()!,
      principal: entityPrincipal,
      active: () => controller.principalLive,
      ownsSession: sessionId => {
        const current = runtimeScope.agentSessionRuntime.ownerForSession(sessionId)
        return current?.pluginId === owner.pluginId && current.generation === owner.generation
      },
    })
    controller.unregisterAgentTools = () => {
      tools.dispose()
      unregisterNativeSessionOwner()
    }
    const injected = new Set(pluginInject(module))
    const needsAgentAdmission = controller.manifest.capabilities.some(item => isAgentRuntimePermission(item.name))
      || AGENT_ADMISSION_INJECT_NAMES.some(name => injected.has(name))
    controller.entityRegistryFiber = pluginContext.plugin(CordisXEntityRegistryServiceV1, {
      ...(runtimeScope.desktopAgentSessionTransport()?.executionProjects === undefined
        ? {}
        : { projects: runtimeScope.desktopAgentSessionTransport()!.executionProjects! }),
      resolveProject: (context, project) => nativeAgentTaskClient(owner).resolveProjectContext(context, project),
      bridge: runtimeScope.ownerDocumentBridge()!,
      principal: entityPrincipal,
      profileId: runtimeScope.metadata()!.profileId,
      pluginGeneration: entityPrincipal?.pluginGeneration ?? owner.generation,
      active: () => controller.principalLive,
    })
    controller.sessionRegistryFiber = pluginContext.plugin(
      CordisXSessionRegistryServiceV1,
      runtimeScope.agentSessionRuntime,
    )
    controller.agentSessionDetailReferenceFiber = pluginContext.plugin(
      CordisXAgentSessionDetailReferenceService,
      runtimeScope.agentSessionRuntime,
    )
    controller.agentDetailNavigationFiber = pluginContext.plugin(
      CordisXAgentDetailNavigationService,
      runtimeScope.agentSessionRuntime,
    )
    controller.approvalServiceFiber = pluginContext.plugin(CordisXApprovalServiceV1, runtimeScope.agentSessionRuntime)
    const parallelFibers: Fiber[] = [
      controller.sessionRegistryFiber,
      controller.agentSessionDetailReferenceFiber,
      controller.agentDetailNavigationFiber,
      controller.approvalServiceFiber,
    ]
    if (needsAgentAdmission) {
      for (const [fiberKey, ServiceClass] of AGENT_ADMISSION_FIBER_BINDINGS) {
        const fiber = pluginContext.plugin(ServiceClass, runtimeScope.agentSessionRuntime)
        controller[fiberKey] = fiber
        parallelFibers.push(fiber)
      }
    }
    await controller.entityRegistryFiber
    const entityRegistry = (pluginContext as unknown as {
      readonly entities: EntityRegistry
    }).entities
    installAgentTasks(pluginContext, {
      ...(runtimeScope.desktopAgentSessionTransport()?.executionProjects === undefined
        ? {}
        : { projects: runtimeScope.desktopAgentSessionTransport()!.executionProjects! }),
      runtime: runtimeScope.agentSessionRuntime,
      entities: entityRegistry,
      tools,
      active: () => controller.principalLive,
    })
    controller.agentRegistryFiber = pluginContext.plugin(CordisXAgentRegistryServiceV1, {
      runtime: runtimeScope.agentSessionRuntime,
      entities: entityRegistry,
    })
    await Promise.all([controller.agentRegistryFiber, ...parallelFibers])
    signal?.throwIfAborted()
    runtimeScope.pluginConsole()!.lifecycle(
      controller.principal,
      controller.activation === 1 ? 'activate' : 'reload',
      'Plugin activation started',
    )
    activatingPlugin = true
    controller.fiber = pluginContext.plugin(
      pluginFromModule(module),
      runtimeScope.configuration()!.get(controller.item.id, runtimeScope.generationVisibility()!.view(pluginContext)),
    )
    await controller.fiber
    signal?.throwIfAborted()
    // Cordis publishes FiberState as a const enum (ACTIVE = 2) so the value is
    // inlined at compile time. When a plugin fails to activate because an
    // inject is missing, the fiber settles in FAILED/LOADING without throwing;
    // surface the unavailable injects to make the failure actionable.
    const fiber = controller.fiber
    if (fiber === undefined) {
      throw new Error('plugin activation fiber is unavailable')
    }
    const CORDIS_FIBER_ACTIVE = 2
    if (fiber.state !== CORDIS_FIBER_ACTIVE) {
      const missing = Object.keys(fiber.inject).filter(name => fiber.ctx.reflect.get(name) === undefined)
      throw new Error(
        `plugin dependencies are unavailable${missing.length === 0 ? '' : `: ${missing.join(', ')}`}`,
      )
    }
    runtimeScope.agentRouteScopes()!.validateInstalledRoutes(owner)
    controller.status = 'active'
    controller.activationState = 'activated'
    runtimeScope.pluginConsole()!.lifecycle(
      controller.principal,
      controller.activation === 1 ? 'activate' : 'reload',
      'Plugin activation completed',
    )
    delete controller.error
    delete controller.blockedReason
    runtimeScope.rememberRegistrations()!(controller.item.id)
  } catch (error) {
    controller.status = 'failed'
    controller.activationState = 'activated'
    controller.error = errorMessage(error)
    runtimeScope.pluginConsole()!.diagnostic(
      controller.principal,
      'plugin.activation',
      'Plugin activation failed',
      error,
    )
    await controller.fiber?.dispose()
    delete controller.fiber
    await controller.agentPageFreshRoomNavigationFiber?.dispose()
    delete controller.agentPageFreshRoomNavigationFiber
    await controller.agentPageAdmissionRouteReservationFiber?.dispose()
    delete controller.agentPageAdmissionRouteReservationFiber
    await controller.agentPageAdmissionRouteDeclarationFiber?.dispose()
    delete controller.agentPageAdmissionRouteDeclarationFiber
    await controller.agentPageAdmissionReservationFiber?.dispose()
    delete controller.agentPageAdmissionReservationFiber
    await controller.agentPageAdmissionTargetFiber?.dispose()
    delete controller.agentPageAdmissionTargetFiber
    await controller.agentAdmissionBootstrapRouteReservationFiber?.dispose()
    delete controller.agentAdmissionBootstrapRouteReservationFiber
    await controller.agentAdmissionBootstrapRouteDeclarationFiber?.dispose()
    delete controller.agentAdmissionBootstrapRouteDeclarationFiber
    await controller.agentAdmissionBootstrapReservationFiber?.dispose()
    delete controller.agentAdmissionBootstrapReservationFiber
    await controller.agentAdmissionBootstrapTargetFiber?.dispose()
    delete controller.agentAdmissionBootstrapTargetFiber
    await controller.agentAdmissionBootstrapRoomReservationFiber?.dispose()
    delete controller.agentAdmissionBootstrapRoomReservationFiber
    await controller.agentAdmissionBootstrapRoomTargetFiber?.dispose()
    delete controller.agentAdmissionBootstrapRoomTargetFiber
    await controller.agentAdmissionTargetReservationFiber?.dispose()
    delete controller.agentAdmissionTargetReservationFiber
    await controller.agentAdmissionTargetOriginFiber?.dispose()
    delete controller.agentAdmissionTargetOriginFiber
    await controller.agentAdmissionReservationFiber?.dispose()
    delete controller.agentAdmissionReservationFiber
    await controller.approvalServiceFiber?.dispose()
    delete controller.approvalServiceFiber
    await controller.agentDetailNavigationFiber?.dispose()
    delete controller.agentDetailNavigationFiber
    await controller.agentSessionDetailReferenceFiber?.dispose()
    delete controller.agentSessionDetailReferenceFiber
    await controller.sessionRegistryFiber?.dispose()
    delete controller.sessionRegistryFiber
    await controller.agentRegistryFiber?.dispose()
    delete controller.agentRegistryFiber
    await controller.entityRegistryFiber?.dispose()
    delete controller.entityRegistryFiber
    controller.unregisterAgentSessionMigration?.()
    delete controller.unregisterAgentSessionMigration
    agentLoopClient.dispose()
    delete controller.agentLoopClient
    await disposePluginTransports(controller)
    controller.unregisterDialogs?.()
    delete controller.unregisterDialogs
    controller.unregisterNotifications?.()
    delete controller.unregisterNotifications
    await disposePluginProfileSurfaces(controller)
    controller.agentLoopControl?.dispose()
    await controller.unregisterAgentLoopControl?.()
    delete controller.agentLoopControl
    delete controller.unregisterAgentLoopControl
    await controller.unregisterAgentLoop?.()
    delete controller.unregisterAgentLoop
    documentsClient.dispose()
    delete controller.documentsClient
    controller.unregisterAgentTools?.()
    delete controller.unregisterAgentTools
    await controller.unregisterDocuments?.()
    delete controller.unregisterDocuments
    await controller.unregisterManagedServices?.()
    delete controller.unregisterManagedServices
    await controller.unregisterModelProviders?.()
    delete controller.unregisterModelProviders
    connectorClient.dispose()
    delete controller.connectorClient
    await controller.unregisterConnector?.()
    delete controller.unregisterConnector
    runtimeScope.retirePrincipal()!(controller, 'Plugin disposed after activation failure')
    throw activatingPlugin ? new PluginActivationFailure(error) : error
  }
}
