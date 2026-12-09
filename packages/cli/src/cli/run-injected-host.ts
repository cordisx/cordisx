import path from 'node:path'
import type { ManagedConsoleBrowserLaunch } from '../launcher/managed-console-browser-launch.js'
import { bindDiagnostic, diagnostic } from '../diagnostics/context.js'
import type { ChildProcess } from 'node:child_process'
import type { ConfigBridgeHandler } from '../launcher/config-rpc.js'
import { CdpPluginLifecycleRuntime, watchAndInject, type WatchInjectionOptions } from '../launcher/cdp.js'
import type { ChannelActionsBridgeHandler } from '../launcher/channel-actions-rpc.js'
import type { ChannelCredentialBridgeHandler } from '../launcher/channel-credential-rpc.js'
import type { IconThemePreferencePersistenceContext } from '../launcher/icon-theme-rpc.js'
import type { CertifiedPermissionSnapshotSource } from '../launcher/marketplace-certified-authority.js'
import type { PluginLifecycleBridgeHandler } from '../launcher/plugin-lifecycle-rpc.js'
import type { PluginManagementBridgeHandler } from '../launcher/management-rpc.js'
import type { OwnerDocumentBridgeHandler } from '../launcher/owner-document-rpc.js'
import {
  acquireCodexProfileLaunchLease,
  confirmHiddenCodexOwnership,
  findFreeLoopbackPort,
  type IsolatedCodexProfile,
  launchCodex,
  launchCodexHidden,
  retainProfileLeaseAfterHiddenHostFailure,
  terminateIsolatedCodex,
} from '../launcher/process.js'
import type { PublisherGrantBridgeHandler } from '../launcher/publisher-grant-rpc.js'
import type { ServiceConfigBridgeHandler } from '../launcher/service-config-rpc.js'
import { supportsOwnedMainInspector } from '../shortcuts/dock.js'
import type { ProviderFleet } from '../providers/fleet.js'
import type { CodexAgentHistoryHost } from '../launcher/agent-history.js'
import type { PermissionPersistenceContext } from '../launcher/permission-rpc.js'
import type { CordisXLauncherOptions } from './parse.js'
import { settleInjectedHostCleanup } from './injected-host-cleanup.js'
import { cleanupErrorAfterOwnedBrowserExit } from '../launcher/loopback-permissions.js'
import { runOwnerConnectionLoop } from './owner-connection-loop.js'
import {
  logHostLifecycle,
  observeHostExit,
  waitForAbort,
  waitForExit,
  waitForHostExitAfterReadiness,
} from './host-lifecycle.js'

/** Capture only the ephemeral loopback inspector address from our own Host stderr. */
export function captureMainInspectorUrl(child: ChildProcess): Promise<string> {
  const stream = child.stderr
  if (!stream) return Promise.reject(new Error('Owned Host inspector stderr unavailable'))
  const operation = new Promise<string>((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('Owned Host inspector did not start')), 8_000)
    stream.on('data', chunk => {
      buffer = (buffer + String(chunk)).slice(-8_192)
      const match = /Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+)/u.exec(buffer)
      if (match?.[1]) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    stream.once('error', reject)
    stream.once('end', () => reject(new Error('Owned Host main inspector exited')))
  })
  void operation.catch(() => undefined)
  return operation
}

/** A rejected startup UI callback is terminal, including the user's Close action. */
export async function completeHostReadiness(
  controller: AbortController,
  ready?: (signal?: AbortSignal) => void | Promise<void>,
): Promise<void> {
  try {
    await ready?.(controller.signal)
  } catch (error) {
    controller.abort()
    throw error
  }
}

