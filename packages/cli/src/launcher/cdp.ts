import { nativeMainDocumentUrl } from '../native-main-document.js'
import type { StartupCdpTransport } from './startup-cdp-transport.js'
import { bindDiagnostic, diagnosticError, diagnosticRef } from '../diagnostics/context.js'
import type { CordisXPluginActivationRecordV1 } from '../plugin-lifecycle-contracts.js'
import { CdpPluginLifecycleRuntime } from './cdp-plugin-lifecycle-runtime.js'
import { install } from './cdp-installation.js'
import { CdpInstallationTargetRetiredError } from './cdp-installation-cleanup.js'
import { createCdpInstallationDeadline } from './cdp-installation-deadline.js'
import { observeCdpTargetRetirement } from './cdp-target-retirement.js'
import * as support from './cdp-installation-support.js'
import type { CdpTarget } from './cdp-session.js'
import { classifyOwnedInstallRetry } from './cdp-startup-retry.js'
import type { NativeSubmissionInstallation } from './native-submission-composition.js'
import type { StartupNavigationHandoff } from '../shortcuts/startup-cover.js'
import type { RemotePluginLifecycleBinding } from './remote-plugin-lifecycle-cdp.js'
import { NativeTargetNavigationGrace } from './native-target-navigation.js'
import {
  type ProductionGraphBootstrap,
  type ProductionGraphOperations,
  promoteProductionGraph,
  refreshProductionGraphBootstraps,
} from './production-graph-admission.js'

export { CdpPluginLifecycleRuntime } from './cdp-plugin-lifecycle-runtime.js'
export { CdpLifecycleRequestGate } from './production-graph-admission.js'
export {
  iconThemePreferenceDeliveryEvaluation,
  RENDERER_DISPOSE_EXPRESSION,
  resolveCdpInjectionTimeoutMs,
  serviceConfigResponseEvaluation,
} from './cdp-installation-support.js'
export { runtimeEvaluationException } from './cdp-session.js'
export type { CdpTarget } from './cdp-session.js'

async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, milliseconds)
    signal?.addEventListener('abort', finish, { once: true })
    if (signal?.aborted === true) finish()
  })
}

/** Read the current Electron target table from the loopback debugging endpoint. */
export async function listTargets(port: number): Promise<CdpTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) })
  if (!response.ok) throw new Error(`CDP target list returned HTTP ${response.status}`)
  const value = await response.json() as unknown
  if (!Array.isArray(value)) throw new Error('CDP target list is not an array')
  return value.filter((item): item is CdpTarget => {
    return item !== null && typeof item === 'object' && typeof (item as CdpTarget).id === 'string'
  })
}

function injectable(target: CdpTarget): boolean {
  return target.type === 'page'
    && typeof target.webSocketDebuggerUrl === 'string'
    && !target.url.startsWith('devtools://')
    && !(target.url.startsWith('app://-/index.html') && !nativeMainDocumentUrl(target.url))
}

function nativeAppTarget(target: CdpTarget): boolean {
  return target.url === 'app://-' || target.url.startsWith('app://-/')
}

function nativeWorkspaceTarget(target: CdpTarget): boolean {
  return nativeAppTarget(target) && nativeMainDocumentUrl(target.url)
}

function targetScore(target: CdpTarget): number {
  const label = `${target.title} ${target.url}`.toLowerCase()
  return label.includes('codex') ? 10 : label.includes('chatgpt') ? 5 : 0
}

/** Select only renderer pages visibly associated with Codex/ChatGPT for initial admission. */
export function injectableTargets(targets: readonly CdpTarget[]): CdpTarget[] {
  const pages = targets.filter(injectable).sort((left, right) => targetScore(right) - targetScore(left))
  return pages.filter(target => targetScore(target) > 0)
}

function sameNativeAppOrigin(left: CdpTarget, right: CdpTarget): boolean {
  if (!nativeAppTarget(left) || !nativeAppTarget(right)) return false
  try {
    const leftUrl = new URL(left.url)
    const rightUrl = new URL(right.url)
    return leftUrl.protocol === rightUrl.protocol
      && leftUrl.hostname === rightUrl.hostname
      && leftUrl.port === rightUrl.port
  } catch {
    return false
  }
}

