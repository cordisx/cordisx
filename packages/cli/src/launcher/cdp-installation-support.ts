import type { StartupCdpTransport } from './startup-cdp-transport.js'
import { restoreViteLoopbackPermission, type ViteLoopbackPermissionCoordinator } from './loopback-permissions.js'
export {
  enableViteLoopbackPermission,
  restoreViteLoopbackPermission,
  ViteLoopbackPermissionCoordinator,
} from './loopback-permissions.js'
import { publishPluginHttpEnvelope } from './plugin-http-publication.js'
import { CdpCertifiedPermissionChannel } from './certified-permission-cdp.js'
import {
  abortable,
  cdpInstallationAborted,
  CdpSession,
  type CdpTarget,
  evaluateRuntimeOperation,
  removeCdpFutureScript,
} from './cdp-session.js'
import { AGENT_HISTORY_BINDING, AGENT_HISTORY_RECEIVER } from './agent-history-rpc.js'
import { CHANNEL_ACTIONS_BINDING, CHANNEL_ACTIONS_RECEIVER } from './channel-actions-rpc.js'
import { AGENT_CONTEXT_BINDING } from './agent-context-cdp.js'
import { CHANNEL_CREDENTIAL_BINDING, CHANNEL_CREDENTIAL_RECEIVER } from './channel-credential-rpc.js'
import { CONFIG_BINDING, CONFIG_RECEIVER } from './config-rpc.js'
import { ICON_THEME_PREFERENCE_BINDING, ICON_THEME_PREFERENCE_RECEIVER } from './icon-theme-rpc.js'
import { OWNER_DOCUMENT_BINDING, OWNER_DOCUMENT_RECEIVER } from './owner-document-rpc.js'
import { PLATFORM_TASKS_BINDING } from './platform-tasks-cdp.js'
import { PERMISSION_BINDING, PERMISSION_ONCE_BINDING, PERMISSION_RECEIVER } from './permission-rpc.js'
import { PLUGIN_LIFECYCLE_BINDING, PLUGIN_LIFECYCLE_RECEIVER } from './plugin-lifecycle-rpc.js'
import { MANAGEMENT_BINDING, MANAGEMENT_RECEIVER } from './management-rpc.js'
import { PROVIDER_BINDING, PROVIDER_RECEIVER } from './provider-rpc.js'
import { PUBLISHER_GRANT_BINDING, PUBLISHER_GRANT_RECEIVER } from './publisher-grant-rpc.js'
import { SERVICE_CONFIG_BINDING, SERVICE_CONFIG_RECEIVER } from './service-config-rpc.js'
import {
  MANAGED_SERVICE_UI_BINDING,
  MANAGED_SERVICE_UI_RECEIVER,
  type ManagedServiceUIBridgeHandler,
  type ManagedServiceUIOwner,
  MAX_MANAGED_SERVICE_UI_REQUEST_BYTES,
  parseManagedServiceUIBindingRequest,
} from './managed-service-ui-rpc.js'
import { MARKETPLACE_ARTIFACT_BINDING } from './marketplace-artifact-cdp.js'
import { safeDiagnosticMessage } from './diagnostic-redaction.js'
import {
  observeProductionGraphNetwork,
  productionGraphNetworkError,
  type ProductionGraphNetworkFailure,
} from './production-graph-network.js'

