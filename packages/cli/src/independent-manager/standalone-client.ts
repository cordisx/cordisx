import { isManagerDocumentAddress } from './manager-document-address.js'
import type { CordisXRuntimeHandle } from '../renderer/runtime-shared.js'
import type { StandaloneDomPolicyAdopter } from '../standalone-permission-contract.js'
import {
  createManagerRendererGraphLoader,
  type ManagerRendererResourceRegistry,
  parseManagerRendererGraph,
} from './graph-stage-loader.js'
import {
  INDEPENDENT_HOST_CHANNELS,
  type IndependentHostChannel,
  installIndependentHostBindings,
} from './host-bindings.js'
import { createManagerRendererLifecycleClient, type ManagerRendererStageLoader } from './lifecycle-client.js'
import { startManagerRendererLifecyclePump } from './lifecycle-pump.js'
import { createManagerResourceAuthClient, type ManagerResourceAuthClient } from './resource-auth-client.js'
import {
  createStandalonePermissionSigner,
  preparedPermissionPublicKey,
  prepareStandalonePermissionKey,
  type StandalonePermissionSigner,
} from './standalone-permission-signer.js'
import { isManagerBrowserOrigin } from './manager-browser-origin.js'
import { createStandaloneCertifiedSync, type StandaloneCertifiedAdopter } from './standalone-certified-sync.js'
import { startStandaloneDevReload } from './standalone-dev-reload.js'
import {
  attachStandaloneShellCacheSync,
  parseShellProjection,
  type ShellProjection,
  writeSessionShellProjection,
} from './shell-projection-contract.js'
import type { TerminalDisconnectReason } from './reconnect-classifier.js'
import {
  computeGraphFingerprint,
  createStandaloneReconnectController,
  type StandaloneReconnectController,
} from './standalone-reconnect-controller.js'
import {
  bounded,
  createStandalonePostClient,
  ManagerBootstrapTransportError,
  ManagerEntryDeniedError,
  ManagerEntryTransportError,
  ManagerOpenTransportError,
  ManagerOpenUnavailableError,
  ManagerReconnectRequiredError,
  ManagerResumeExpiredError,
  ManagerResumeTransportError,
  ManagerSessionTransportError,
  ManagerTerminalDisconnectError,
  record,
  verifyInitialGraphs,
} from './standalone-client-http.js'

const tokenPattern = /^[a-f0-9]{64}$/u
const scopePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const bundleUrl = '/api/renderer/bundle.js'
const immutableBundleUrlPattern = /^\/api\/renderer\/bundle\/[a-f0-9]{64}\.js$/u
const heartbeatMilliseconds = 15_000
const bootMilliseconds = 60_000
const resumeMilliseconds = 45_000
const resumePendingLimit = 80
const resumePollMilliseconds = 250
import { createStandaloneSessionStorage } from './standalone-client-session-storage.js'
import {
  createCookieBackedResourceAuth,
  type PrincipalWindow,
  publishSessionPrincipal,
  readEmbeddedSessionPrincipal,
} from './standalone-session-principal.js'

type Runtime = Parameters<typeof createManagerRendererLifecycleClient>[0]['runtime']
type ResourceFactory = typeof createManagerResourceAuthClient
type Composition = {
  readonly certifiedWebPublicKey?: JsonWebKey | null
  startStandaloneManagerComposition(
    signal: AbortSignal,
    verifySession: () => Promise<boolean>,
    onResultUnknown: (source?: 'permission-policy') => void,
    registerPolicyAdopter?: (adopt: StandaloneDomPolicyAdopter) => void,
    permissionSigner?: StandalonePermissionSigner,
    registerCertifiedAdopter?: (sink: StandaloneCertifiedAdopter) => void,
  ): Promise<CordisXRuntimeHandle>
}
type Browser = PrincipalWindow & {
  __cordisxRuntime?: CordisXRuntimeHandle
  __cordisxPluginGenerationResourcesV1?: ManagerRendererResourceRegistry
}

/**
 * Start one owner-authorized Manager document. The bearer token stays in
 * memory. A tab-local non-secret handle and an HttpOnly cookie permit a fresh
 * session after confirmed retirement; uncertain operations are never replayed.
 */
