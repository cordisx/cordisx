import type { OwnerDocumentPrincipalBinding } from '../launcher/owner-document-rpc.js'
import { type ManagerRendererGraph, parseManagerRendererGraph } from './graph-stage-loader.js'
import { computeReconnectDelayMs, type TerminalDisconnectReason } from './reconnect-classifier.js'
import { type PrincipalWindow, publishSessionPrincipal } from './standalone-session-principal.js'

const tokenPattern = /^[a-f0-9]{64}$/u
const scopePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u

export type ReconnectScope = Readonly<{ rendererId: string; generation: string; profileId: string }>

export function isCertifiedWebPublicKey(value: unknown): value is JsonWebKey {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const jwk = value as Record<string, unknown>
  return jwk.kty === 'EC' && jwk.crv === 'P-256' && typeof jwk.x === 'string' && typeof jwk.y === 'string'
}

export function extractOwnerDocumentBindings(
  bootstrapConfig: unknown,
): readonly OwnerDocumentPrincipalBinding[] | undefined {
  if (bootstrapConfig === null || typeof bootstrapConfig !== 'object' || Array.isArray(bootstrapConfig)) {
    return undefined
  }
  const metadata = (bootstrapConfig as { metadata?: unknown }).metadata
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const bindings = (metadata as { ownerDocumentBindings?: unknown }).ownerDocumentBindings
  return Array.isArray(bindings) ? bindings as readonly OwnerDocumentPrincipalBinding[] : undefined
}

export function computeGraphFingerprint(graphs: readonly ManagerRendererGraph[]): string {
  return graphs.map(graph => `${graph.pluginId}=${graph.moduleGeneration}`).sort().join('\n')
}

export interface StandaloneReconnectController {
  readonly active: boolean
  enter(immediate?: boolean): void
  retryNow(): void
  stop(): void
}

/**
 * Non-destructive background exponential-backoff reconnect & seamless in-place
 * hot-swap controller for an admitted standalone Manager tab.
 */