export type { ProviderFleet } from '../providers/fleet.js'
export type { CdpTarget } from './cdp-session.js'
export { CdpPluginLifecycleRuntime } from './cdp-plugin-lifecycle-runtime.js'
export type { CodexAgentHistoryHost } from './agent-history.js'
export {
  AGENT_HISTORY_BINDING,
  handleAgentHistoryBindingRequest,
  MAX_AGENT_HISTORY_REQUEST_BYTES,
  MAX_AGENT_HISTORY_REQUESTS,
  parseAgentHistoryBindingRequest,
} from './agent-history-rpc.js'
export { CHANNEL_ACTIONS_BINDING, type ChannelActionsBridgeHandler } from './channel-actions-rpc.js'
export {
  CHANNEL_CREDENTIAL_BINDING,
  type ChannelCredentialBridgeHandler,
  MAX_CHANNEL_CREDENTIAL_REQUEST_BYTES,
} from './channel-credential-rpc.js'
export {
  CONFIG_BINDING,
  configBridgeError,
  type ConfigBridgeHandler,
  MAX_CONFIG_REQUEST_BYTES,
  parseConfigBindingRequest,
} from './config-rpc.js'
export { isEntityBindingRequest } from './entity-rpc.js'
export {
  ICON_THEME_PREFERENCE_BINDING,
  iconThemePreferenceBridgeError,
  IconThemePreferenceBroadcastHub,
  type IconThemePreferencePersistenceContext,
  type IconThemePreferenceReadyResponseAck,
  MAX_ICON_THEME_PREFERENCE_REQUEST_BYTES,
  parseIconThemePreferenceBindingRequest,
  parseIconThemePreferenceDocumentReadyRequest,
  persistIconThemePreference,
} from './icon-theme-rpc.js'
export type { LauncherMarketplaceCertifiedAuthority } from './marketplace-certified-authority.js'
import { fetchMarketplaceFeed } from './marketplace.js'
export { MARKETPLACE_ARTIFACT_BINDING, MARKETPLACE_ARTIFACT_RECEIVER } from './marketplace-artifact-cdp.js'
export {
  inspectMarketplaceArtifactPackage,
  type MarketplaceArtifactBindingRequest,
  parseMarketplaceArtifactBindingRequest,
  previewMarketplaceArtifactPackage,
} from './marketplace-artifact.js'
export {
  MAX_OWNER_DOCUMENT_REQUEST_BYTES,
  MAX_OWNER_DOCUMENT_REQUESTS,
  OWNER_DOCUMENT_BINDING,
  ownerDocumentBridgeError,
  type OwnerDocumentBridgeHandler,
  parseOwnerDocumentBindingRequest,
} from './owner-document-rpc.js'
export {
  MAX_PERMISSION_REQUEST_BYTES,
  MAX_PERMISSION_REQUESTS,
  parsePermissionBindingRequest,
  PERMISSION_BINDING,
  PERMISSION_ONCE_BINDING,
  type PermissionPersistenceContext,
  persistPermissionPolicies,
} from './permission-rpc.js'
export {
  handlePluginLifecycleBindingRequest,
  MAX_PLUGIN_LIFECYCLE_REQUEST_BYTES,
  parsePluginLifecycleBindingRequest,
  PLUGIN_LIFECYCLE_BINDING,
  type PluginLifecycleBridgeHandler,
} from './plugin-lifecycle-rpc.js'
export {
  handlePluginManagementRpcRequest,
  MANAGEMENT_BINDING,
  MAX_MANAGEMENT_REQUEST_BYTES,
  parsePluginManagementRpcRequest,
  type PluginManagementBridgeHandler,
} from './management-rpc.js'
export { runPluginLifecycleRequestWithProjection } from './plugin-lifecycle-projection.js'
export {
  handleProviderBindingRequest,
  MAX_PROVIDER_REQUEST_BYTES,
  MAX_PROVIDER_REQUESTS,
  parseProviderBindingRequest,
  PROVIDER_BINDING,
} from './provider-rpc.js'
export {
  MAX_PUBLISHER_GRANT_REQUEST_BYTES,
  parsePublisherGrantBindingRequest,
  PUBLISHER_GRANT_BINDING,
  type PublisherGrantBridgeHandler,
} from './publisher-grant-rpc.js'
export {
  MANAGED_SERVICE_UI_BINDING,
  MANAGED_SERVICE_UI_RECEIVER,
  type ManagedServiceUIBridgeHandler,
  MAX_MANAGED_SERVICE_UI_REQUEST_BYTES,
} from './managed-service-ui-rpc.js'
export { CdpLifecycleRequestGate, productionBootstrapSource } from './production-graph-admission.js'
export {
  MAX_SERVICE_CONFIG_REQUEST_BYTES,
  parseServiceConfigBindingRequest,
  SERVICE_CONFIG_BINDING,
  serviceConfigBridgeError,
  type ServiceConfigBridgeHandler,
} from './service-config-rpc.js'
export { CdpCertifiedPermissionChannel } from './certified-permission-cdp.js'
export { observeProductionGraphNetwork, type ProductionGraphNetworkFailure } from './production-graph-network.js'
export {
  abortable,
  CdpInstallationAbortedError,
  CdpSession,
  CdpTargetClosedError,
  evaluateRuntimeOperation,
  runtimeEvaluationException,
} from './cdp-session.js'

export const MARKETPLACE_BINDING = '__cordisxMarketplaceRequestV1'
export const MARKETPLACE_RECEIVER = '__cordisxMarketplaceReceiveV1'
export const MAX_MARKETPLACE_REQUESTS = 4
const PLUGIN_LIFECYCLE_ERROR_CODES = new Set([
  'invalid-source',
  'invalid-manifest',
  'incompatible-runtime',
  'integrity-failed',
  'dependency-missing',
  'dependency-version',
  'dependency-cycle',
  'permission-denied',
  'build-failed',
  'readiness-failed',
  'stale-revision',
  'stale-generation',
  'activation-failed',
  'rollback-failed',
  'operation-unavailable',
])
const DEFAULT_CDP_INJECTION_TIMEOUT_MS = 60_000
const MIN_CDP_INJECTION_TIMEOUT_MS = 5_000
const MAX_CDP_INJECTION_TIMEOUT_MS = 600_000
const MAX_RENDERER_DIAGNOSTIC_BYTES = 8_192
export function pluginLifecycleBridgeError(error: unknown): { readonly code: string; readonly error: string } {
  const message = safeDiagnosticMessage(error)
  const candidate = error !== null && typeof error === 'object' && 'code' in error
    ? (error as { readonly code?: unknown }).code
    : undefined
  return {
    code: typeof candidate === 'string' && PLUGIN_LIFECYCLE_ERROR_CODES.has(candidate) ? candidate : 'rejected',
    error: message || 'Plugin lifecycle request failed',
  }
}