function matchesInstalledTarget(
  target: CdpTarget,
  installed: support.InstalledScript | undefined,
): boolean {
  return installed !== undefined
    && injectable(target)
    && installed.target.id === target.id
    && installed.target.webSocketDebuggerUrl === target.webSocketDebuggerUrl
    && !installed.session.isClosed()
    && (!nativeAppTarget(installed.target) || sameNativeAppOrigin(installed.target, target))
}

function retainInstalledNativeTarget(
  target: CdpTarget,
  installed: support.InstalledScript | undefined,
): boolean {
  return installed !== undefined
    && nativeAppTarget(installed.target)
    && nativeAppTarget(target)
    && matchesInstalledTarget(target, installed)
}

export interface WatchInjectionOptions {
  readonly nativeSubmission?: NativeSubmissionInstallation
  /** Opt-in Vite development only: allow loopback modules, await boot, restore on exit. */
  readonly viteDevelopment?: boolean
  /** Host-owned launch-scoped immutable plugin module origin. */
  readonly pluginArtifactOrigin?: string
  /** Production composition contains at least one immutable loopback module graph. */
  readonly hasLoopbackGraph?: boolean
  /** Production compatibility reload is restricted to a Host process launched by this watcher. */
  readonly launcherOwnedNativeTarget?: boolean
  /** Actual launched child exit, never inferred from an unavailable CDP endpoint. */
  readonly ownedHostExited?: () => boolean
  /** Exact main-agent-proven seed target whose original app navigation remains held. */
  readonly startupNavigation?: Promise<StartupNavigationHandoff | undefined>
  /** Rebuild the exact current last-good renderer before the first production browser graph is admitted. */
  readonly productionGraphBootstrap?: (
    active: CordisXPluginActivationRecordV1,
    registryEpoch: number,
  ) => Promise<ProductionGraphBootstrap>
  readonly port: number
  /** Latest immutable bootstrap. Existing renderers are never reinjected when it changes. */
  readonly source: string | (() => string)
  /** Bootstrap for future fresh documents; current live documents use `source`. */
  readonly newDocumentSource?: string | (() => string)
  readonly signal: AbortSignal
  readonly onStatus?: (message: string) => void
  /** Called after the first workspace renderer accepts the CordisX bootstrap. */
  readonly onReady?: () => void | Promise<void>
  /** Host-private notification after every installed renderer was removed successfully. */
  readonly onCleanupConfirmed?: () => void
  readonly providerFleet?: support.ProviderFleet
  readonly providerBridgeToken?: string
  readonly agentHistoryHost?: support.CodexAgentHistoryHost
  readonly agentHistoryBridgeToken?: string
  readonly configBridge?: support.ConfigBridgeHandler
  readonly ownerDocuments?: support.OwnerDocumentBridgeHandler
  readonly remoteOwnerDocuments?: {
    readonly request: (payload: unknown) => Promise<unknown>
    readonly platformTasks?: (payload: string) => Promise<unknown>
    readonly agentTools?: import('./plugin-agent-tools.js').PluginAgentToolAuthority
  }
  readonly remoteMarketplaceArtifact?: import('./marketplace-artifact-cdp.js').RemoteMarketplaceArtifactBinding
  readonly serviceConfigBridge?: support.ServiceConfigBridgeHandler
  readonly channelCredentialBridge?: support.ChannelCredentialBridgeHandler
  readonly channelActionsBridge?: support.ChannelActionsBridgeHandler
  readonly agentContext?: import('./agent-context-cdp.js').AgentContextCdpOptions
  readonly permissionPersistence?: support.PermissionPersistenceContext
  readonly iconThemePreferencePersistence?: support.IconThemePreferencePersistenceContext
  /** Host-private injection seam for profile-wide launcher integration tests. */
  readonly iconThemePreferenceBroadcastHub?: support.IconThemePreferenceBroadcastHub
  readonly pluginLifecycle?: {
    readonly handler: support.PluginLifecycleBridgeHandler
    readonly runtime: CdpPluginLifecycleRuntime
  }
  /** Lifecycle authority is in a separate service; this process owns only its native CDP fleet. */
  readonly remotePluginLifecycle?: RemotePluginLifecycleBinding & { readonly runtime: CdpPluginLifecycleRuntime }
  readonly pluginManagement?: support.PluginManagementBridgeHandler
  /** Host-private generation plane used by `cordisx dev`; it installs no public lifecycle binding. */
  readonly developmentRuntime?: CdpPluginLifecycleRuntime
  readonly publisherGrant?: support.PublisherGrantBridgeHandler
  readonly certifiedPermission?: Readonly<{
    authority: support.CertifiedPermissionSnapshotSource
    token: string
    profileId: string
    runtimeGeneration: string
  }>
  readonly managedServiceUI?: {
    readonly handleBindingValue: (value: string, documentSignal?: AbortSignal) => Promise<Record<string, unknown>>
    readonly transport?: StartupCdpTransport
  }
}