export type InjectedHostInput = {
  readonly signal?: AbortSignal
  /** Loss of an independent owner retires injection but does not close a ready App. */
  readonly ownerSignal?: AbortSignal
  /** Called only after the previous owner-scoped renderer was fully removed. */
  readonly reconnectOwner?: (signal: AbortSignal) => Promise<OwnerReconnectionSession>
  readonly nativeSubmission?: WatchInjectionOptions['nativeSubmission']
  readonly source: string | (() => string)
  readonly newDocumentSource?: string | (() => string)
  readonly providerFleet?: ProviderFleet
  readonly providerBridgeToken?: string
  readonly agentHistoryHost: CodexAgentHistoryHost
  readonly agentHistoryBridgeToken: string
  readonly configBridge?: ConfigBridgeHandler
  readonly ownerDocuments?: OwnerDocumentBridgeHandler
  readonly remoteOwnerDocuments?: WatchInjectionOptions['remoteOwnerDocuments']
  readonly remoteMarketplaceArtifact?: WatchInjectionOptions['remoteMarketplaceArtifact']
  readonly serviceConfigBridge?: ServiceConfigBridgeHandler
  readonly channelCredentialBridge?: ChannelCredentialBridgeHandler
  readonly channelActionsBridge?: ChannelActionsBridgeHandler
  readonly agentContext?: WatchInjectionOptions['agentContext']
  readonly permissionPersistence?: PermissionPersistenceContext
  readonly iconThemePreferencePersistence?: IconThemePreferencePersistenceContext
  readonly pluginLifecycle?: {
    readonly handler: PluginLifecycleBridgeHandler
    readonly runtime: CdpPluginLifecycleRuntime
  }
  readonly remotePluginLifecycle?: WatchInjectionOptions['remotePluginLifecycle']
  readonly pluginManagement?: PluginManagementBridgeHandler
  readonly developmentRuntime?: CdpPluginLifecycleRuntime
  readonly viteDevelopment?: boolean
  readonly hasLoopbackGraph: boolean
  readonly pluginArtifactOrigin?: string
  readonly productionGraphBootstrap?: WatchInjectionOptions['productionGraphBootstrap']
  readonly publisherGrant?: PublisherGrantBridgeHandler
  readonly certifiedPermission?: Readonly<{
    authority: CertifiedPermissionSnapshotSource
    token: string
    profileId: string
    runtimeGeneration: string
  }>
  readonly managedServiceUI?: WatchInjectionOptions['managedServiceUI']
  readonly browserConsole?: ManagedConsoleBrowserLaunch
  readonly executable?: string
  readonly prelaunchedHost?: Readonly<{
    child: ChildProcess
    hostPid?: number
    inspectorUrl?: Promise<string>
  }>
  /** Runs right before this function starts the host itself; a prelaunched host skips it. */
  readonly beforeHostLaunch?: () => Promise<void>
  readonly debugPort: number
  readonly hostArgs: readonly string[]
  readonly launcher: CordisXLauncherOptions
  readonly profile?: IsolatedCodexProfile
  readonly profileLease?: Awaited<ReturnType<typeof acquireCodexProfileLaunchLease>>
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly stdout: (line: string) => void
  readonly onReady?: (signal?: AbortSignal) => void | Promise<void>
  readonly onHostLaunched?: import('../launcher/process.js').HostLaunchIdentityObserver
  readonly mainInspector?: boolean
  readonly hiddenUntilReady?: boolean
  readonly startupNavigation?: WatchInjectionOptions['startupNavigation']
}

export type OwnerReconnectionSession = {
  readonly input: Pick<
    InjectedHostInput,
    | 'ownerSignal'
    | 'source'
    | 'newDocumentSource'
    | 'hasLoopbackGraph'
    | 'pluginArtifactOrigin'
    | 'productionGraphBootstrap'
    | 'agentHistoryBridgeToken'
    | 'channelActionsBridge'
    | 'permissionPersistence'
    | 'remoteOwnerDocuments'
    | 'remoteMarketplaceArtifact'
    | 'remotePluginLifecycle'
    | 'pluginManagement'
    | 'certifiedPermission'
    | 'managedServiceUI'
    | 'agentContext'
    | 'onReady'
  >
  readonly close: () => Promise<void>
}