export function resolveCdpInjectionTimeoutMs(value: string | undefined): number {
  if (value === undefined || value === '') return DEFAULT_CDP_INJECTION_TIMEOUT_MS
  if (!/^\d+$/u.test(value)) {
    throw new Error('CORDISX_CDP_INJECTION_TIMEOUT_MS must be an integer number of milliseconds')
  }
  const timeoutMs = Number(value)
  if (
    !Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_CDP_INJECTION_TIMEOUT_MS
    || timeoutMs > MAX_CDP_INJECTION_TIMEOUT_MS
  ) {
    throw new Error(
      `CORDISX_CDP_INJECTION_TIMEOUT_MS must be between ${MIN_CDP_INJECTION_TIMEOUT_MS} and ${MAX_CDP_INJECTION_TIMEOUT_MS}`,
    )
  }
  return timeoutMs
}

export const CDP_INJECTION_TIMEOUT_MS = resolveCdpInjectionTimeoutMs(process.env.CORDISX_CDP_INJECTION_TIMEOUT_MS)
export const VITE_DISPOSE_EXPRESSION = `(async () => {
  globalThis.__cordisxViteStartupAbort?.();
  try {
    try { await globalThis.__cordisxViteClient?.dispose(); }
    finally { globalThis.__cordisxSharedReactRuntime?.dispose(); }
  } finally {
    try { await globalThis.__cordisxViteHmrDispose?.(); }
    finally {
      delete globalThis.__cordisxViteClient;
      delete globalThis.__cordisxSharedReactRuntime;
      delete globalThis.__cordisxViteBoot;
      delete globalThis.__cordisxViteStartupAbort;
      delete globalThis.__cordisxViteInstallId;
      delete globalThis.__cordisxViteHmrDispose;
    }
  }
})()`
export const RENDERER_DISPOSE_EXPRESSION = `(async () => {
  const errors = []
  try {
    await globalThis.__cordisxHostGraphBoot?.dispose()
  } catch (error) {
    errors.push(error instanceof Error ? error.stack ?? error.message : String(error))
  }
  try {
    await globalThis.__cordisxRuntime?.dispose?.()
  } catch (error) {
    errors.push(error instanceof Error ? error.stack ?? error.message : String(error))
  }
  try {
    globalThis.__cordisxPluginGenerationResourcesV1?.dispose?.()
  } catch (error) {
    errors.push(error instanceof Error ? error.stack ?? error.message : String(error))
  }
  delete globalThis.__cordisxProductionBootstrapState
  delete globalThis.__cordisxProductionInstallId
  delete globalThis.__cordisxProductionBootstrapTimeoutMs
  return errors.length === 0
    ? { ok: true }
    : { ok: false, error: errors.join('\\n') }
})()`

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