/** Track every current Codex page and keep one removable bootstrap installed per target. */
export async function watchAndInject(options: WatchInjectionOptions): Promise<void> {
  const diagnostic = bindDiagnostic()
  if (options.pluginLifecycle && options.remotePluginLifecycle) throw new Error('plugin lifecycle owner is ambiguous')
  const lifecycleRuntime = options.pluginLifecycle?.runtime ?? options.remotePluginLifecycle?.runtime
  if (options.nativeSubmission !== undefined && options.launcherOwnedNativeTarget !== true) {
    throw new Error('Native submission requires a launcher-owned target')
  }
  if (options.hasLoopbackGraph === true && options.pluginArtifactOrigin === undefined) {
    throw new Error('production loopback graph requires its exact artifact origin')
  }
  if (options.hasLoopbackGraph === true && options.launcherOwnedNativeTarget !== true) {
    throw new Error('production loopback graph compatibility requires a launcher-owned native target')
  }
  if (options.pluginArtifactOrigin !== undefined) {
    const artifactOrigin = new URL(options.pluginArtifactOrigin)
    if (
      artifactOrigin.protocol !== 'http:' || artifactOrigin.hostname !== '127.0.0.1'
      || artifactOrigin.pathname !== '/' || artifactOrigin.search !== '' || artifactOrigin.hash !== ''
    ) {
      throw new Error('plugin artifact origin must be an exact IPv4 loopback HTTP origin')
    }
  }
  const installed = new Map<string, support.InstalledScript>()
  const nativeNavigation = new NativeTargetNavigationGrace()
  let startupNavigation: StartupNavigationHandoff | undefined
  let startupNavigationPending = startupNavigation !== undefined
  const startupStages = new Set<string>()
  let priorStage: string | undefined
  let priorStageAt = performance.now()
  const startupStage = (stage: string): void => {
    if (startupStages.has(stage)) return
    startupStages.add(stage)
    const now = performance.now()
    if (priorStage) {
      diagnostic({ event: 'startup-stage-end', phase: priorStage, elapsedMs: Math.round(now - priorStageAt) })
    }
    diagnostic({ event: 'startup-stage-start', phase: stage })
    priorStage = stage
    priorStageAt = now
    options.onStatus?.(stage)
  }
  const ownedHostExited = (): boolean =>
    options.launcherOwnedNativeTarget === true
    && options.ownedHostExited?.() === true
  const viteLoopbackPermissions = new support.ViteLoopbackPermissionCoordinator(options.port, ownedHostExited)
  const hostMutationGate = new support.CdpLifecycleRequestGate()
  let fatalProductionGraphError: unknown
  let latestProductionBootstrap: ProductionGraphBootstrap | undefined
  const latchProductionGraphError = (error: unknown): void => {
    fatalProductionGraphError ??= error
  }
  const productionGraphOperations: ProductionGraphOperations<support.InstalledScript> = {
    injectionTimeoutMs: support.CDP_INJECTION_TIMEOUT_MS,
    permissions: viteLoopbackPermissions,
    signal: options.signal,
    mutateDocumentScript: async (session, method, params, signal) =>
      await support.abortable(session.send(method, params, support.CDP_INJECTION_TIMEOUT_MS), signal),
    isNativeTarget: target => nativeAppTarget(target as CdpTarget),
    replace: (current, replacement) => {
      installed.set(current.target.id, { ...current, ...replacement })
    },
    disposeRenderer: async record => {
      await support.evaluateRuntimeOperation(
        record.session,
        support.RENDERER_DISPOSE_EXPRESSION,
        support.CDP_INJECTION_TIMEOUT_MS,
      )
    },
    waitForBootstrap: async (record, installId, deadline, signal) => {
      await support.waitForProductionBootstrap(record.session, installId, deadline, signal)
    },
  }
  const iconThemePreferenceBroadcast = options.iconThemePreferencePersistence === undefined
    ? undefined
    : options.iconThemePreferenceBroadcastHub ?? new support.IconThemePreferenceBroadcastHub(
      options.iconThemePreferencePersistence.appId,
      options.iconThemePreferencePersistence.profileId,
    )
  if (iconThemePreferenceBroadcast !== undefined && options.iconThemePreferencePersistence !== undefined) {
    iconThemePreferenceBroadcast.assertScope(options.iconThemePreferencePersistence)
  }
  if (lifecycleRuntime !== undefined) {
    if (options.hasLoopbackGraph === true) lifecycleRuntime.markBrowserGraphTransportReady()
    lifecycleRuntime.setBrowserGraphTerminalError(latchProductionGraphError)
    lifecycleRuntime.setBrowserGraphAdmission(
      options.launcherOwnedNativeTarget !== true
        || options.pluginArtifactOrigin === undefined
        || options.productionGraphBootstrap === undefined
        ? undefined
        : async input =>
          await hostMutationGate.exclusive(async () => {
            const records = input.sessions.map(session =>
              [...installed.values()].find(record => record.session === session)
            )
            if (records.some(record => record === undefined)) {
              throw new Error('browser graph admission renderer set is stale')
            }
            const bootstrap = await options.productionGraphBootstrap!(input.active, input.expectedRegistryEpoch)
            try {
              const promotion = await promoteProductionGraph(
                records as support.InstalledScript[],
                bootstrap,
                productionGraphOperations,
              )
              return {
                commit: () => {
                  latestProductionBootstrap = bootstrap
                },
                rollback: async () => {
                  try {
                    await promotion.rollback()
                  } catch (error) {
                    latchProductionGraphError(error)
                    throw error
                  }
                },
              }
            } catch (error) {
              if (
                error instanceof AggregateError
                && error.message.includes('compensation was incomplete')
              ) latchProductionGraphError(error)
              throw error
            }
          }),
    )
    lifecycleRuntime.setBrowserGraphBootstrapRefresh(
      options.launcherOwnedNativeTarget !== true
        || options.pluginArtifactOrigin === undefined
        || options.productionGraphBootstrap === undefined
        ? undefined
        : async (active, registryEpoch) =>
          await hostMutationGate.exclusive(async () => {
            const bootstrap = await options.productionGraphBootstrap!(active, registryEpoch)
            try {
              await refreshProductionGraphBootstraps(
                [...installed.values()],
                bootstrap,
                productionGraphOperations,
              )
              latestProductionBootstrap = bootstrap
            } catch (error) {
              if (
                error instanceof AggregateError
                && error.message.includes('compensation was incomplete')
              ) latchProductionGraphError(error)
              throw error
            }
          }),
    )
  }
  let watcherFailure: unknown
  let retryCount = 0
  let retryFingerprint: string | undefined
  let readinessFailure:
    | Readonly<{ error: unknown; attemptedReloadTarget: 'Vite' | 'production' | undefined }>
    | undefined
  const readinessOperations = new Set<Promise<void>>()
  let readinessTail = Promise.resolve()
  let ownedWorkspaceInstalled = false
  const retiredStartupTargets = new Set<string>()
  let startupTransientRetries = 0
  const secondaryTargetRetries = new Map<string, number>()
  const skippedSecondaryTargets = new Set<string>()
  let startupInstallationDeadline: number | undefined
  let awaitingStartupReplacement = false
  const beginReadiness = (
    target: CdpTarget,
    attemptedReloadTarget: 'Vite' | 'production' | undefined,
  ): void => {
    let operation!: Promise<void>
    operation = readinessTail
      .then(async () => {
        if (readinessFailure !== undefined) return
        // A detached helper can finish while the actual workspace is still
        // booting or about to fail. It cannot publish an owned native launch as ready.
        if (
          options.launcherOwnedNativeTarget !== true || !nativeAppTarget(target)
          || nativeWorkspaceTarget(target)
        ) await options.onReady?.()
        options.onStatus?.(`injected target ${target.id} (${target.title || target.url})`)
      })
      .catch(error => {
        readinessFailure ??= { error, attemptedReloadTarget }
      })
      .finally(() => readinessOperations.delete(operation))
    readinessTail = operation
    readinessOperations.add(operation)
  }
  let watcherStage:
    | 'poll'
    | 'graph-terminal'
    | 'target-list'
    | 'target-retired-cleanup'
    | 'target-reconnect-cleanup'
    | 'installation'
    | 'readiness' = 'poll'
  const lifecycle = (event: 'watcher-failed' | 'watcher-cleanup-started'): void => {
    diagnostic({ event, phase: watcherStage, aborted: options.signal.aborted, count: installed.size })
    options.onStatus?.(`lifecycle ${
      JSON.stringify({
        event,
        at: Date.now(),
        launcherPid: process.pid,
        stage: watcherStage,
        aborted: options.signal.aborted,
        installedTargets: installed.size,
        closedSessions: [...installed.values()].filter(record => record.session.isClosed()).length,
      })
    }`)
  }
  try {
    while (!options.signal.aborted) {
      let attemptedReloadTarget: 'Vite' | 'production' | undefined
      let attemptedTarget: CdpTarget | undefined
      try {
        await hostMutationGate.exclusive(async () => {
          if (readinessFailure !== undefined) {
            watcherStage = 'readiness'
            attemptedReloadTarget = readinessFailure.attemptedReloadTarget
            throw readinessFailure.error
          }
          if (fatalProductionGraphError !== undefined) {
            watcherStage = 'graph-terminal'
            attemptedReloadTarget = 'production'
            throw fatalProductionGraphError
          }
          if (awaitingStartupReplacement) {
            if (ownedHostExited()) {
              attemptedReloadTarget = 'production'
              throw new Error('Owned Host exited before its native workspace was available')
            }
            if (Date.now() >= startupInstallationDeadline!) {
              attemptedReloadTarget = 'production'
              throw new Error('Owned native workspace replacement exceeded the renderer installation deadline')
            }
          }
          watcherStage = 'target-list'
          const browserGraphTransport = options.hasLoopbackGraph === true
            || lifecycleRuntime?.requiresBrowserGraphTransport() === true
          const waitingForFirstWorkspace = browserGraphTransport && options.launcherOwnedNativeTarget === true
            && !ownedWorkspaceInstalled && !awaitingStartupReplacement
          if (waitingForFirstWorkspace) {
            if (ownedHostExited()) {
              attemptedReloadTarget = 'production'
              throw new Error('Owned Host exited before its native workspace was available')
            }
            if (startupInstallationDeadline !== undefined && Date.now() >= startupInstallationDeadline) {
              attemptedReloadTarget = 'production'
              throw new Error('Owned native workspace did not appear before the renderer installation deadline')
            }
          }
          if (startupNavigation === undefined && options.startupNavigation !== undefined) {
            startupStage('startup-handoff-wait')
            startupNavigation = await support.abortable(options.startupNavigation, options.signal)
            startupStage('startup-handoff-ready')
            startupNavigationPending = true
          }
          startupStage('target-list-start')
          const listedTargets = await listTargets(options.port)
          startupStage('target-list-ready')
          if (options.signal.aborted) return
          const listedIds = new Set(listedTargets.map(target => target.id))
          for (const targetId of secondaryTargetRetries.keys()) {
            if (!listedIds.has(targetId)) secondaryTargetRetries.delete(targetId)
          }
          for (const targetId of skippedSecondaryTargets) {
            if (!listedIds.has(targetId)) skippedSecondaryTargets.delete(targetId)
          }
          const navigatingNative = nativeNavigation.retain(listedTargets, installed)
          const candidates = injectableTargets(listedTargets).filter(target =>
            !retiredStartupTargets.has(target.id) && !skippedSecondaryTargets.has(target.id)
          )
          const pendingStartupNavigation = startupNavigationPending ? startupNavigation : undefined
          let startupSeed: CdpTarget | undefined
          if (pendingStartupNavigation !== undefined) {
            startupSeed = listedTargets.find(target =>
              target.id === pendingStartupNavigation.target.id
              && target.type === 'page'
              && target.webSocketDebuggerUrl === pendingStartupNavigation.target.webSocketDebuggerUrl
              && target.url.startsWith('data:text/html;charset=utf-8,')
            )
            if (startupSeed !== undefined) {
              const admittedStartup = { ...startupSeed, url: pendingStartupNavigation.target.url }
              const existingIndex = candidates.findIndex(target => target.id === startupSeed!.id)
              if (existingIndex === -1) candidates.unshift(admittedStartup)
              else candidates[existingIndex] = admittedStartup
            } else if (!listedTargets.some(target => target.id === pendingStartupNavigation.target.id)) {
              throw new Error('Owned startup target disappeared before activation')
            } else {
              throw new Error('Owned startup target identity changed before activation')
            }
          }
          const candidateIds = new Set(candidates.map(target => target.id))
          for (const target of listedTargets) {
            if (candidateIds.has(target.id) || !retainInstalledNativeTarget(target, installed.get(target.id))) continue
            candidates.push(target)
            candidateIds.add(target.id)
          }
          let targets = options.viteDevelopment === true || browserGraphTransport
            ? candidates.filter(nativeAppTarget)
            : candidates
          if (options.launcherOwnedNativeTarget === true) {
            // Helper documents use the same title as the workspace and CDP does
            // not order them. Their bootstrap must not occupy the serial install
            // slot before the owned workspace has had its first installation.
            targets = targets.filter(target =>
              ownedWorkspaceInstalled || !nativeAppTarget(target) || nativeWorkspaceTarget(target)
            ).sort((left, right) => Number(nativeWorkspaceTarget(right)) - Number(nativeWorkspaceTarget(left)))
          }
          if (waitingForFirstWorkspace && targets.length === 0) {
            startupInstallationDeadline ??= Date.now() + support.CDP_INJECTION_TIMEOUT_MS
            startupStage('initial-native-workspace-wait')
          } else if (
            browserGraphTransport && candidates.length > 0 && targets.length === 0 && navigatingNative.size === 0
            && !awaitingStartupReplacement
          ) {
            attemptedReloadTarget = 'production'
            throw new Error('production loopback graph requires a native app:// renderer target')
          }
          const live = new Set([...targets.map(target => target.id), ...navigatingNative])
          for (const [id, record] of installed) {
            await record.session.isResponsive()
            if (live.has(id)) continue
            watcherStage = 'target-retired-cleanup'
            await support.uninstall(
              record,
              viteLoopbackPermissions,
              ownedHostExited,
              !listedTargets.some(target => target.id === id),
            )
            installed.delete(id)
          }
          for (const target of targets) {
            const current = installed.get(target.id)
            if (matchesInstalledTarget(target, current)) continue
            let stale: support.InstalledScript | undefined
            if (current !== undefined) {
              watcherStage = 'target-reconnect-cleanup'
              await support.uninstall(current, viteLoopbackPermissions, ownedHostExited)
              installed.delete(target.id)
              stale = current
            }
            const provider = options.providerFleet === undefined || options.providerBridgeToken === undefined
              ? undefined
              : { fleet: options.providerFleet, token: options.providerBridgeToken }
            const history = options.agentHistoryHost === undefined || options.agentHistoryBridgeToken === undefined
              ? undefined
              : { host: options.agentHistoryHost, token: options.agentHistoryBridgeToken }
            const selectedSource = latestProductionBootstrap?.source
              ?? (typeof options.source === 'string'
                ? options.source
                : options.source())
            const selectedNewDocumentSource = latestProductionBootstrap === undefined
              ? options.newDocumentSource === undefined
                ? undefined
                : typeof options.newDocumentSource === 'string'
                ? options.newDocumentSource
                : options.newDocumentSource()
              : latestProductionBootstrap.newDocumentSource
            if (selectedSource === undefined) {
              throw new Error('current production browser graph bootstrap is unavailable')
            }
            attemptedTarget = target
            attemptedReloadTarget = options.viteDevelopment === true
              ? 'Vite'
              : browserGraphTransport
              ? 'production'
              : undefined
            watcherStage = 'installation'
            diagnostic({
              event: 'cdp-target-admitted',
              phase: 'installation',
              resourceRef: diagnosticRef(target.id),
              debugPort: options.port,
              state: startupSeed?.id === target.id ? 'owned-startup-seed' : 'native-document',
            })
            startupStage('renderer-install-start')
            if (
              options.launcherOwnedNativeTarget === true && nativeWorkspaceTarget(target) && !ownedWorkspaceInstalled
            ) {
              startupInstallationDeadline ??= Date.now() + support.CDP_INJECTION_TIMEOUT_MS
            }
            const activateStartupDocument = startupSeed?.id === target.id && pendingStartupNavigation !== undefined
              ? async (identifier: string): Promise<void> => {
                await pendingStartupNavigation.activate(identifier)
                startupNavigationPending = false
              }
              : undefined
            const installationDeadline = awaitingStartupReplacement
              ? createCdpInstallationDeadline(options.signal, startupInstallationDeadline!)
              : undefined
            const record = await install(
              target,
              selectedSource,
              provider,
              history,
              options.configBridge,
              options.ownerDocuments,
              options.serviceConfigBridge,
              options.channelCredentialBridge,
              options.channelActionsBridge,
              options.permissionPersistence,
              options.iconThemePreferencePersistence,
              iconThemePreferenceBroadcast,
              options.pluginLifecycle,
              options.pluginManagement,
              options.developmentRuntime,
              options.publisherGrant,
              options.certifiedPermission,
              selectedNewDocumentSource,
              stale,
              options.viteDevelopment,
              options.viteDevelopment === true || browserGraphTransport,
              viteLoopbackPermissions,
              installationDeadline?.signal ?? options.signal,
              hostMutationGate,
              options.managedServiceUI,
              nativeWorkspaceTarget(target) ? options.nativeSubmission : undefined,
              activateStartupDocument,
              options.launcherOwnedNativeTarget === true && nativeAppTarget(target)
                ? session => observeCdpTargetRetirement(options.port, target, session)
                : undefined,
              nativeWorkspaceTarget(target) ? options.agentContext : undefined,
              options.remotePluginLifecycle,
              options.remoteOwnerDocuments,
              options.remoteMarketplaceArtifact,
            ).finally(() => installationDeadline?.release())
            installed.set(target.id, record)
            attemptedTarget = undefined
            secondaryTargetRetries.delete(target.id)
            if (nativeWorkspaceTarget(target)) {
              ownedWorkspaceInstalled = true
              awaitingStartupReplacement = false
            }
            beginReadiness(target, attemptedReloadTarget)
          }
        })
        if (retryCount > 0) {
          diagnostic({ event: 'watcher-recovered', phase: watcherStage, count: retryCount })
          retryCount = 0
          retryFingerprint = undefined
        }
      } catch (error) {
        if (options.signal.aborted) {
          if (error instanceof support.CdpInstallationAbortedError) break
          throw error
        }
        const retryDisposition = classifyOwnedInstallRetry({
          error,
          launcherOwnedNativeTarget: options.launcherOwnedNativeTarget === true,
          attemptedReloadTarget,
          attemptedTarget,
          isWorkspaceTarget: nativeWorkspaceTarget,
          ownedWorkspaceInstalled,
          installedCount: installed.size,
          ownedHostExited: ownedHostExited(),
          retiredStartupTargets,
          startupTransientRetries,
          secondaryTargetRetries,
          startupInstallationDeadline,
          now: Date.now(),
        })
        if (retryDisposition !== undefined) {
          if (retryDisposition.kind === 'startup-retired') {
            retiredStartupTargets.add(retryDisposition.target.id)
            awaitingStartupReplacement = true
            if (startupNavigation?.target.id === retryDisposition.target.id) startupNavigationPending = false
            diagnostic({
              event: 'cdp-installation-target-retired',
              phase: 'installation',
              resourceRef: diagnosticRef(retryDisposition.target.id),
              count: retiredStartupTargets.size,
              deadline: startupInstallationDeadline,
            })
          } else if (retryDisposition.kind === 'secondary-retired') {
            diagnostic({
              event: 'cdp-installation-target-retired',
              phase: 'installation',
              resourceRef: diagnosticRef(retryDisposition.target.id),
              state: 'secondary-target',
            })
          } else {
            if (retryDisposition.kind === 'startup-transient') {
              startupTransientRetries += 1
              awaitingStartupReplacement = true
            } else {
              secondaryTargetRetries.set(retryDisposition.target.id, retryDisposition.count!)
            }
            diagnostic({
              event: 'cdp-installation-startup-retry',
              phase: 'installation',
              reason: retryDisposition.reason,
              resourceRef: diagnosticRef(retryDisposition.target.id),
              count: retryDisposition.count,
              ...(retryDisposition.kind === 'secondary-transient' ? { state: 'secondary-target' } : {}),
              ...(retryDisposition.statusCode === undefined ? {} : { statusCode: retryDisposition.statusCode }),
              ...(retryDisposition.kind === 'startup-transient' ? { deadline: startupInstallationDeadline } : {}),
            })
          }
          options.onStatus?.(retryDisposition.statusMessage)
          if (retryDisposition.delayMs !== undefined) await delay(retryDisposition.delayMs, options.signal)
          continue
        }
        const incompleteCleanup = error instanceof AggregateError && error.message.includes('cleanup was incomplete')
        if (
          options.launcherOwnedNativeTarget === true && !ownedHostExited()
          && ownedWorkspaceInstalled && installed.size > 0
          && attemptedTarget !== undefined
          && !installed.has(attemptedTarget.id) && !incompleteCleanup
        ) {
          skippedSecondaryTargets.add(attemptedTarget.id)
          secondaryTargetRetries.delete(attemptedTarget.id)
          diagnostic({
            event: 'cdp-secondary-target-install-skipped',
            phase: 'installation',
            resourceRef: diagnosticRef(attemptedTarget.id),
            ...diagnosticError(error),
          })
          options.onStatus?.(
            `secondary native target ${attemptedTarget.id} failed installation; skipping target while keeping primary workspace active`,
          )
          continue
        }
        if (attemptedReloadTarget !== undefined) {
          throw new AggregateError(
            [error],
            `CordisX ${attemptedReloadTarget} renderer installation failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
        if (error instanceof CdpInstallationTargetRetiredError) throw error
        const detail = diagnosticError(error)
        const fingerprint = `${watcherStage}:${detail.errorCode}:${detail.statusCode ?? ''}`
        retryCount++
        if (fingerprint !== retryFingerprint) {
          diagnostic({ event: 'watcher-retry', phase: watcherStage, count: retryCount, ...detail })
          retryFingerprint = fingerprint
        }
        options.onStatus?.(`waiting for Codex CDP on 127.0.0.1:${options.port}: ${String(error)}`)
      }
      watcherStage = 'poll'
      await delay(750, options.signal)
    }
  } catch (error) {
    diagnostic({
      event: 'watcher-error',
      phase: watcherStage,
      aborted: options.signal.aborted,
      ...diagnosticError(error),
    })
    watcherFailure = error
    lifecycle('watcher-failed')
  } finally {
    if (retryCount > 0) {
      diagnostic({
        event: 'watcher-retry-stopped',
        phase: watcherStage,
        count: retryCount,
        aborted: options.signal.aborted,
      })
    }
    await Promise.allSettled([...readinessOperations])
    if (watcherFailure === undefined && readinessFailure !== undefined) {
      watcherStage = 'readiness'
      watcherFailure = readinessFailure.error
      lifecycle('watcher-failed')
    }
    lifecycle('watcher-cleanup-started')
    const cleanup = await hostMutationGate.closeAndDrain(async () =>
      await Promise.allSettled(
        [...installed.values()].map(record => support.uninstall(record, viteLoopbackPermissions, ownedHostExited)),
      )
    )
    const failures = cleanup.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length > 0) {
      throw new AggregateError(
        watcherFailure === undefined ? failures : [watcherFailure, ...failures],
        `${
          watcherFailure === undefined ? '' : 'CordisX renderer watcher failed before cleanup; '
        }CordisX renderer cleanup failed: ${
          failures.map(error => error instanceof Error ? error.message : String(error)).join('; ')
        }`,
        watcherFailure === undefined ? undefined : { cause: watcherFailure },
      )
    }
    options.onCleanupConfirmed?.()
  }
  if (watcherFailure !== undefined) throw watcherFailure
}