export async function runInjectedHost(input: InjectedHostInput): Promise<void> {
  const emitDiagnostic = bindDiagnostic()
  const controller = new AbortController()
  const abort = () => controller.abort(input.signal?.reason)
  input.signal?.addEventListener('abort', abort, { once: true })
  if (input.signal?.aborted) abort()
  let rendererIsReady = false
  let launched = input.prelaunchedHost?.child
  let removeHostObserver = launched === undefined
    ? undefined
    : observeHostExit(launched, input.stdout, () => rendererIsReady)
  const hostPid = (): number | undefined => input.prelaunchedHost?.hostPid ?? launched?.pid
  const lifecycle = (event: Parameters<typeof logHostLifecycle>[1]): void =>
    logHostLifecycle(input.stdout, event, { hostPid: hostPid(), ready: rendererIsReady }, emitDiagnostic)
  const stop = (signal: 'SIGINT' | 'SIGTERM'): void => {
    lifecycle({ event: 'launcher-signal', signal })
    controller.abort()
  }
  const interrupt = (): void => stop('SIGINT')
  const terminate = (): void => stop('SIGTERM')
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', terminate)
  let markReady!: () => void
  const rendererReady = new Promise<void>(resolve => {
    markReady = resolve
  })
  let watcherCleanupConfirmed = false
  const startWatcher = (input: InjectedHostInput, first: boolean): Promise<void> => {
    watcherCleanupConfirmed = false
    let reportedReady = false
    const watcherSignal = input.ownerSignal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, input.ownerSignal])
    return watchAndInject({
      ...(input.nativeSubmission === undefined ? {} : { nativeSubmission: input.nativeSubmission }),
      port: input.debugPort,
      source: input.source,
      ...(input.newDocumentSource === undefined ? {} : { newDocumentSource: input.newDocumentSource }),
      signal: watcherSignal,
      ...(input.providerFleet === undefined || input.providerBridgeToken === undefined ? {} : {
        providerFleet: input.providerFleet,
        providerBridgeToken: input.providerBridgeToken,
      }),
      agentHistoryHost: input.agentHistoryHost,
      agentHistoryBridgeToken: input.agentHistoryBridgeToken,
      ...(input.configBridge === undefined ? {} : { configBridge: input.configBridge }),
      ...(input.ownerDocuments === undefined ? {} : { ownerDocuments: input.ownerDocuments }),
      ...(input.remoteOwnerDocuments === undefined ? {} : { remoteOwnerDocuments: input.remoteOwnerDocuments }),
      ...(input.remoteMarketplaceArtifact === undefined
        ? {}
        : { remoteMarketplaceArtifact: input.remoteMarketplaceArtifact }),
      ...(input.serviceConfigBridge === undefined ? {} : { serviceConfigBridge: input.serviceConfigBridge }),
      ...(input.channelCredentialBridge === undefined
        ? {}
        : { channelCredentialBridge: input.channelCredentialBridge }),
      ...(input.channelActionsBridge === undefined ? {} : { channelActionsBridge: input.channelActionsBridge }),
      ...(input.agentContext === undefined ? {} : { agentContext: input.agentContext }),
      ...(input.permissionPersistence === undefined ? {} : { permissionPersistence: input.permissionPersistence }),
      ...(input.iconThemePreferencePersistence === undefined
        ? {}
        : { iconThemePreferencePersistence: input.iconThemePreferencePersistence }),
      ...(input.pluginLifecycle === undefined ? {} : { pluginLifecycle: input.pluginLifecycle }),
      ...(input.remotePluginLifecycle === undefined ? {} : { remotePluginLifecycle: input.remotePluginLifecycle }),
      ...(input.pluginManagement === undefined
        ? {}
        : {
          pluginManagement: input.pluginManagement.homeDir !== undefined || input.permissionPersistence === undefined
            ? input.pluginManagement
            : { ...input.pluginManagement, homeDir: path.dirname(input.permissionPersistence.configPath) },
        }),
      ...(input.developmentRuntime === undefined ? {} : { developmentRuntime: input.developmentRuntime }),
      ...(input.viteDevelopment === true ? { viteDevelopment: true } : {}),
      hasLoopbackGraph: input.hasLoopbackGraph,
      launcherOwnedNativeTarget: !input.launcher.attach,
      ownedHostExited: () =>
        !input.launcher.attach && launched !== undefined
        && (launched.exitCode !== null || launched.signalCode !== null),
      ...(!first || input.startupNavigation === undefined ? {} : { startupNavigation: input.startupNavigation }),
      ...(input.pluginArtifactOrigin === undefined ? {} : { pluginArtifactOrigin: input.pluginArtifactOrigin }),
      ...(input.productionGraphBootstrap === undefined
        ? {}
        : { productionGraphBootstrap: input.productionGraphBootstrap }),
      ...(input.publisherGrant === undefined ? {} : { publisherGrant: input.publisherGrant }),
      ...(input.certifiedPermission === undefined ? {} : { certifiedPermission: input.certifiedPermission }),
      ...(input.managedServiceUI === undefined ? {} : { managedServiceUI: input.managedServiceUI }),
      onReady: async () => {
        if (reportedReady) return
        reportedReady = true
        const complete = async (signal?: AbortSignal) => {
          try {
            await input.onReady?.(signal)
          } catch (error) {
            lifecycle({ event: 'readiness-failed' })
            throw error
          }
        }
        if (first) await completeHostReadiness(controller, complete)
        else await complete(watcherSignal)
        rendererIsReady = true
        if (first) {
          input.browserConsole?.markReady()
          markReady()
        }
        input.stdout(first ? '[cordisx] CDP renderer ready' : '[cordisx] service connection restored')
      },
      onStatus: message => input.stdout(`[cordisx] ${message}`),
      onCleanupConfirmed: () => {
        watcherCleanupConfirmed = true
      },
    })
  }
  const watcher = startWatcher(input, true)
  let watchLifetime = watcher
  let profileLease = input.profileLease
  let primaryError: unknown
  let retainProfileLease = false
  try {
    if (input.launcher.attach) {
      await Promise.race([waitForAbort(controller.signal), watcher])
      return
    }
    if (input.executable === undefined) throw new Error('host executable was not resolved')
    if (input.profile !== undefined && profileLease === undefined) {
      profileLease = await acquireCodexProfileLaunchLease(input.profile.userDataDir, { stdout: input.stdout })
    }
    if (input.prelaunchedHost === undefined) {
      controller.signal.throwIfAborted()
      await input.beforeHostLaunch?.()
      controller.signal.throwIfAborted()
      const hidden = input.hiddenUntilReady === true
      const hostArgs = input.browserConsole && input.profile && input.hasLoopbackGraph && !hidden
        ? await input.browserConsole.prepare(input.executable, input.hostArgs, controller.signal)
        : input.hostArgs
      const mainInspector = input.mainInspector === true && await supportsOwnedMainInspector(input.executable)
      diagnostic({ event: 'main-inspector-preflight', required: input.mainInspector === true, verified: mainInspector })
      if (hidden && !mainInspector) throw new Error('Hidden Host launch requires an owned main inspector')
      input.stdout(`[cordisx] launching ${input.executable} with CDP 127.0.0.1:${input.debugPort}`)
      const hiddenLaunch = hidden
        ? await launchCodexHidden(
          input.executable,
          input.debugPort,
          hostArgs,
          input.profile,
          input.launcher.onlineDevtools,
          input.environment,
          mainInspector ? await findFreeLoopbackPort() : undefined,
        )
        : undefined
      launched = hiddenLaunch?.child ?? launchCodex(
        input.executable,
        input.debugPort,
        hostArgs,
        input.profile,
        input.launcher.onlineDevtools,
        input.environment,
        mainInspector,
      )
      if (launched.pid === undefined) throw new Error('launched Host exposed no PID')
      removeHostObserver = observeHostExit(launched, input.stdout, () => rendererIsReady)
      const inspectorUrl = hiddenLaunch?.inspectorUrl ?? (mainInspector ? captureMainInspectorUrl(launched) : undefined)
      const ownershipVerified = await input.onHostLaunched?.(hiddenLaunch?.hostPid ?? launched.pid, inspectorUrl)
      if (hiddenLaunch) {
        if (ownershipVerified !== true) throw new Error('Hidden Host inspector identity was not confirmed')
        confirmHiddenCodexOwnership(hiddenLaunch)
      }
    } else {
      launched = input.prelaunchedHost.child
      if (launched.pid === undefined) throw new Error('prelaunched Host exposed no PID')
    }
    const {
      newDocumentSource: _oldDocumentSource,
      managedServiceUI: _oldManagedServiceUI,
      certifiedPermission: _oldCertifiedPermission,
      ...restartBase
    } = input
    void _oldDocumentSource
    void _oldManagedServiceUI
    void _oldCertifiedPermission
    watchLifetime = runOwnerConnectionLoop({
      initial: input,
      initialWatcher: watcher,
      signal: controller.signal,
      isReady: () => rendererIsReady,
      isDisconnected: current => current.ownerSignal?.aborted === true,
      cleanupConfirmed: () => watcherCleanupConfirmed,
      start: current => startWatcher(current, false),
      ...(input.reconnectOwner === undefined ? {} : {
        reconnect: async signal => {
          const session = await input.reconnectOwner!(signal)
          return { value: { ...restartBase, ...session.input }, close: session.close }
        },
      }),
      report: event =>
        input.stdout(
          event === 'cleanup-uncertain'
            ? '[cordisx] service connection lost; renderer cleanup could not be fully confirmed'
            : event === 'reconnect-failed'
            ? '[cordisx] service reconnection could not be safely completed'
            : '[cordisx] service connection lost; CordisX is disconnected and the App remains open',
        ),
    })
    await Promise.race([
      waitForHostExitAfterReadiness({
        childExit: waitForExit(launched),
        ready: rendererReady,
        signal: controller.signal,
      }),
      watchLifetime,
    ])
  } catch (error) {
    lifecycle({ event: 'lifecycle-failed' })
    primaryError = error
    retainProfileLease = retainProfileLeaseAfterHiddenHostFailure(error)
    if (retainProfileLease) {
      input.stdout('[cordisx] hidden Host identity is unresolved; profile launch lease retained to block unsafe retry')
    }
    throw error
  } finally {
    lifecycle({ event: 'cleanup-started' })
    controller.abort()
    input.signal?.removeEventListener('abort', abort)
    const launchedHost = launched
    let cleanup = await settleInjectedHostCleanup({
      recoverAfterHostTermination: error =>
        !input.launcher.attach && launchedHost !== undefined
          && (launchedHost.exitCode !== null || launchedHost.signalCode !== null)
          ? cleanupErrorAfterOwnedBrowserExit(error)
          : error,
      beforeHostTermination: [
        watchLifetime,
        ...(input.providerFleet === undefined ? [] : [input.providerFleet.close()]),
        Promise.resolve(input.agentHistoryHost.dispose()),
      ],
      ...(launchedHost === undefined
        ? {}
        : {
          terminateHost: async () => {
            lifecycle({
              event: 'host-termination-requested',
              alreadyExited: launchedHost.exitCode !== null || launchedHost.signalCode !== null,
            })
            await terminateIsolatedCodex(launchedHost, input.profile)
          },
        }),
    })
    const hostTermination = launchedHost === undefined ? undefined : cleanup.at(-1)
    if (input.browserConsole !== undefined) {
      cleanup = [...cleanup, ...await Promise.allSettled([input.browserConsole.close()])]
    }
    const leaseCleanup = hostTermination?.status === 'rejected' || retainProfileLease
      ? []
      : await Promise.allSettled([profileLease?.release() ?? Promise.resolve()])
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', terminate)
    removeHostObserver?.()
    if (primaryError !== undefined) {
      for (const result of [...cleanup, ...leaseCleanup]) {
        if (result.status === 'rejected') {
          input.stdout(`[cordisx] cleanup failed: ${String((result as PromiseRejectedResult).reason)}`)
        }
      }
    }
    if (primaryError === undefined) {
      const rejected = cleanup.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (rejected !== undefined) throw rejected.reason
      for (const result of leaseCleanup) {
        if (result.status === 'rejected') throw result.reason
      }
    }
  }
}