export interface InstalledScript {
  readonly nativeChannel?: { dispose(session?: CdpSession): Promise<void> }
  readonly nativeInterception?: { dispose(session?: CdpSession): Promise<void> }
  readonly viteDevelopment?: boolean
  readonly loopbackModules?: boolean
  readonly viteLoopbackPermission?: {
    readonly name: string
    readonly origin: string
  }
  readonly target: CdpTarget
  readonly identifier: string
  /** Exact bootstrap registered for a future document; retained for compensating a failed promotion. */
  readonly documentSource: string
  readonly session: CdpSession
  readonly marketplaceController: AbortController
  readonly removeBindingListener: () => void
  readonly providerController?: AbortController
  readonly removeProviderBindingListener?: () => void
  readonly providerBindingInstalled: boolean
  readonly historyController?: AbortController
  readonly removeHistoryBindingListener?: () => void
  readonly historyBindingInstalled: boolean
  readonly configController?: AbortController
  readonly removeConfigBindingListener?: () => void
  readonly configBindingInstalled: boolean
  readonly ownerDocumentController?: AbortController
  readonly removeOwnerDocumentBindingListener?: () => void
  readonly ownerDocumentBindingInstalled: boolean
  readonly platformTasksBindingInstalled?: boolean
  readonly serviceConfigController?: AbortController
  readonly removeServiceConfigBindingListener?: () => void
  readonly serviceConfigBindingInstalled: boolean
  readonly credentialController?: AbortController
  readonly removeCredentialBindingListener?: () => void
  readonly credentialBindingInstalled: boolean
  readonly actionsController?: AbortController
  readonly removeActionsBindingListener?: () => void
  readonly actionsBindingInstalled: boolean
  readonly agentContextBindingInstalled?: boolean
  readonly permissionController?: AbortController
  readonly removePermissionBindingListener?: () => void
  readonly permissionBindingInstalled: boolean
  readonly permissionOnceBindingInstalled?: boolean
  readonly iconThemePreferenceController?: AbortController
  readonly removeIconThemePreferenceBindingListener?: () => void
  readonly iconThemePreferenceBindingInstalled: boolean
  readonly unregisterIconThemePreferenceBroadcast?: () => void
  readonly lifecycleController?: AbortController
  readonly removeLifecycleBindingListener?: () => void
  readonly lifecycleBindingInstalled: boolean
  readonly marketplaceArtifactBindingInstalled?: boolean
  readonly managementController?: AbortController
  readonly removeManagementBindingListener?: () => void
  readonly unsubscribeManagement?: () => void
  readonly managementBindingInstalled: boolean
  readonly unregisterLifecycleSession: () => void
  readonly publisherGrantController?: AbortController
  readonly removePublisherGrantBindingListener?: () => void
  readonly publisherGrantBindingInstalled: boolean
  readonly certifiedPermissionChannel?: CdpCertifiedPermissionChannel
  readonly managedServiceUIController?: AbortController
  readonly removeManagedServiceUIBindingListener?: () => void
  readonly managedServiceUIBindingInstalled: boolean
  readonly startupTransport?: StartupCdpTransport
}

export async function waitForViteBootstrap(
  session: CdpSession,
  installId: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  let lastError: Error | undefined
  while (Date.now() < deadline) {
    if (signal?.aborted === true) throw cdpInstallationAborted()
    try {
      await abortable(
        evaluateRuntimeOperation(
          session,
          `(async () => { try {
        if (globalThis.__cordisxViteInstallId !== ${
            JSON.stringify(installId)
          }) return { ok: false, error: 'cordisx:vite-boot-pending' }
        if (!globalThis.__cordisxViteBoot) return { ok: false, error: 'cordisx:vite-boot-pending' }
        await globalThis.__cordisxViteBoot
        return { ok: globalThis.__cordisxRuntime !== undefined }
      } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } } })()`,
          Math.max(1, deadline - Date.now()),
        ),
        signal,
      )
      return
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      const transient = lastError.message === 'cordisx:vite-boot-pending'
        || /Execution context was destroyed|Cannot find context|Inspected target navigated|CDP request timed out: Runtime\.evaluate/i
          .test(lastError.message)
      if (!transient || session.isClosed()) throw lastError
      await delay(100, signal)
    }
  }
  throw new Error(`CordisX Vite bootstrap timed out${lastError === undefined ? '' : `: ${lastError.message}`}`)
}

export async function reloadAndWaitForBootstrap(
  session: CdpSession,
  params: Record<string, unknown>,
  waitForBootstrap: () => Promise<void>,
): Promise<void> {
  let rejectReloadFailure!: (error: Error) => void
  const reloadFailure = new Promise<never>((_resolve, reject) => {
    rejectReloadFailure = reject
  })
  void session.send('Page.reload', params, CDP_INJECTION_TIMEOUT_MS).catch(error => {
    const failure = error instanceof Error ? error : new Error(String(error))
    if (failure.message === 'CDP request timed out: Page.reload' && !session.isClosed()) return
    rejectReloadFailure(failure)
  })
  await Promise.race([waitForBootstrap(), reloadFailure])
}