export function startStandaloneManager(input: {
  readonly window: Window
  readonly freshBundleGeneration?: boolean
  /** Enable non-destructive background auto-reconnect & seamless in-place session recovery. */
  readonly autoReconnect?: boolean
  readonly onShellProjection?: (projection: ShellProjection) => void
  readonly onConnectionStateChange?: (state: 'connected' | 'reconnecting' | 'reconnected' | 'upgrading') => void
  readonly onTerminalDisconnect?: (reason: TerminalDisconnectReason) => void
  readonly onUpgradeReloadRequired?: () => void
  readonly onUnavailable?: (
    reason?:
      | 'result-unknown'
      | 'refresh'
      | 'dev-reload'
      | 'insecure-context'
      | 'open-refused'
      | 'open-interrupted'
      | 'bootstrap-interrupted'
      | 'resume-interrupted'
      | 'owner-quiesced',
  ) => void
  /** Test seams. The application uses the fixed service worker and native ESM import. */
  readonly createResourceAuth?: ResourceFactory
  readonly importBundle?: (url: string) => Promise<Composition>
}): { readonly ready: Promise<boolean>; close(): Promise<void>; retryNow(): void } {
  const browser = input.window as Browser
  const lifetime = new AbortController()
  let settleRendererAdmission!: (admitted: boolean) => void
  const rendererAdmission = new Promise<boolean>(resolve => {
    settleRendererAdmission = resolve
  })
  const workerContainer = browser.navigator.serviceWorker
  let closed = false
  let closing: Promise<void> | undefined
  let sessionToken: string | undefined
  let resourceAuth: ManagerResourceAuthClient | undefined
  let removeBindings: ReturnType<typeof installIndependentHostBindings> | undefined
  let runtime: Runtime | undefined
  let policyAdopter: StandaloneDomPolicyAdopter | undefined
  let permissionSigner: StandalonePermissionSigner | undefined
  let certifiedSync: Awaited<ReturnType<typeof createStandaloneCertifiedSync>> | undefined
  let graphLoader: ManagerRendererStageLoader | undefined
  let lifecycle: ReturnType<typeof createManagerRendererLifecycleClient> | undefined
  let pump: ReturnType<typeof startManagerRendererLifecyclePump> | undefined
  let stopShellCacheSync: (() => void) | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let heartbeatRunning = false
  let watchWorker = false
  let notified = false
  let admissionConfirmed = false
  let resumeId: string | undefined
  let resumeRetrySafe = false
  let navigating = false
  let navigationTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectController: StandaloneReconnectController | undefined

  const post = createStandalonePostClient({
    fetch: (resource, init) => browser.fetch(resource, init),
    lifetimeSignal: lifetime.signal,
    isClosed: () => closed,
    getResumeId: () => resumeId,
  })
  const sessionStorage = createStandaloneSessionStorage(browser)
  const { entryAttempt, forgetEntryAttempt, readResumeId, resumeAttempt, forgetResumeAttempt, saveResumeId } =
    sessionStorage
  const forgetResumeId = () => {
    sessionStorage.forgetResumeId(resumeId)
    resumeId = undefined
  }
  const exchangeEntry = async (token: string, attempt: string | undefined): Promise<Record<string, unknown>> => {
    const body = { token, resume: true, ...(attempt ? { attempt } : {}) }
    try {
      return await post('/api/session', body, undefined, true)
    } catch (error) {
      // The owner serializes exchanges for the same attempt and confirms the
      // prior session is retired before issuing another. Legacy exchanges and
      // explicit denials cannot be retried safely.
      if (attempt === undefined || !(error instanceof ManagerEntryTransportError)) throw error
      await bounded(new Promise(resolve => setTimeout(resolve, 100)), lifetime.signal, 1_000)
      return await post('/api/session', body, undefined, true)
    }
  }
  const resumeSession = async (id: string, attempt: string | undefined): Promise<Record<string, unknown>> => {
    let retriedTransport = false
    let pending = 0
    while (pending < resumePendingLimit) {
      let result: Record<string, unknown>
      try {
        result = await post(
          `/api/session/resume/${id}`,
          attempt === undefined ? {} : { attempt },
          undefined,
          true,
          true,
        )
      } catch (error) {
        // The owner retires any session issued by the first exchange before
        // accepting the same attempt again. Never retry a legacy exchange.
        if (retriedTransport || attempt === undefined || !(error instanceof ManagerResumeTransportError)) throw error
        retriedTransport = true
        await bounded(new Promise(resolve => setTimeout(resolve, 100)), lifetime.signal, 1_000)
        continue
      }
      if (result.error !== 'RESUME_PENDING' || Object.keys(result).length !== 1) return result
      // An interrupted exchange can still be retiring the old renderer. The
      // owner allows up to 15 seconds for that confirmation; do not exhaust
      // the polling budget before the owner can report its result.
      pending++
      if (pending < resumePendingLimit) {
        await bounded(new Promise(resolve => setTimeout(resolve, resumePollMilliseconds)), lifetime.signal, 1_000)
      }
    }
    throw new Error('manager-resume-unavailable')
  }
  const revokeServer = async (token: string, preserveResume: boolean) => {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 3_000)
    try {
      await browser.fetch('/api/renderer/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(preserveResume ? { preserveResume: true } : {}),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        keepalive: true,
        signal: abort.signal,
      })
    } catch {
      /* server authority also expires on disconnect */
    } finally {
      clearTimeout(timer)
    }
  }
  const close = (preserveResume = false): Promise<void> => {
    if (closing) return closing
    closed = true
    settleRendererAdmission(false)
    lifetime.abort()
    policyAdopter = undefined
    certifiedSync?.close()
    certifiedSync = undefined
    permissionSigner?.close()
    permissionSigner = undefined
    if (heartbeat !== undefined) clearInterval(heartbeat)
    if (navigationTimer !== undefined) clearTimeout(navigationTimer)
    reconnectController?.stop()
    reconnectController = undefined
    stopShellCacheSync?.()
    stopShellCacheSync = undefined
    browser.removeEventListener('beforeunload', onBeforeUnload)
    browser.removeEventListener('pagehide', onPageHide)
    workerContainer?.removeEventListener('controllerchange', onControllerChange)
    removeBindings?.()
    const token = sessionToken
    sessionToken = undefined
    if (!preserveResume) forgetResumeId()
    const pending: Promise<unknown>[] = []
    if (resourceAuth) pending.push(resourceAuth.revokeLocal())
    if (pump) pending.push(pump.close())
    else if (lifecycle) pending.push(lifecycle.close())
    else {
      if (runtime) pending.push(Promise.resolve().then(() => runtime?.dispose()))
      if (graphLoader) pending.push(Promise.resolve().then(() => graphLoader?.dispose()))
      else pending.push(Promise.resolve().then(() => browser.__cordisxPluginGenerationResourcesV1?.dispose?.()))
    }
    if (token) pending.push(revokeServer(token, preserveResume))
    closing = Promise.allSettled(pending).then(() => undefined)
    return closing
  }
  const fail = (
    reason?: 'result-unknown' | 'insecure-context' | 'dev-reload',
    interruptedTransport = false,
    openUnavailable = false,
    startupTransport?: 'open' | 'bootstrap' | 'resume',
  ) => {
    if (closed) return
    const uncertain = reason === 'result-unknown' || removeBindings?.canQuiesce() === false
      || interruptedTransport && removeBindings?.canRecoverAfterTransport() === false
    // Before runtime admission, a lost bootstrap response has dispatched no
    // user operation. The owner still confirms retirement before resuming.
    const initialIdle = !uncertain && resumeId !== undefined && sessionToken !== undefined
      && !admissionConfirmed && lifecycle === undefined && removeBindings === undefined && runtime === undefined
    const retryableOpen = initialIdle && openUnavailable
    const retryableOpenTransport = initialIdle && startupTransport === 'open'
    const retryableBootstrap = initialIdle && startupTransport === 'bootstrap'
    const retryableResumeTransport = !uncertain && resumeRetrySafe && resumeId !== undefined
      && sessionToken === undefined
      && startupTransport === 'resume'
    const refresh = !uncertain && resumeId !== undefined && (
      interruptedTransport && admissionConfirmed
        && lifecycle?.canResume() === true && removeBindings?.canRecoverAfterTransport() === true
      || retryableOpen || retryableOpenTransport || retryableBootstrap
    )
    if (!notified) {
      notified = true
      try {
        input.onUnavailable?.(
          uncertain
            ? 'result-unknown'
            : reason === 'insecure-context'
            ? reason
            : retryableOpen
            ? 'open-refused'
            : retryableOpenTransport
            ? 'open-interrupted'
            : retryableBootstrap
            ? 'bootstrap-interrupted'
            : retryableResumeTransport
            ? 'resume-interrupted'
            : refresh
            ? (reason === 'dev-reload' ? 'dev-reload' : 'refresh')
            : undefined,
        )
      } catch { /* presentation cannot keep an invalid session alive */ }
    }
    // An interrupted exchange has not dispatched a new session operation. The
    // same tab can retry it; the owner still has to confirm every retirement.
    void close(refresh || sessionToken === undefined && resumeId !== undefined)
  }
  const canPreserveResume = () =>
    resumeId !== undefined
    // Before the lifecycle pump exists, no lifecycle command can have been
    // delivered. The owner still has to confirm retirement before resuming.
    && (lifecycle === undefined || lifecycle.canResume())
    && (removeBindings === undefined || removeBindings.canResume())
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    if (!event.isTrusted) return
    navigating = true
    if (navigationTimer !== undefined) clearTimeout(navigationTimer)
    navigationTimer = setTimeout(() => {
      navigating = false
      if (removeBindings?.hasUncertainWrite()) fail('result-unknown')
    }, 3_000)
  }
  const onPageHide = (event: PageTransitionEvent) => {
    void close(event.isTrusted && canPreserveResume())
  }
  const handleTerminalDisconnect = (reason: TerminalDisconnectReason) => {
    if (closed) return
    reconnectController?.stop()
    if (!notified) {
      notified = true
      try {
        if (input.onTerminalDisconnect) {
          input.onTerminalDisconnect(reason)
        } else {
          input.onUnavailable?.(undefined)
        }
      } catch { /* presentation cannot keep a terminated session alive */ }
    }
    void close(false)
  }
  const onControllerChange = () => {
    if (!watchWorker) return
    if (input.autoReconnect && admissionConfirmed) {
      reconnectController?.enter(false)
      return
    }
    fail(undefined, true)
  }
  browser.addEventListener('beforeunload', onBeforeUnload)
  browser.addEventListener('pagehide', onPageHide, { once: true })
  workerContainer?.addEventListener('controllerchange', onControllerChange)

  const ready = (async (): Promise<boolean> => {
    try {
      const url = new URL(browser.location.href)
      if (!isManagerBrowserOrigin(url.origin) || !isManagerDocumentAddress(url.pathname + url.search)) {
        throw new Error('manager-origin-invalid')
      }
      const embeddedPrincipal = readEmbeddedSessionPrincipal(browser)
      if (embeddedPrincipal !== undefined) publishSessionPrincipal(browser, embeddedPrincipal)
      const isShareDocument = /^\/share\/[A-Za-z0-9_-]{16,32}$/u.test(url.pathname)
      const entryToken = url.hash.slice(1)
      const isEntry = tokenPattern.test(entryToken)
      const previousResume = isShareDocument ? undefined : readResumeId()
      const useCookieLanTransport = browser.isSecureContext === false && !workerContainer && !isEntry && !previousResume
      if (browser.isSecureContext === false && !workerContainer && (isEntry || previousResume !== undefined)) {
        fail('insecure-context')
        return false
      }
      if (isEntry && url.pathname !== '/') throw new Error('manager-entry-invalid')
      if (!isEntry && url.hash) browser.history.replaceState(null, '', url.pathname + url.search)
      resumeId = previousResume
      if (isEntry) forgetResumeId()
      const attempt = isEntry ? entryAttempt() : undefined
      const recoveryAttempt = !isEntry && previousResume ? resumeAttempt(previousResume) : undefined
      resumeRetrySafe = recoveryAttempt !== undefined
      let usedDirect = false
      const exchangeCookieSession = async () => await post('/api/session', { cookie: true }, undefined, true)
      const direct = async () => {
        usedDirect = true
        const attempt = entryAttempt()
        const payload = { direct: true, resume: true, ...(attempt ? { attempt } : {}) }
        try {
          return await post('/api/session', payload, undefined, true)
        } catch (error) {
          if (error instanceof ManagerEntryDeniedError && !isEntry) return await exchangeCookieSession()
          if (attempt === undefined || !(error instanceof ManagerEntryTransportError)) throw error
          await bounded(new Promise(resolve => setTimeout(resolve, 100)), lifetime.signal, 1_000)
          return await post('/api/session', payload, undefined, true)
        }
      }
      let exchanged: Record<string, unknown>
      if (isShareDocument || useCookieLanTransport) {
        exchanged = await exchangeCookieSession()
      } else if (isEntry) {
        try {
          exchanged = await exchangeEntry(entryToken, attempt)
        } catch (error) {
          if (!(error instanceof ManagerEntryDeniedError)) throw error
          exchanged = await direct()
        }
      } else if (previousResume === undefined) {
        exchanged = await direct()
      } else {
        try {
          exchanged = await bounded(
            resumeSession(previousResume, recoveryAttempt),
            lifetime.signal,
            resumeMilliseconds,
            new ManagerResumeTransportError('manager-resume-timeout'),
          )
        } catch (error) {
          if (!(error instanceof ManagerResumeExpiredError)) throw error
          forgetResumeId()
          exchanged = await direct()
        }
      }
      if (!exchanged || typeof exchanged.token !== 'string' || !tokenPattern.test(exchanged.token)) {
        throw new Error('manager-session-invalid')
      }
      if (Object.keys(exchanged).some(key => key !== 'token' && key !== 'resumeId')) {
        throw new Error('manager-session-invalid')
      }
      sessionToken = exchanged.token
      const nextResume = saveResumeId(exchanged.resumeId)
      if (!nextResume) forgetResumeId()
      resumeId = nextResume
      if (!isEntry) forgetResumeAttempt(previousResume)
      if (isEntry) {
        // Keep the bootstrap in the fragment until exchange succeeds, then
        // remove it before starting any owner operation.
        browser.history.replaceState(null, '', `${url.pathname}${url.search}`)
      }
      if (isEntry || usedDirect) forgetEntryAttempt()
      // Overlap WebCrypto ECDSA keygen with /api/renderer/open (+ combined bootstrap) and SW bind.
      const hasWebCryptoKeygen = typeof browser.crypto?.subtle?.generateKey === 'function'
      const preparedPermissionKey = hasWebCryptoKeygen
        ? prepareStandalonePermissionKey(browser.crypto).catch(() => undefined)
        : undefined
      const preparedKeyHandle = preparedPermissionKey === undefined
        ? undefined
        : await preparedPermissionKey
      const preparedPublicKey = preparedPermissionPublicKey(preparedKeyHandle)
      // The server retires the prior recovery cookie on the first authorized
      // request. Accept that Set-Cookie without sending cookies to other APIs.
      const openPayload = {
        bootstrap: true,
        ...(preparedPublicKey === undefined ? {} : { permissionPublicKey: preparedPublicKey }),
      }
      const opened = record(
        await post('/api/renderer/open', openPayload, sessionToken, true),
        [
          'status',
          'rendererId',
          'generation',
          'profileId',
          'channels',
          'commands',
        ],
        ['shellProjection', 'principal', 'bootstrap'],
      )
      if (opened.principal !== undefined) publishSessionPrincipal(browser, opened.principal)
      if (
        opened.status !== 'ok' || opened.commands !== true
        || typeof opened.rendererId !== 'string' || !tokenPattern.test(opened.rendererId)
        || typeof opened.generation !== 'string' || !scopePattern.test(opened.generation)
        || typeof opened.profileId !== 'string' || !scopePattern.test(opened.profileId)
        || !Array.isArray(opened.channels)
        || opened.channels.some(channel =>
          typeof channel !== 'string' || !Object.hasOwn(INDEPENDENT_HOST_CHANNELS, channel)
        )
        || new Set(opened.channels).size !== opened.channels.length
      ) throw new Error('manager-owner-unavailable')
      let currentScope = { rendererId: opened.rendererId, generation: opened.generation, profileId: opened.profileId }
      if (opened.shellProjection !== undefined) {
        const projected = parseShellProjection(opened.shellProjection)
        if (projected) {
          try {
            input.onShellProjection?.(projected)
          } catch { /* Starting shell hydration cannot disrupt session bootstrap. */ }
          try {
            writeSessionShellProjection(browser.sessionStorage, url.origin, currentScope.profileId, projected)
          } catch { /* sessionStorage may be unavailable */ }
        }
      }
      let currentToken = sessionToken
      const checkSession = async (): Promise<'current' | 'transport' | 'reconnect' | 'unavailable' | 'terminal'> => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const state = record(await post('/api/renderer/session', {}, currentToken), [
              'current',
              'rendererId',
              'generation',
            ])
            return state.current === true && state.rendererId === currentScope.rendererId
                && state.generation === currentScope.generation
              ? 'current'
              : 'unavailable'
          } catch (error) {
            if (error instanceof ManagerTerminalDisconnectError && !closed) {
              handleTerminalDisconnect(error.reason)
              return 'terminal'
            }
            if (error instanceof ManagerReconnectRequiredError && !closed) return 'reconnect'
            // Only this read-only check may be retried. An explicit rejection,
            // invalid response, or mismatched owner remains immediately fatal.
            if (!(error instanceof ManagerSessionTransportError) || closed) return 'unavailable'
            if (attempt !== 0) return 'transport'
            try {
              await bounded(new Promise(resolve => setTimeout(resolve, 100)), lifetime.signal, 1_000)
            } catch {
              return 'unavailable'
            }
          }
        }
        return 'unavailable'
      }
      const isSessionCurrent = async (): Promise<boolean> => {
        const current = await checkSession()
        if (current === 'terminal') return false
        if (current === 'reconnect') {
          if (input.autoReconnect && admissionConfirmed) reconnectController?.enter(false)
          else fail(undefined, true)
        }
        return current === 'current'
      }
      const verifyReviewSession = Object.assign(async (): Promise<boolean> => {
        if (!await rendererAdmission || closed || !resourceAuth || lifecycle?.canResume() !== true) return false
        if (await resourceAuth.isBound() !== true) {
          if (input.autoReconnect && admissionConfirmed) reconnectController?.enter(false)
          else fail()
          return false
        }
        const current = await isSessionCurrent()
        if (!current) {
          if (input.autoReconnect && admissionConfirmed) reconnectController?.enter(false)
          else fail()
        }
        return current && !closed && lifecycle?.canResume() === true
      }, { isAdmitted: () => admissionConfirmed && !closed })
      resourceAuth = useCookieLanTransport
        ? createCookieBackedResourceAuth()
        : (input.createResourceAuth ?? createManagerResourceAuthClient)({
          window: browser,
          sessionToken: currentToken,
          isSessionCurrent,
        })
      const signerPending = opened.channels.includes('permission-policy') && hasWebCryptoKeygen
        ? (() => {
          const creating = createStandalonePermissionSigner(currentScope, {
            crypto: browser.crypto,
            ...(preparedPermissionKey === undefined ? {} : { preparedKey: preparedPermissionKey }),
          })
          void creating.then(signer => {
            if (closed) signer.close()
          }, () => undefined)
          return creating
        })()
        : undefined
      if (!await resourceAuth.start() || closed) throw new Error('manager-resource-unavailable')
      if (!await resourceAuth.isBound() || closed) throw new Error('manager-resource-unavailable')
      if (
        (resourceAuth.supportsHostChunks?.() === false || resourceAuth.supportsGraphCaching?.() === false)
        && typeof resourceAuth.upgradeController === 'function'
      ) {
        if (!await resourceAuth.upgradeController() || closed) throw new Error('manager-resource-unavailable')
      }
      watchWorker = true
      const startHeartbeat = () => {
        if (heartbeat !== undefined) clearInterval(heartbeat)
        heartbeat = setInterval(() => {
          if (closed || reconnectController?.active || heartbeatRunning || !resourceAuth) return
          heartbeatRunning = true
          void (async () => {
            const bound = await resourceAuth!.isBound()
            if (bound === true) {
              const current = await checkSession()
              if (current === 'terminal') return
              if (current !== 'current') {
                if (input.autoReconnect && admissionConfirmed) {
                  reconnectController?.enter(false)
                } else {
                  fail(undefined, current === 'transport' || current === 'reconnect')
                }
              }
              return
            }
            if (bound !== false) {
              if (input.autoReconnect && admissionConfirmed) reconnectController?.enter(false)
              else fail()
              return
            }
            // A worker may lose its in-memory state without its controller
            // changing. Rebind only while the lifecycle is idle and the owner
            // still recognizes this exact renderer; never replay a command.
            const recovered = await lifecycle?.recoverResources(async () =>
              await isSessionCurrent() && await resourceAuth!.recover()
              && await resourceAuth!.isBound() === true && await isSessionCurrent()
            )
            if (!recovered) {
              if (input.autoReconnect && admissionConfirmed) reconnectController?.enter(false)
              else fail()
            }
          })().catch(() => {
            if (input.autoReconnect && admissionConfirmed) reconnectController?.enter(false)
            else fail()
          }).finally(() => {
            heartbeatRunning = false
          })
        }, heartbeatMilliseconds)
      }
      startHeartbeat()
      if (signerPending !== undefined) {
        permissionSigner = await bounded(signerPending, lifetime.signal, bootMilliseconds)
      }
      const bootstrap = record(
        opened.bootstrap !== undefined
          ? opened.bootstrap
          : await post(
            '/api/renderer/bootstrap',
            permissionSigner === undefined ? {} : { permissionPublicKey: permissionSigner.publicKey },
            currentToken,
          ),
        [
          'status',
          'bundleUrl',
          'initialGraphs',
        ],
        ['principal', 'immutableBundleUrl', 'bootstrapConfig'],
      )
      if (bootstrap.principal !== undefined) publishSessionPrincipal(browser, bootstrap.principal)
      if (bootstrap.status !== 'ok' || bootstrap.bundleUrl !== bundleUrl || !Array.isArray(bootstrap.initialGraphs)) {
        throw new Error('manager-bootstrap-unavailable')
      }
      const initialGraphs = bootstrap.initialGraphs.map(graph => parseManagerRendererGraph(graph, url.origin))
      if (
        initialGraphs.length > 256 || new Set(initialGraphs.map(graph => graph.leaseId)).size !== initialGraphs.length
        || new Set(initialGraphs.map(graph => graph.pluginId)).size !== initialGraphs.length
      ) throw new Error('manager-bootstrap-invalid')
      const initialBundleFingerprint = typeof bootstrap.immutableBundleUrl === 'string'
        ? bootstrap.immutableBundleUrl
        : undefined
      const initialProfileId = currentScope.profileId
      const initialGraphFingerprint = computeGraphFingerprint(initialGraphs)
      const useImmutableBundle = typeof bootstrap.immutableBundleUrl === 'string'
        && immutableBundleUrlPattern.test(bootstrap.immutableBundleUrl)
        && bootstrap.bootstrapConfig !== null
        && typeof bootstrap.bootstrapConfig === 'object'
        && !Array.isArray(bootstrap.bootstrapConfig)
        && resourceAuth.supportsHostChunks?.() !== false
      const targetBundleBase = useImmutableBundle ? bootstrap.immutableBundleUrl as string : bundleUrl
      const bootstrapConfigPayload = useImmutableBundle
        ? { ...(bootstrap.bootstrapConfig as Record<string, unknown>), graphs: initialGraphs }
        : undefined
      removeBindings = installIndependentHostBindings({
        window: browser,
        sessionToken: currentToken,
        channels: opened.channels as IndependentHostChannel[],
        rendererAdmission,
        isNavigating: () => navigating,
        onSessionLost: fail,
        onTerminalDisconnect: handleTerminalDisconnect,
        ...(input.autoReconnect
          ? {
            onRecoverableDisconnect: () => {
              if (admissionConfirmed) reconnectController?.enter(false)
              else fail(undefined, true)
            },
          }
          : {}),
      })
      const importBundle = input.importBundle ?? (async (path: string) => await import(/* @vite-ignore */ path))
      const bundleTarget = input.freshBundleGeneration && resourceAuth.supportsBundleGeneration?.() === true
        ? `${targetBundleBase}#cxg-${
          Array.from(browser.crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
        }`
        : targetBundleBase
      const composition = await bounded(importBundle(bundleTarget), lifetime.signal, bootMilliseconds)
      if (typeof composition?.startStandaloneManagerComposition !== 'function' || !await isSessionCurrent() || closed) {
        throw new Error('manager-owner-unavailable')
      }
      const certifiedWebPublicKey = useImmutableBundle
        ? (bootstrapConfigPayload as { certifiedWebPublicKey?: JsonWebKey | null }).certifiedWebPublicKey
        : composition.certifiedWebPublicKey
      if (certifiedWebPublicKey) {
        if (!opened.channels.includes('certified-trust')) throw new Error('manager-certification-unavailable')
        certifiedSync = await createStandaloneCertifiedSync({
          window: browser,
          publicKey: certifiedWebPublicKey,
          scope: {
            rendererId: currentScope.rendererId,
            profileId: currentScope.profileId,
            ownerGeneration: currentScope.generation,
          },
          requestBinding: async requestId =>
            await post('/api/renderer/binding', {
              channel: 'certified-trust',
              payload: JSON.stringify({ requestId }),
            }, currentToken),
        })
      }
      const starting = Promise.resolve().then(() =>
        composition.startStandaloneManagerComposition(
          lifetime.signal,
          verifyReviewSession,
          (source?: 'permission-policy') => {
            // Permission persistence and its adoption both report unknown
            // results. Only an interrupted navigation may retain recovery;
            // the owner still has to confirm retirement before a new session.
            if (
              source === 'permission-policy' && navigating && removeBindings?.hasUncertainWrite()
              && canPreserveResume()
            ) return
            fail('result-unknown')
          },
          (adopt: StandaloneDomPolicyAdopter) => {
            if (closed || policyAdopter !== undefined || typeof adopt !== 'function') {
              throw new Error('manager-policy-adoption-unavailable')
            }
            policyAdopter = adopt
          },
          permissionSigner,
          certifiedSync === undefined
            ? undefined
            : (sink: StandaloneCertifiedAdopter) => certifiedSync!.registerAdopter(sink),
          ...(bootstrapConfigPayload === undefined ? [] : [bootstrapConfigPayload]),
        )
      )
      void starting.then(started => {
        if (closed) {
          void Promise.allSettled([
            Promise.resolve().then(() => started.dispose()),
            Promise.resolve().then(() => browser.__cordisxPluginGenerationResourcesV1?.dispose?.()),
          ])
        }
      }, () => undefined)
      const startedRuntime = await bounded(starting, lifetime.signal, bootMilliseconds)
      runtime = startedRuntime
      if (
        closed || browser.__cordisxRuntime !== startedRuntime || !await resourceAuth.isBound()
        || !await isSessionCurrent()
      ) {
        throw new Error('manager-runtime-unavailable')
      }
      verifyInitialGraphs(
        initialGraphs,
        startedRuntime,
        currentScope,
        browser.__cordisxSessionPrincipalV1?.mode === 'guest-readonly',
      )
      const registry = browser.__cordisxPluginGenerationResourcesV1
      if (
        !registry || typeof registry.stage !== 'function' || typeof registry.publish !== 'function'
        || typeof registry.retire !== 'function'
      ) throw new Error('manager-resource-unavailable')
      graphLoader = createManagerRendererGraphLoader({ origin: url.origin, registry, initialGraphs })
      lifecycle = createManagerRendererLifecycleClient({
        runtime: startedRuntime,
        scope: currentScope,
        loader: graphLoader,
        onCertifiedCandidate: async () => await (certifiedSync?.refresh() ?? Promise.resolve(false)),
        signal: lifetime.signal,
        onChannelConfiguration: (projection, revision) =>
          startedRuntime.adoptStandaloneChannelProjection?.(projection, revision) === true,
        onManagedServiceState: async value =>
          await (startedRuntime.confirmStandaloneManagedServiceState?.(value) ?? Promise.resolve(false)),
        onManagedServiceAccounts: async value =>
          await (startedRuntime.adoptStandaloneManagedServiceAccounts?.(value) ?? Promise.resolve(false)),
        onDesktopPackageConfiguration: async value =>
          await (startedRuntime.adoptStandaloneDesktopPackageConfig?.(value) ?? Promise.resolve(false)),
        onPermissionPolicy: async value => {
          const adopt = policyAdopter
          return !closed && adopt !== undefined && await adopt(value) && !closed
        },
        onQuiesce: async () => {
          // Do not acknowledge a fence while an operation may have written or
          // while resource recovery has an unresolved result.
          if (!removeBindings?.canQuiesce() || !resourceAuth || heartbeatRunning) return false
          removeBindings()
          certifiedSync?.quiesce()
          if (heartbeat !== undefined) clearInterval(heartbeat)
          heartbeat = undefined
          watchWorker = false
          return await resourceAuth.revokeLocal()
        },
      })
      const startPump = (activeToken: string, activeResumeId: string | undefined) =>
        startManagerRendererLifecyclePump({
          window: browser,
          sessionToken: activeToken,
          ...(activeResumeId === undefined ? {} : { resumeId: activeResumeId }),
          client: lifecycle!,
          preserveClientOnFailure: input.autoReconnect === true,
          canRecoverPoll: () =>
            admissionConfirmed && lifecycle?.canResume() === true
            && removeBindings?.canRecoverAfterTransport() === true,
          onFailure: (reason, terminalReason) => {
            if (reason === 'terminal' && terminalReason !== undefined) {
              handleTerminalDisconnect(terminalReason)
              return
            }
            if (navigating && canPreserveResume()) {
              void close(true)
              return
            }
            if (input.autoReconnect && admissionConfirmed) {
              reconnectController?.enter(false)
              return
            }
            fail(undefined, reason === 'poll-transport')
          },
          onQuiesced: () => {
            if (closed) return
            // The owner accepted the quiescence receipt only after the runtime,
            // bindings and resources were retired. They are intentionally closed,
            // so querying canQuiesce() here would incorrectly report an unknown write.
            const canResume = resumeId !== undefined
            if (!notified) {
              notified = true
              try {
                input.onUnavailable?.(canResume ? 'owner-quiesced' : undefined)
              } catch { /* presentation cannot keep a retired session alive */ }
            }
            void close(canResume)
          },
        })

      if (input.autoReconnect) {
        reconnectController = createStandaloneReconnectController({
          browser,
          origin: url.origin,
          isShareDocument,
          useCookieLanTransport,
          initialBundleFingerprint,
          initialProfileId,
          initialGraphFingerprint,
          isClosed: () => closed,
          isAdmitted: () => admissionConfirmed,
          getResumeId: () => resumeId,
          setResumeId: next => {
            resumeId = next
          },
          saveResumeId,
          forgetResumeId,
          getPermissionPublicKey: () => permissionSigner?.publicKey,
          post,
          record,
          exchangeCookieSession,
          revokeServer,
          isTerminalError: error => error instanceof ManagerTerminalDisconnectError ? error.reason : undefined,
          isEntryDeniedError: error => error instanceof ManagerEntryDeniedError,
          isResumeExpiredError: error => error instanceof ManagerResumeExpiredError,
          pauseTransport: () => {
            if (heartbeat !== undefined) {
              clearInterval(heartbeat)
              heartbeat = undefined
            }
            pump?.stopTransport()
            certifiedSync?.pause()
          },
          applyHotSwap: async ({ token: nextToken, resumeId: nextResume, scope: nextScope }) => {
            const reboundResource = resourceAuth?.rebind ? await resourceAuth.rebind(nextToken) : true
            if (!reboundResource || closed) return 'retry'
            if (!lifecycle?.rebindScope(nextScope)) return 'upgrade'
            sessionToken = nextToken
            currentToken = nextToken
            currentScope = nextScope
            removeBindings?.rebindSession(nextToken)
            permissionSigner?.updateScope(nextScope)
            if (certifiedSync) {
              void certifiedSync.rebind(
                {
                  rendererId: nextScope.rendererId,
                  profileId: nextScope.profileId,
                  ownerGeneration: nextScope.generation,
                },
                async requestId =>
                  await post('/api/renderer/binding', {
                    channel: 'certified-trust',
                    payload: JSON.stringify({ requestId }),
                  }, nextToken),
              ).catch(() => false)
            }
            const nextPump = startPump(nextToken, nextResume)
            pump = nextPump
            const nextAdmitted = await nextPump.admitted
            if (!nextAdmitted || closed) {
              nextPump.stopTransport()
              return 'retry'
            }
            startHeartbeat()
            return 'ok'
          },
          ...(input.onConnectionStateChange === undefined
            ? {}
            : { onConnectionStateChange: input.onConnectionStateChange }),
          onTerminalDisconnect: handleTerminalDisconnect,
          ...(input.onUpgradeReloadRequired === undefined
            ? {}
            : { onUpgradeReloadRequired: input.onUpgradeReloadRequired }),
          closeForUpgrade: () => void close(false),
        })
      }

      pump = startPump(currentToken, resumeId)
      const admitted = await pump.admitted
      if (admitted && !closed && certifiedSync) {
        await certifiedSync.startAfterAdmission()
      }
      settleRendererAdmission(admitted && !closed)
      if (!admitted || closed) throw new Error('manager-admission-unavailable')
      admissionConfirmed = true
      stopShellCacheSync = attachStandaloneShellCacheSync({
        runtime: startedRuntime,
        storage: (() => {
          try {
            return browser.sessionStorage
          } catch {
            return undefined
          }
        })(),
        origin: url.origin,
        profileId: currentScope.profileId,
        postUpdates: async updates => {
          if (closed || !sessionToken || browser.__cordisxSessionPrincipalV1?.mode === 'guest-readonly') return
          await post('/api/renderer/shell-cache', { updates }, sessionToken)
        },
      })
      startStandaloneDevReload({
        window: browser,
        signal: lifetime.signal,
        canReload: () =>
          resumeId !== undefined && lifecycle?.canResume() === true
          && removeBindings?.canReloadForDevelopment() === true,
        reportSafety: async safe => {
          await browser.fetch('/api/dev/safety', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${sessionToken}` },
            body: JSON.stringify({ safe }),
            cache: 'no-store',
            credentials: 'omit',
            signal: lifetime.signal,
          })
        },
        reload: () => fail(resourceAuth?.supportsBundleGeneration?.() === true ? 'dev-reload' : undefined, true),
      })
      return true
    } catch (error) {
      // Navigation can abort a startup request after beforeunload but before
      // pagehide. Preserve only the same idle session that pagehide could
      // preserve; the owner still has to confirm its retirement.
      if (error instanceof ManagerTerminalDisconnectError) {
        handleTerminalDisconnect(error.reason)
      } else if (input.autoReconnect && error instanceof ManagerEntryDeniedError) {
        const isSharePath = /^\/share\/[A-Za-z0-9_-]{16,32}$/u.test(browser.location.pathname)
        handleTerminalDisconnect(isSharePath ? 'share-revoked' : 'auth-required')
      } else if (navigating && canPreserveResume()) {
        void close(true)
      } else {
        fail(
          undefined,
          false,
          error instanceof ManagerOpenUnavailableError,
          error instanceof ManagerOpenTransportError
            ? 'open'
            : error instanceof ManagerBootstrapTransportError
            ? 'bootstrap'
            : error instanceof ManagerResumeTransportError
            ? 'resume'
            : undefined,
        )
      }
      return false
    }
  })()
  return {
    ready,
    close: () => close(false),
    retryNow: () => {
      if (!closed) reconnectController?.retryNow()
    },
  }
}