export function createStandaloneReconnectController(input: {
  readonly browser: PrincipalWindow
  readonly origin: string
  readonly isShareDocument: boolean
  readonly useCookieLanTransport: boolean
  readonly initialBundleFingerprint: string | undefined
  readonly initialProfileId: string
  readonly initialGraphFingerprint: string
  readonly isClosed: () => boolean
  readonly isAdmitted: () => boolean
  readonly getResumeId: () => string | undefined
  readonly setResumeId: (next: string | undefined) => void
  readonly saveResumeId: (raw: unknown) => string | undefined
  readonly forgetResumeId: () => void
  readonly resumeAttempt: (id: string) => string | undefined
  readonly forgetResumeAttempt: (id: string | undefined) => void
  readonly resumeSession: (id: string, attempt: string | undefined) => Promise<Record<string, unknown>>
  readonly getPermissionPublicKey: () => JsonWebKey | undefined
  readonly post: (
    path: string,
    body: unknown,
    token?: string,
    withCookies?: boolean,
    allowPending?: boolean,
  ) => Promise<Record<string, unknown>>
  readonly record: (
    value: unknown,
    keys: readonly string[],
    optionalKeys?: readonly string[],
  ) => Record<string, unknown>
  readonly exchangeCookieSession: () => Promise<Record<string, unknown>>
  readonly revokeServer: (token: string, preserveResume: boolean) => Promise<void>
  readonly isTerminalError: (error: unknown) => TerminalDisconnectReason | undefined
  readonly isEntryDeniedError: (error: unknown) => boolean
  readonly isResumeTransportError: (error: unknown) => boolean
  readonly pauseTransport: () => void
  readonly applyHotSwap: (next: {
    readonly token: string
    readonly resumeId: string | undefined
    readonly scope: ReconnectScope
    readonly certifiedWebPublicKey?: JsonWebKey
    readonly ownerDocumentBindings?: readonly OwnerDocumentPrincipalBinding[]
  }) => Promise<'ok' | 'upgrade' | 'retry'>
  readonly onConnectionStateChange?: (state: 'connected' | 'reconnecting' | 'reconnected' | 'upgrading') => void
  readonly onTerminalDisconnect: (reason: TerminalDisconnectReason) => void
  readonly onUpgradeReloadRequired?: () => void
  readonly closeForUpgrade: () => void
}): StandaloneReconnectController {
  let active = false
  let attemptInFlight = false
  let attemptCount = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let removeWakeupListeners: (() => void) | undefined

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const stop = () => {
    clearTimer()
    removeWakeupListeners?.()
    removeWakeupListeners = undefined
    active = false
  }

  const triggerUpgradeReload = () => {
    if (input.isClosed()) return
    stop()
    try {
      input.onConnectionStateChange?.('upgrading')
    } catch { /* ignore */ }
    if (input.onUpgradeReloadRequired) {
      try {
        input.onUpgradeReloadRequired()
      } catch { /* ignore */ }
    } else {
      try {
        input.browser.location.reload()
      } catch { /* ignore */ }
    }
    input.closeForUpgrade()
  }

  const acquireFreshSession = async (): Promise<Record<string, unknown>> => {
    if (input.isShareDocument || input.useCookieLanTransport) {
      return await input.exchangeCookieSession()
    }
    const existingResumeId = input.getResumeId()
    if (existingResumeId !== undefined) {
      const attempt = input.resumeAttempt(existingResumeId)
      try {
        const candidate = await input.resumeSession(existingResumeId, attempt)
        if (typeof candidate.token === 'string' && tokenPattern.test(candidate.token)) {
          return candidate
        }
      } catch (error) {
        if (input.isTerminalError(error) !== undefined) throw error
        if (input.isResumeTransportError(error)) {
          // Keep existingResumeId while the server is still unreachable.
          throw error
        }
        input.forgetResumeAttempt(existingResumeId)
        input.forgetResumeId()
      }
    }
    try {
      return await input.post('/api/session', { direct: true, resume: true }, undefined, true)
    } catch (error) {
      if (input.isTerminalError(error) !== undefined) throw error
      if (input.isEntryDeniedError(error)) {
        return await input.exchangeCookieSession()
      }
      throw error
    }
  }

  const scheduleNext = () => {
    if (input.isClosed() || !active || timer !== undefined) return
    const delay = computeReconnectDelayMs(attemptCount)
    attemptCount += 1
    timer = setTimeout(() => {
      timer = undefined
      void runAttempt()
    }, delay)
  }

  const runAttempt = async (): Promise<void> => {
    if (input.isClosed() || !active || attemptInFlight) return
    attemptInFlight = true
    let candidateToken: string | undefined
    let adopted = false
    const previousResumeForAttempt = input.getResumeId()
    try {
      const freshExchanged = await acquireFreshSession()
      if (input.isClosed() || !active) return
      if (!freshExchanged || typeof freshExchanged.token !== 'string' || !tokenPattern.test(freshExchanged.token)) {
        throw new Error('manager-session-invalid')
      }
      candidateToken = freshExchanged.token
      // Do NOT write `cordisx-manager-resume-id` to sessionStorage yet: wait until
      // `/api/renderer/open` (which delivers Set-Cookie deleting the prior resume cookie)
      // and `applyHotSwap` admission both complete.
      const nextResumeCandidate = typeof freshExchanged.resumeId === 'string'
          && tokenPattern.test(freshExchanged.resumeId)
        ? freshExchanged.resumeId
        : undefined
      const permKey = input.getPermissionPublicKey()
      const freshOpened = input.record(
        await input.post(
          '/api/renderer/open',
          { bootstrap: true, ...(permKey === undefined ? {} : { permissionPublicKey: permKey }) },
          candidateToken,
          true,
        ),
        ['status', 'rendererId', 'generation', 'profileId', 'channels', 'commands'],
        ['shellProjection', 'principal', 'bootstrap'],
      )
      if (input.isClosed() || !active) {
        void input.revokeServer(candidateToken, false)
        return
      }
      if (freshOpened.principal !== undefined) publishSessionPrincipal(input.browser, freshOpened.principal)
      if (
        freshOpened.status !== 'ok' || freshOpened.commands !== true
        || typeof freshOpened.rendererId !== 'string' || !tokenPattern.test(freshOpened.rendererId)
        || typeof freshOpened.generation !== 'string' || !scopePattern.test(freshOpened.generation)
        || typeof freshOpened.profileId !== 'string' || !scopePattern.test(freshOpened.profileId)
      ) {
        throw new Error('manager-owner-unavailable')
      }
      const nextScope: ReconnectScope = {
        rendererId: freshOpened.rendererId,
        generation: freshOpened.generation,
        profileId: freshOpened.profileId,
      }
      const freshBootstrap = input.record(
        freshOpened.bootstrap !== undefined
          ? freshOpened.bootstrap
          : await input.post(
            '/api/renderer/bootstrap',
            permKey === undefined ? {} : { permissionPublicKey: permKey },
            candidateToken,
          ),
        ['status', 'bundleUrl', 'initialGraphs'],
        ['principal', 'immutableBundleUrl', 'bootstrapConfig'],
      )
      if (freshBootstrap.status !== 'ok' || !Array.isArray(freshBootstrap.initialGraphs)) {
        throw new Error('manager-bootstrap-unavailable')
      }
      const nextGraphs = freshBootstrap.initialGraphs.map(graph => parseManagerRendererGraph(graph, input.origin))
      const nextBundleFingerprint = typeof freshBootstrap.immutableBundleUrl === 'string'
        ? freshBootstrap.immutableBundleUrl
        : undefined
      const sameBuild = nextBundleFingerprint === input.initialBundleFingerprint
        && nextScope.profileId === input.initialProfileId
        && computeGraphFingerprint(nextGraphs) === input.initialGraphFingerprint
      if (!sameBuild) {
        void input.revokeServer(candidateToken, false)
        triggerUpgradeReload()
        return
      }

      const nextBootstrapConfig = freshBootstrap.bootstrapConfig !== null
          && typeof freshBootstrap.bootstrapConfig === 'object'
          && !Array.isArray(freshBootstrap.bootstrapConfig)
        ? freshBootstrap.bootstrapConfig as Readonly<Record<string, unknown>>
        : undefined
      const nextCertifiedWebPublicKey = isCertifiedWebPublicKey(nextBootstrapConfig?.certifiedWebPublicKey)
        ? nextBootstrapConfig.certifiedWebPublicKey
        : undefined
      const nextOwnerDocumentBindings = extractOwnerDocumentBindings(nextBootstrapConfig)
      const swapResult = await input.applyHotSwap({
        token: candidateToken,
        resumeId: nextResumeCandidate,
        scope: nextScope,
        ...(nextCertifiedWebPublicKey === undefined ? {} : { certifiedWebPublicKey: nextCertifiedWebPublicKey }),
        ...(nextOwnerDocumentBindings === undefined ? {} : { ownerDocumentBindings: nextOwnerDocumentBindings }),
      })
      if (swapResult === 'upgrade') {
        void input.revokeServer(candidateToken, false)
        triggerUpgradeReload()
        return
      }
      if (swapResult === 'retry') {
        void input.revokeServer(candidateToken, false)
        throw new Error('manager-hotswap-retry')
      }
      adopted = true
      const persistedResume = input.saveResumeId(nextResumeCandidate)
      if (persistedResume) input.setResumeId(persistedResume)
      else input.forgetResumeId()
      input.forgetResumeAttempt(previousResumeForAttempt)
      stop()
      attemptCount = 0
      try {
        input.onConnectionStateChange?.('reconnected')
      } catch { /* ignore */ }
      try {
        const CustomEventCtor = (input.browser as Window & { CustomEvent?: typeof CustomEvent }).CustomEvent
          ?? (typeof CustomEvent === 'function' ? CustomEvent : undefined)
        if (CustomEventCtor && typeof input.browser.dispatchEvent === 'function') {
          input.browser.dispatchEvent(
            new CustomEventCtor('cordisx:reconnected', {
              detail: { generation: nextScope.generation, rendererId: nextScope.rendererId },
            }),
          )
        }
      } catch { /* ignore */ }
    } catch (error) {
      if (candidateToken && !adopted) {
        void input.revokeServer(candidateToken, false)
      }
      if (input.isClosed()) return
      const terminalReason = input.isTerminalError(error)
      if (terminalReason !== undefined) {
        stop()
        input.onTerminalDisconnect(terminalReason)
        return
      }
      if (input.isEntryDeniedError(error)) {
        stop()
        input.onTerminalDisconnect(input.isShareDocument ? 'share-revoked' : 'auth-required')
        return
      }
      scheduleNext()
    } finally {
      attemptInFlight = false
    }
  }

  const enter = (immediate = false) => {
    if (input.isClosed() || !input.isAdmitted()) return
    if (!active) {
      active = true
      attemptCount = 0
      input.pauseTransport()
      try {
        input.onConnectionStateChange?.('reconnecting')
      } catch { /* ignore */ }
      const onWakeup = () => {
        if (input.isClosed() || !active) return
        clearTimer()
        attemptCount = 0
        void runAttempt()
      }
      const onVisibility = () => {
        if (input.browser.document?.visibilityState === 'visible') onWakeup()
      }
      input.browser.addEventListener('online', onWakeup)
      input.browser.addEventListener('focus', onWakeup)
      input.browser.document?.addEventListener?.('visibilitychange', onVisibility)
      removeWakeupListeners = () => {
        input.browser.removeEventListener('online', onWakeup)
        input.browser.removeEventListener('focus', onWakeup)
        input.browser.document?.removeEventListener?.('visibilitychange', onVisibility)
      }
      if (immediate) void runAttempt()
      else scheduleNext()
      return
    }
    if (immediate && !attemptInFlight) {
      clearTimer()
      attemptCount = 0
      void runAttempt()
    }
  }

  return {
    get active() {
      return active
    },
    enter,
    retryNow: () => {
      if (!input.isClosed() && active) enter(true)
    },
    stop,
  }
}