export async function waitForProductionBootstrap(
  session: CdpSession,
  installId: string,
  deadline: number,
  signal?: AbortSignal,
  network?: { latest(): ProductionGraphNetworkFailure | undefined },
): Promise<void> {
  let lastError: Error | undefined
  let completed = false
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted === true) throw cdpInstallationAborted()
      try {
        await abortable(
          evaluateRuntimeOperation(
            session,
            `(async () => { try {
        if (globalThis.__cordisxProductionInstallId !== ${
              JSON.stringify(installId)
            }) return { ok: false, error: 'cordisx:production-boot-pending' }
        const state = globalThis.__cordisxProductionBootstrapState
        if (state?.installId !== ${
              JSON.stringify(installId)
            }) return { ok: false, error: 'CordisX production bootstrap state does not match its install marker' }
        if (state.status === 'failed') return { ok: false, error: state.error }
        if (state.status !== 'evaluated') return { ok: false, error: 'cordisx:production-boot-pending' }
        const boot = globalThis.__cordisxCompositionBoot ?? globalThis.__cordisxBoot
        if (!boot) return { ok: false, error: 'CordisX production bootstrap defined no boot promise' }
        await boot
        if (globalThis.__cordisxProductionInstallId !== ${
              JSON.stringify(installId)
            }) return { ok: false, error: 'CordisX production bootstrap was superseded during boot' }
        if (globalThis.__cordisxRuntime === undefined) {
          return { ok: false, error: 'CordisX production runtime is undefined after boot' }
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) }
      } })()`,
            Math.max(1, deadline - Date.now()),
          ),
          signal,
        )
        completed = true
        return
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        const transient = lastError.message === 'cordisx:production-boot-pending'
          || /Execution context was destroyed|Cannot find context|Inspected target navigated|CDP request timed out: Runtime\.evaluate/i
            .test(lastError.message)
        if (transient && !session.isClosed()) {
          await delay(100, signal)
          continue
        }
        const networkFailure = network?.latest()
        const networkRelated = /Failed to fetch|CordisX Host (?:manifest fetch|manifest HTTP|entry import)/iu
          .test(lastError.message)
        if (networkFailure !== undefined && networkRelated) throw productionGraphNetworkError(networkFailure)
        throw lastError
      }
    }
    throw new Error(`CordisX production bootstrap timed out${lastError === undefined ? '' : `: ${lastError.message}`}`)
  } finally {
    if (!completed && !session.isClosed()) {
      await session.send('Runtime.evaluate', {
        expression: `(() => { const owner = globalThis.__cordisxHostGraphBoot; if (owner?.installId === ${
          JSON.stringify(installId)
        }) owner.abort() })()`,
        returnByValue: true,
        allowUnsafeEvalBlockedByCSP: true,
      }, 1000).catch(() => undefined)
    }
  }
}

export function installedBindingNames(installed: InstalledScript): readonly string[] {
  return [
    MARKETPLACE_BINDING,
    ...((installed.marketplaceArtifactBindingInstalled ?? installed.lifecycleBindingInstalled)
      ? [MARKETPLACE_ARTIFACT_BINDING]
      : []),
    ...(installed.providerBindingInstalled ? [PROVIDER_BINDING] : []),
    ...(installed.historyBindingInstalled ? [AGENT_HISTORY_BINDING] : []),
    ...(installed.configBindingInstalled ? [CONFIG_BINDING] : []),
    ...(installed.ownerDocumentBindingInstalled ? [OWNER_DOCUMENT_BINDING] : []),
    ...(installed.platformTasksBindingInstalled ? [PLATFORM_TASKS_BINDING] : []),
    ...(installed.serviceConfigBindingInstalled ? [SERVICE_CONFIG_BINDING] : []),
    ...(installed.credentialBindingInstalled ? [CHANNEL_CREDENTIAL_BINDING] : []),
    ...(installed.actionsBindingInstalled ? [CHANNEL_ACTIONS_BINDING] : []),
    ...(installed.agentContextBindingInstalled ? [AGENT_CONTEXT_BINDING] : []),
    ...(installed.permissionBindingInstalled ? [PERMISSION_BINDING] : []),
    ...(installed.permissionOnceBindingInstalled ? [PERMISSION_ONCE_BINDING] : []),
    ...(installed.iconThemePreferenceBindingInstalled ? [ICON_THEME_PREFERENCE_BINDING] : []),
    ...(installed.lifecycleBindingInstalled ? [PLUGIN_LIFECYCLE_BINDING] : []),
    ...(installed.managementBindingInstalled ? [MANAGEMENT_BINDING] : []),
    ...(installed.publisherGrantBindingInstalled ? [PUBLISHER_GRANT_BINDING] : []),
    ...(installed.managedServiceUIBindingInstalled ? [MANAGED_SERVICE_UI_BINDING] : []),
  ]
}

interface MarketplaceBindingRequest {
  readonly requestId: string
  readonly url: string
}

export function parseMarketplaceBindingRequest(value: unknown): MarketplaceBindingRequest {
  if (value === null || typeof value !== 'object') throw new Error('invalid marketplace bridge request')
  const requestId = (value as { requestId?: unknown }).requestId
  const url = (value as { url?: unknown }).url
  if (typeof requestId !== 'string' || !/^[a-z0-9-]{1,96}$/i.test(requestId)) {
    throw new Error('invalid marketplace bridge request id')
  }
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) {
    throw new Error('invalid marketplace bridge URL')
  }
  return { requestId, url }
}

export async function sendMarketplaceBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${MARKETPLACE_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

/** Bind the bounded Marketplace feed reader to one renderer session. */
export function installMarketplaceFeedBinding(session: CdpSession, signal: AbortSignal): () => void {
  let activeRequests = 0
  return session.onEvent('Runtime.bindingCalled', params => {
    if (params.name !== MARKETPLACE_BINDING || typeof params.payload !== 'string') return
    const payload = params.payload
    void (async () => {
      let requestId = 'invalid'
      try {
        const request = parseMarketplaceBindingRequest(JSON.parse(payload) as unknown)
        requestId = request.requestId
        if (activeRequests >= MAX_MARKETPLACE_REQUESTS) {
          throw new Error('too many concurrent marketplace feed requests')
        }
        activeRequests += 1
        try {
          const response = await fetchMarketplaceFeed(request.url, signal)
          await sendMarketplaceBindingResponse(session, {
            requestId,
            ok: response.status >= 200 && response.status < 300,
            status: response.status,
            url: response.url,
            text: response.text,
          })
        } finally {
          activeRequests -= 1
        }
      } catch (error) {
        await sendMarketplaceBindingResponse(session, {
          requestId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined)
      }
    })()
  })
}

export async function sendProviderBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${PROVIDER_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

export async function sendAgentHistoryBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${AGENT_HISTORY_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

export async function sendConfigBindingResponse(session: CdpSession, payload: Record<string, unknown>): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${CONFIG_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

export async function sendOwnerDocumentBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${OWNER_DOCUMENT_RECEIVER}?.(${
      JSON.stringify(JSON.stringify(publishPluginHttpEnvelope(payload)))
    })`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

export async function sendIconThemePreferenceBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
  executionContextId?: number,
): Promise<void> {
  const response = await session.send('Runtime.evaluate', {
    expression: `(() => {
      const receiver = globalThis.${ICON_THEME_PREFERENCE_RECEIVER}
      if (typeof receiver !== 'function') throw new Error('icon theme preference receiver is unavailable')
      receiver(${JSON.stringify(JSON.stringify(payload))})
      return true
    })()`,
    allowUnsafeEvalBlockedByCSP: true,
    returnByValue: true,
    ...(executionContextId === undefined ? {} : { contextId: executionContextId }),
  })
  const remote = response.result
  if (remote === null || typeof remote !== 'object' || (remote as { value?: unknown }).value !== true) {
    throw new Error('icon theme preference response delivery failed')
  }
}

export function iconThemePreferenceDeliveryEvaluation(
  payload: Record<string, unknown>,
  documentEpoch: string,
  minimumRevision: number,
  executionContextId: number,
): Record<string, unknown> {
  return {
    expression: `(() => {
      const receiver = globalThis.${ICON_THEME_PREFERENCE_RECEIVER}
      if (typeof receiver !== 'function') throw new Error('icon theme preference receiver is unavailable')
      const ack = receiver(${JSON.stringify(JSON.stringify(payload))})
      if (ack === null || typeof ack !== 'object'
        || ack.documentEpoch !== ${JSON.stringify(documentEpoch)}
        || !Number.isSafeInteger(ack.currentRevision)
        || ack.currentRevision < ${minimumRevision}) {
        throw new Error('icon theme preference delivery acknowledgement is invalid')
      }
      return ack
    })()`,
    allowUnsafeEvalBlockedByCSP: true,
    returnByValue: true,
    contextId: executionContextId,
  }
}

export async function deliverIconThemePreferenceToDocument(
  session: CdpSession,
  payload: Record<string, unknown>,
  documentEpoch: string,
  minimumRevision: number,
  executionContextId: number,
  signal?: AbortSignal,
): Promise<{
  readonly documentEpoch: string
  readonly currentRevision: number
  readonly readyLeaseToken?: string
  readonly readyLeaseRevision?: number
}> {
  const evaluation = session.send(
    'Runtime.evaluate',
    iconThemePreferenceDeliveryEvaluation(
      payload,
      documentEpoch,
      minimumRevision,
      executionContextId,
    ),
  )
  let response
  if (signal === undefined) {
    response = await evaluation
  } else {
    let rejectCancelled!: (error: Error) => void
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectCancelled = reject
    })
    const onAbort = (): void => rejectCancelled(new Error('icon theme preference document delivery was cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    try {
      response = await Promise.race([evaluation, cancelled])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
  const remote = response.result
  const value = remote !== null && typeof remote === 'object'
    ? (remote as { value?: unknown }).value
    : undefined
  if (value === null || typeof value !== 'object') throw new Error('icon theme preference delivery failed')
  const ack = value as {
    documentEpoch?: unknown
    currentRevision?: unknown
    readyLeaseToken?: unknown
    readyLeaseRevision?: unknown
  }
  if (
    ack.documentEpoch !== documentEpoch || !Number.isSafeInteger(ack.currentRevision)
    || (ack.currentRevision as number) < minimumRevision
  ) {
    throw new Error('icon theme preference delivery acknowledgement is invalid')
  }
  return {
    documentEpoch,
    currentRevision: ack.currentRevision as number,
    ...(typeof ack.readyLeaseToken === 'string' ? { readyLeaseToken: ack.readyLeaseToken } : {}),
    ...(Number.isSafeInteger(ack.readyLeaseRevision) ? { readyLeaseRevision: ack.readyLeaseRevision as number } : {}),
  }
}
export async function sendPublisherGrantBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${PUBLISHER_GRANT_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

export async function sendManagedServiceUIBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
  executionContextId?: number,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${MANAGED_SERVICE_UI_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
    ...(executionContextId === undefined ? {} : { contextId: executionContextId }),
  })
}

export function serviceConfigResponseEvaluation(
  payload: Record<string, unknown>,
  executionContextId?: number,
): Record<string, unknown> {
  return {
    expression:
      `(() => { const receiver = globalThis.${SERVICE_CONFIG_RECEIVER}; if (typeof receiver !== 'function') return false; receiver(${
        JSON.stringify(JSON.stringify(payload))
      }); return true })()`,
    allowUnsafeEvalBlockedByCSP: true,
    returnByValue: true,
    ...(executionContextId === undefined ? {} : { contextId: executionContextId }),
  }
}

function serviceConfigResponseDelivered(result: Record<string, unknown>): boolean {
  const remote = result.result
  return remote !== null && typeof remote === 'object' && (remote as Record<string, unknown>).value === true
}

export async function sendServiceConfigBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
  executionContextId?: number,
): Promise<void> {
  const exact = await session.send('Runtime.evaluate', serviceConfigResponseEvaluation(payload, executionContextId))
  if (serviceConfigResponseDelivered(exact) || executionContextId === undefined) return
  await session.send('Runtime.evaluate', serviceConfigResponseEvaluation(payload))
}

export async function sendChannelCredentialBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
  contextId?: number,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${CHANNEL_CREDENTIAL_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
    ...(contextId === undefined ? {} : { contextId }),
  })
}

export async function sendChannelActionsBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${CHANNEL_ACTIONS_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

export async function sendPermissionBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
  contextId?: number,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${PERMISSION_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
    ...(contextId === undefined ? {} : { contextId }),
  })
}

export async function sendPluginLifecycleBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${PLUGIN_LIFECYCLE_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

export async function sendPluginManagementBindingResponse(
  session: CdpSession,
  payload: Record<string, unknown>,
): Promise<void> {
  await session.send('Runtime.evaluate', {
    expression: `void globalThis.${MANAGEMENT_RECEIVER}?.(${JSON.stringify(JSON.stringify(payload))})`,
    allowUnsafeEvalBlockedByCSP: true,
  })
}

export async function uninstall(
  installed: InstalledScript,
  viteLoopbackPermissions?: ViteLoopbackPermissionCoordinator,
  ownedHostExited: () => boolean = () => false,
  targetMissing = false,
): Promise<void> {
  // A target-list omission does not retire a renderer that still has a live connection.
  const targetRetired = targetMissing && installed.session.isClosed()
  const reconnected = installed.session.isClosed() && !targetRetired && !ownedHostExited()
    && (installed.nativeInterception !== undefined || installed.nativeChannel !== undefined)
  const session = reconnected
    ? await installed.session.reconnectForCleanup(installed.target.id)
    : installed.session
  try {
    await installed.startupTransport?.disconnecting(session)
    installed.marketplaceController.abort()
    const nativeCleanup = await Promise.allSettled([
      installed.nativeChannel?.dispose(session),
      installed.nativeInterception?.dispose(session),
    ])
    installed.providerController?.abort()
    installed.historyController?.abort()
    installed.configController?.abort()
    installed.ownerDocumentController?.abort()
    installed.serviceConfigController?.abort()
    installed.credentialController?.abort()
    installed.actionsController?.abort()
    installed.permissionController?.abort()
    installed.iconThemePreferenceController?.abort()
    installed.lifecycleController?.abort()
    installed.managementController?.abort()
    installed.publisherGrantController?.abort()
    installed.managedServiceUIController?.abort()
    installed.removeBindingListener()
    installed.removeProviderBindingListener?.()
    installed.removeHistoryBindingListener?.()
    installed.removeConfigBindingListener?.()
    installed.removeOwnerDocumentBindingListener?.()
    installed.removeServiceConfigBindingListener?.()
    installed.removeCredentialBindingListener?.()
    installed.removeActionsBindingListener?.()
    installed.removePermissionBindingListener?.()
    installed.removeIconThemePreferenceBindingListener?.()
    installed.unregisterIconThemePreferenceBroadcast?.()
    installed.removeLifecycleBindingListener?.()
    installed.removeManagementBindingListener?.()
    installed.unsubscribeManagement?.()
    installed.unregisterLifecycleSession()
    installed.removePublisherGrantBindingListener?.()
    installed.removeManagedServiceUIBindingListener?.()
    await installed.certifiedPermissionChannel?.dispose()
    const strictProductionCleanup = installed.loopbackModules === true && installed.viteDevelopment !== true
    const cleanupFailure = (stage: string, cause: unknown): Error =>
      new Error(`${stage} (session ${session.isClosed() ? 'closed' : 'open'})`, { cause })
    const cleanupFailures: Error[] = nativeCleanup.flatMap((result, index) =>
      result.status === 'rejected' && !targetRetired
        ? [cleanupFailure(index === 0 ? 'native-channel' : 'native-interception', result.reason)]
        : []
    )
    if (ownedHostExited()) {
      await viteLoopbackPermissions?.release(session, installed.viteLoopbackPermission)
      return
    }
    const attemptCleanup = async (stage: string, operation: Promise<unknown>): Promise<boolean> => {
      try {
        await operation
        return true
      } catch (error) {
        if (strictProductionCleanup) cleanupFailures.push(cleanupFailure(stage, error))
        return false
      }
    }
    if (installed.viteDevelopment) {
      await attemptCleanup(
        'vite-dispose',
        session.send('Runtime.evaluate', {
          expression: VITE_DISPOSE_EXPRESSION,
          awaitPromise: true,
          allowUnsafeEvalBlockedByCSP: true,
        }),
      )
    }
    const rendererCleanup = await Promise.allSettled([
      removeCdpFutureScript(session, installed.identifier, installed.session),
      evaluateRuntimeOperation(session, RENDERER_DISPOSE_EXPRESSION, CDP_INJECTION_TIMEOUT_MS),
      session.send('Runtime.removeBinding', { name: MARKETPLACE_BINDING }),
      ...((installed.marketplaceArtifactBindingInstalled ?? installed.lifecycleBindingInstalled)
        ? [session.send('Runtime.removeBinding', { name: MARKETPLACE_ARTIFACT_BINDING })]
        : []),
      ...(installed.providerBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: PROVIDER_BINDING })]
        : []),
      ...(installed.historyBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: AGENT_HISTORY_BINDING })]
        : []),
      ...(installed.configBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: CONFIG_BINDING })]
        : []),
      ...(installed.ownerDocumentBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: OWNER_DOCUMENT_BINDING })]
        : []),
      ...(installed.platformTasksBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: PLATFORM_TASKS_BINDING })]
        : []),
      ...(installed.serviceConfigBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: SERVICE_CONFIG_BINDING })]
        : []),
      ...(installed.credentialBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: CHANNEL_CREDENTIAL_BINDING })]
        : []),
      ...(installed.actionsBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: CHANNEL_ACTIONS_BINDING })]
        : []),
      ...(installed.permissionBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: PERMISSION_BINDING })]
        : []),
      ...(installed.permissionOnceBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: PERMISSION_ONCE_BINDING })]
        : []),
      ...(installed.iconThemePreferenceBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: ICON_THEME_PREFERENCE_BINDING })]
        : []),
      ...(installed.lifecycleBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: PLUGIN_LIFECYCLE_BINDING })]
        : []),
      ...(installed.managementBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: MANAGEMENT_BINDING })]
        : []),
      ...(installed.publisherGrantBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: PUBLISHER_GRANT_BINDING })]
        : []),
      ...(installed.managedServiceUIBindingInstalled
        ? [session.send('Runtime.removeBinding', { name: MANAGED_SERVICE_UI_BINDING })]
        : []),
    ])
    const rendererGone = targetRetired || (session.isClosed() && !reconnected)
    if (strictProductionCleanup && !rendererGone) {
      cleanupFailures.push(
        ...rendererCleanup.flatMap((result, index) =>
          result.status === 'rejected'
            ? [cleanupFailure(
              index === 0 ? 'future-script-removal' : index === 1 ? 'renderer-dispose' : 'binding-removal',
              result.reason,
            )]
            : []
        ),
      )
    }
    const scriptRemoved = rendererGone || rendererCleanup[0]?.status === 'fulfilled'
    if (installed.loopbackModules) {
      const cspRestored = rendererGone
        || await attemptCleanup('csp-restore', session.send('Page.setBypassCSP', { enabled: false }))
      if (viteLoopbackPermissions === undefined) {
        await attemptCleanup(
          'loopback-permission-restore',
          restoreViteLoopbackPermission(session, installed.viteLoopbackPermission),
        )
      } else {
        await attemptCleanup(
          'loopback-permission-restore',
          viteLoopbackPermissions.release(session, installed.viteLoopbackPermission),
        )
      }
      if (!rendererGone && !installed.viteDevelopment && scriptRemoved && cspRestored) {
        await attemptCleanup('clean-reload', session.send('Page.reload', {}, CDP_INJECTION_TIMEOUT_MS))
      }
    }
    if (cleanupFailures.length > 0 && !ownedHostExited()) {
      throw new AggregateError(
        cleanupFailures,
        `CordisX production renderer cleanup was incomplete: ${cleanupFailures.map(error => error.message).join('; ')}`,
      )
    }
  } finally {
    session.close()
  }
}
