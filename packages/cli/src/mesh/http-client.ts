import type { MeshAuth } from './auth.js'
import {
  DEFAULT_HAPPY_EYEBALLS_STAGGER_MS,
  DEFAULT_PREFERRED_ENDPOINT_TTL_MS,
  DEFAULT_PRIORITY_UPGRADE_INTERVAL_MS,
  dialEndpointsHappyEyeballs,
  type EndpointCandidate,
  isIdempotentMeshRequest,
  type PreferredEndpointEntry,
  selectOrderedEndpointCandidates,
} from './endpoint-prober.js'
import type { MeshHttpMethod, MeshNodeDescriptor, MeshPrincipalAssertion } from './protocol-v1.js'

export type { PreferredEndpointEntry }

export interface MeshHttpResponse<T = unknown> {
  readonly ok: boolean
  readonly status: number
  readonly data?: T
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface MeshRawHttpResponse {
  readonly ok: boolean
  readonly status: number
  readonly contentType: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
  readonly errorMessage?: string
}

export interface MeshSseFrame {
  readonly event: string
  readonly id?: string
  readonly data: string
}

export interface MeshSseSubscription {
  close(): void
  readonly closed: Promise<void>
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface MeshPeerHttpClientOptions {
  readonly fetch?: FetchLike
  readonly now?: () => number
  readonly staggerMs?: number
  readonly preferredEndpointTtlMs?: number
  readonly priorityUpgradeIntervalMs?: number
}

const STATUS_PROBE_PATH = '/mesh/v1/status'

function cancelResponseBody(res: Response): void {
  try {
    void res.body?.cancel?.().catch(() => undefined)
  } catch {
    // Ignore body cancellation errors on discarded probe responses.
  }
}

function parseJsonResponse<T>(status: number, ok: boolean, rawText: string): MeshHttpResponse<T> {
  let parsed: Record<string, unknown> | undefined
  if (rawText) {
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>
    } catch {
      parsed = undefined
    }
  }
  if (ok) {
    return { ok: true, status, data: parsed as T }
  }
  return {
    ok: false,
    status,
    ...(typeof parsed?.error === 'string' ? { errorCode: parsed.error } : {}),
    errorMessage: typeof parsed?.message === 'string'
      ? parsed.message
      : typeof parsed?.reason === 'string'
      ? parsed.reason
      : `HTTP ${status}`,
  }
}

/**
 * Mutual-Ed25519 HTTP + SSE client for Peer-to-Peer `/mesh/v1/*` communication.
 *
 * - Uses Happy Eyeballs staggered parallel endpoint dialing for idempotent reads, SSE connects,
 *   and `/mesh/v1/status` reachability pre-probes while strictly preventing double-dispatch on
 *   mutating `POST`/`PUT`/`PATCH`/`DELETE` requests.
 * - Tracks `{ url, rttMs, priority, expiresAt }` per peer and periodically probes higher-priority
 *   endpoints in the background when operating on a lower-priority fallback path.
 * - Tracks active requests, probes, and streams per peer so `dropPeerConnections(nodeId)` and
 *   `close()` synchronously abort all in-flight operations and clear all timers.
 */
export class MeshPeerHttpClient {
  private readonly activeControllers = new Map<string, Set<AbortController>>()
  private readonly activeCancels = new Map<string, Set<() => void>>()
  private readonly peerGenerations = new Map<string, number>()
  private readonly preferredEndpoints = new Map<string, PreferredEndpointEntry>()
  private readonly lastPriorityUpgradeAttemptAt = new Map<string, number>()
  private readonly inFlightUpgradePeers = new Set<string>()
  private readonly upgradeCancels = new Map<string, () => void>()
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly staggerMs: number
  private readonly preferredEndpointTtlMs: number
  private readonly priorityUpgradeIntervalMs: number
  private closed = false

  constructor(
    private readonly getAuth: () => MeshAuth | undefined,
    options: MeshPeerHttpClientOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? Date.now
    this.staggerMs = Math.max(1, options.staggerMs ?? DEFAULT_HAPPY_EYEBALLS_STAGGER_MS)
    this.preferredEndpointTtlMs = Math.max(1, options.preferredEndpointTtlMs ?? DEFAULT_PREFERRED_ENDPOINT_TTL_MS)
    this.priorityUpgradeIntervalMs = Math.max(
      1,
      options.priorityUpgradeIntervalMs ?? DEFAULT_PRIORITY_UPGRADE_INTERVAL_MS,
    )
  }

  private getPeerGeneration(nodeId: string): number {
    return this.peerGenerations.get(nodeId) ?? 0
  }

  private trackController(nodeId: string, controller: AbortController): () => void {
    let set = this.activeControllers.get(nodeId)
    if (!set) {
      set = new Set()
      this.activeControllers.set(nodeId, set)
    }
    set.add(controller)
    return () => {
      const current = this.activeControllers.get(nodeId)
      if (current) {
        current.delete(controller)
        if (current.size === 0) this.activeControllers.delete(nodeId)
      }
    }
  }

  private registerCancel(nodeId: string, cancel: () => void): () => void {
    let set = this.activeCancels.get(nodeId)
    if (!set) {
      set = new Set()
      this.activeCancels.set(nodeId, set)
    }
    set.add(cancel)
    return () => {
      const current = this.activeCancels.get(nodeId)
      if (current) {
        current.delete(cancel)
        if (current.size === 0) this.activeCancels.delete(nodeId)
      }
    }
  }

  private recordPreferredEndpoint(
    nodeId: string,
    peerGen: number,
    entry: { readonly url: string; readonly rttMs: number; readonly priority: number },
    options: { readonly seedUpgradeCooldown?: boolean } = {},
  ): void {
    if (this.closed || this.getPeerGeneration(nodeId) !== peerGen) return
    const nowMs = this.now()
    this.preferredEndpoints.set(nodeId, {
      url: entry.url,
      rttMs: entry.rttMs,
      priority: entry.priority,
      expiresAt: nowMs + this.preferredEndpointTtlMs,
    })
    if (options.seedUpgradeCooldown) {
      this.lastPriorityUpgradeAttemptAt.set(nodeId, nowMs)
    }
  }

  private clearPreferredIfMatches(nodeId: string, url: string): void {
    if (this.preferredEndpoints.get(nodeId)?.url === url) {
      this.preferredEndpoints.delete(nodeId)
    }
  }

  getPreferredEndpointSnapshot(nodeId: string): PreferredEndpointEntry | undefined {
    const entry = this.preferredEndpoints.get(nodeId)
    if (!entry || entry.expiresAt <= this.now()) {
      return undefined
    }
    return { ...entry }
  }

  invalidatePreferredEndpoints(nodeId?: string): void {
    if (nodeId !== undefined) {
      this.preferredEndpoints.delete(nodeId)
      this.lastPriorityUpgradeAttemptAt.delete(nodeId)
      const cancelUpgrade = this.upgradeCancels.get(nodeId)
      if (cancelUpgrade) {
        this.upgradeCancels.delete(nodeId)
        cancelUpgrade()
      }
      return
    }
    this.preferredEndpoints.clear()
    this.lastPriorityUpgradeAttemptAt.clear()
    for (const [id, cancelUpgrade] of [...this.upgradeCancels.entries()]) {
      this.upgradeCancels.delete(id)
      cancelUpgrade()
    }
  }

  dropPeerConnections(nodeId: string): void {
    this.peerGenerations.set(nodeId, this.getPeerGeneration(nodeId) + 1)
    this.invalidatePreferredEndpoints(nodeId)
    const cancels = this.activeCancels.get(nodeId)
    if (cancels) {
      this.activeCancels.delete(nodeId)
      for (const cancel of [...cancels]) {
        cancel()
      }
    }
    const set = this.activeControllers.get(nodeId)
    if (!set) return
    this.activeControllers.delete(nodeId)
    for (const controller of [...set]) {
      controller.abort()
    }
  }

  close(): void {
    this.closed = true
    this.invalidatePreferredEndpoints()
    const nodeIds = new Set<string>([
      ...this.activeCancels.keys(),
      ...this.activeControllers.keys(),
      ...this.inFlightUpgradePeers,
    ])
    for (const nodeId of nodeIds) {
      this.dropPeerConnections(nodeId)
    }
  }

  private async probeReachableEndpoint(input: {
    readonly nodeId: string
    readonly candidates: readonly EndpointCandidate[]
    readonly auth: MeshAuth
    readonly principalAssertion?: MeshPrincipalAssertion
    readonly timeoutMs: number
    readonly peerGen: number
    readonly registerExtraCancel?: (cancel: () => void) => () => void
  }): Promise<
    | { readonly ok: true; readonly candidate: EndpointCandidate; readonly rttMs: number }
    | { readonly ok: false; readonly error: unknown }
  > {
    const result = await dialEndpointsHappyEyeballs<Response>({
      candidates: input.candidates,
      staggerMs: this.staggerMs,
      totalTimeoutMs: input.timeoutMs,
      now: this.now,
      trackController: controller => this.trackController(input.nodeId, controller),
      registerCancel: cancel => {
        const unregPeer = this.registerCancel(input.nodeId, cancel)
        const unregExtra = input.registerExtraCancel?.(cancel) ?? (() => {})
        return () => {
          unregExtra()
          unregPeer()
        }
      },
      onDiscardValue: cancelResponseBody,
      isAborted: () => this.closed || this.getPeerGeneration(input.nodeId) !== input.peerGen,
      dial: async (candidate, signal) => {
        const signedHeaders = input.auth.signHttpRequest({
          method: 'GET',
          pathAndQuery: STATUS_PROBE_PATH,
          ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
        })
        const res = await this.fetchImpl(`${candidate.url}${STATUS_PROBE_PATH}`, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            ...signedHeaders,
          },
          signal,
        })
        if (res.status >= 500) {
          cancelResponseBody(res)
          throw new Error(`Probe HTTP ${res.status}`)
        }
        return res
      },
    })
    if (!result.ok) {
      return result
    }
    cancelResponseBody(result.value)
    result.release()
    return {
      ok: true,
      candidate: { url: result.baseUrl, priority: result.priority },
      rttMs: result.rttMs,
    }
  }

  private maybeSchedulePriorityUpgrade(input: {
    readonly peer: Pick<MeshNodeDescriptor, 'nodeId' | 'endpoints'>
    readonly candidates: readonly EndpointCandidate[]
    readonly auth: MeshAuth
    readonly principalAssertion?: MeshPrincipalAssertion
    readonly peerGen: number
  }): void {
    const { nodeId } = input.peer
    if (this.closed || this.getPeerGeneration(nodeId) !== input.peerGen) return
    if (input.candidates.length <= 1) return
    const preferred = this.getPreferredEndpointSnapshot(nodeId)
    if (!preferred) return
    const higherCandidates = input.candidates.filter(c => c.priority < preferred.priority)
    if (higherCandidates.length === 0) return
    if (this.inFlightUpgradePeers.has(nodeId)) return
    const nowMs = this.now()
    const lastAttempt = this.lastPriorityUpgradeAttemptAt.get(nodeId)
    if (lastAttempt !== undefined && nowMs - lastAttempt < this.priorityUpgradeIntervalMs) {
      return
    }

    this.lastPriorityUpgradeAttemptAt.set(nodeId, nowMs)
    this.inFlightUpgradePeers.add(nodeId)
    let cancelled = false
    let innerCancel: (() => void) | undefined
    const cancelUpgrade = () => {
      cancelled = true
      innerCancel?.()
    }
    this.upgradeCancels.set(nodeId, cancelUpgrade)

    const timeoutMs = Math.min(5_000, Math.max(1_500, this.staggerMs * Math.max(2, higherCandidates.length + 1)))
    void this.probeReachableEndpoint({
      nodeId,
      candidates: higherCandidates,
      auth: input.auth,
      ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
      timeoutMs,
      peerGen: input.peerGen,
      registerExtraCancel: fn => {
        innerCancel = fn
        if (cancelled) fn()
        return () => {
          if (innerCancel === fn) innerCancel = undefined
        }
      },
    })
      .then(res => {
        if (!res.ok || cancelled || this.closed || this.getPeerGeneration(nodeId) !== input.peerGen) return
        const current = this.getPreferredEndpointSnapshot(nodeId)
        if (!current || res.candidate.priority < current.priority) {
          this.recordPreferredEndpoint(nodeId, input.peerGen, {
            url: res.candidate.url,
            rttMs: res.rttMs,
            priority: res.candidate.priority,
          })
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.upgradeCancels.get(nodeId) === cancelUpgrade) {
          this.upgradeCancels.delete(nodeId)
        }
        this.inFlightUpgradePeers.delete(nodeId)
      })
  }

  private async resolveSingleEndpointForMutation(input: {
    readonly nodeId: string
    readonly candidates: readonly EndpointCandidate[]
    readonly auth: MeshAuth
    readonly principalAssertion?: MeshPrincipalAssertion
    readonly remainingMs: number
    readonly peerGen: number
  }): Promise<
    | { readonly ok: true; readonly candidate: EndpointCandidate }
    | { readonly ok: false; readonly errorMessage: string }
  > {
    const preferred = this.getPreferredEndpointSnapshot(input.nodeId)
    const matched = preferred ? input.candidates.find(c => c.url === preferred.url) : undefined
    if (matched) {
      return { ok: true, candidate: matched }
    }
    if (input.candidates.length === 1) {
      return { ok: true, candidate: input.candidates[0]! }
    }
    const probeTimeoutMs = Math.max(1, Math.min(input.remainingMs, 3_000))
    const probe = await this.probeReachableEndpoint({
      nodeId: input.nodeId,
      candidates: input.candidates,
      auth: input.auth,
      ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
      timeoutMs: probeTimeoutMs,
      peerGen: input.peerGen,
    })
    if (!probe.ok) {
      const msg = probe.error instanceof Error ? probe.error.message : String(probe.error)
      return { ok: false, errorMessage: msg }
    }
    this.recordPreferredEndpoint(input.nodeId, input.peerGen, {
      url: probe.candidate.url,
      rttMs: probe.rttMs,
      priority: probe.candidate.priority,
    }, {
      seedUpgradeCooldown: probe.candidate.priority > input.candidates[0]!.priority,
    })
    return { ok: true, candidate: probe.candidate }
  }

  async requestUnsignedJson<T = unknown>(input: {
    readonly endpointUrls: readonly string[]
    readonly targetNodeId?: string
    readonly method: MeshHttpMethod
    readonly pathAndQuery: string
    readonly body?: unknown
    readonly timeoutMs?: number
  }): Promise<MeshHttpResponse<T>> {
    if (this.closed) {
      return { ok: false, status: 503, errorCode: 'CLIENT_CLOSED', errorMessage: 'Mesh HTTP client is closed' }
    }
    const urls = input.endpointUrls
      .filter(u => u.startsWith('http://') || u.startsWith('https://'))
      .map(u => u.replace(/\/+$/u, ''))
    if (urls.length === 0) {
      return { ok: false, status: 503, errorCode: 'NO_HTTP_ENDPOINT', errorMessage: 'No reachable HTTP endpoint' }
    }
    const bodyText = input.body !== undefined ? JSON.stringify(input.body) : undefined
    const timeoutMs = input.timeoutMs ?? 8_000
    const deadline = this.now() + timeoutMs
    let lastError = 'Peer unreachable'

    for (const baseUrl of urls) {
      const remainingMs = deadline - this.now()
      if (remainingMs <= 0) break
      const controller = new AbortController()
      const untrack = input.targetNodeId ? this.trackController(input.targetNodeId, controller) : () => {}
      const timer = setTimeout(() => controller.abort(), remainingMs)
      timer.unref?.()
      try {
        const res = await this.fetchImpl(`${baseUrl}${input.pathAndQuery}`, {
          method: input.method,
          headers: {
            accept: 'application/json',
            ...(bodyText !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
          },
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          signal: controller.signal,
        })
        const rawText = await res.text()
        return parseJsonResponse<T>(res.status, res.ok, rawText)
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      } finally {
        clearTimeout(timer)
        untrack()
      }
    }
    return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: lastError }
  }

  async requestPeerJson<T = unknown>(input: {
    readonly peer: Pick<MeshNodeDescriptor, 'nodeId' | 'endpoints'>
    readonly method: MeshHttpMethod
    readonly pathAndQuery: string
    readonly body?: unknown
    readonly principalAssertion?: MeshPrincipalAssertion
    readonly authOverride?: MeshAuth
    readonly timeoutMs?: number
    readonly customHeaders?: Readonly<Record<string, string>>
  }): Promise<MeshHttpResponse<T>> {
    if (this.closed) {
      return { ok: false, status: 503, errorCode: 'CLIENT_CLOSED', errorMessage: 'Mesh HTTP client is closed' }
    }
    const auth = input.authOverride ?? this.getAuth()
    if (!auth) {
      return { ok: false, status: 503, errorCode: 'MESH_UNINITIALIZED', errorMessage: 'Mesh auth is not initialized' }
    }
    const candidates = selectOrderedEndpointCandidates(input.peer.endpoints)
    if (candidates.length === 0) {
      return {
        ok: false,
        status: 503,
        errorCode: 'NO_HTTP_ENDPOINT',
        errorMessage: `Peer ${input.peer.nodeId} has no HTTP/HTTPS endpoints`,
      }
    }

    const nodeId = input.peer.nodeId
    const peerGen = this.getPeerGeneration(nodeId)
    const bodyText = input.body !== undefined ? JSON.stringify(input.body) : undefined
    const timeoutMs = input.timeoutMs ?? 5_000
    const deadline = this.now() + timeoutMs

    const sendOnce = async (candidate: EndpointCandidate, signal: AbortSignal): Promise<Response> => {
      const signedHeaders = auth.signHttpRequest({
        method: input.method,
        pathAndQuery: input.pathAndQuery,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
      })
      return await this.fetchImpl(`${candidate.url}${input.pathAndQuery}`, {
        method: input.method,
        headers: {
          accept: 'application/json',
          ...(bodyText !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
          ...signedHeaders,
          ...(input.customHeaders ?? {}),
        },
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        signal,
      })
    }

    if (!isIdempotentMeshRequest(input.method, input.pathAndQuery)) {
      const selected = await this.resolveSingleEndpointForMutation({
        nodeId,
        candidates,
        auth,
        ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
        remainingMs: Math.max(1, deadline - this.now()),
        peerGen,
      })
      if (!selected.ok) {
        return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: selected.errorMessage }
      }
      if (this.closed || this.getPeerGeneration(nodeId) !== peerGen) {
        return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: 'Request aborted' }
      }
      const controller = new AbortController()
      const untrack = this.trackController(nodeId, controller)
      const unreg = this.registerCancel(nodeId, () => controller.abort())
      const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - this.now()))
      timer.unref?.()
      const startedAt = this.now()
      try {
        const res = await sendOnce(selected.candidate, controller.signal)
        const rttMs = Math.max(0, this.now() - startedAt)
        this.recordPreferredEndpoint(nodeId, peerGen, {
          url: selected.candidate.url,
          rttMs,
          priority: selected.candidate.priority,
        })
        const rawText = await res.text()
        this.maybeSchedulePriorityUpgrade({
          peer: input.peer,
          candidates,
          auth,
          ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
          peerGen,
        })
        return parseJsonResponse<T>(res.status, res.ok, rawText)
      } catch (error) {
        this.clearPreferredIfMatches(nodeId, selected.candidate.url)
        const lastError = error instanceof Error ? error.message : String(error)
        return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: lastError }
      } finally {
        clearTimeout(timer)
        unreg()
        untrack()
      }
    }

    const preferred = this.getPreferredEndpointSnapshot(nodeId)
    const dialed = await dialEndpointsHappyEyeballs<Response>({
      candidates,
      ...(preferred ? { preferred } : {}),
      staggerMs: this.staggerMs,
      totalTimeoutMs: timeoutMs,
      ...(candidates.length > 1
        ? { preferredTimeoutMs: Math.min(timeoutMs, Math.max(1_500, Math.floor(timeoutMs / 2))) }
        : {}),
      now: this.now,
      trackController: controller => this.trackController(nodeId, controller),
      registerCancel: cancel => this.registerCancel(nodeId, cancel),
      onPreferredInvalidated: url => this.clearPreferredIfMatches(nodeId, url),
      onDiscardValue: cancelResponseBody,
      isAborted: () => this.closed || this.getPeerGeneration(nodeId) !== peerGen,
      dial: sendOnce,
    })
    if (!dialed.ok) {
      const lastError = dialed.error instanceof Error ? dialed.error.message : String(dialed.error)
      return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: lastError }
    }

    this.recordPreferredEndpoint(nodeId, peerGen, {
      url: dialed.baseUrl,
      rttMs: dialed.rttMs,
      priority: dialed.priority,
    }, {
      // A Happy Eyeballs fallback already just attempted higher-priority endpoints,
      // so defer background upgrade probing until the next upgrade interval.
      seedUpgradeCooldown: !preferred && dialed.priority > candidates[0]!.priority,
    })
    const bodyTimer = setTimeout(() => dialed.controller.abort(), Math.max(1, deadline - this.now()))
    bodyTimer.unref?.()
    try {
      const rawText = await dialed.value.text()
      this.maybeSchedulePriorityUpgrade({
        peer: input.peer,
        candidates,
        auth,
        ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
        peerGen,
      })
      return parseJsonResponse<T>(dialed.value.status, dialed.value.ok, rawText)
    } catch (error) {
      this.clearPreferredIfMatches(nodeId, dialed.baseUrl)
      const lastError = error instanceof Error ? error.message : String(error)
      return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: lastError }
    } finally {
      clearTimeout(bodyTimer)
      dialed.release()
    }
  }

  /**
   * Forward an arbitrary signed HTTP request (e.g. OpenAI/Responses model proxy payload)
   * over mutual-Ed25519 Mesh HTTP transport and return raw bytes + safe headers.
   */
  async requestPeerRaw(input: {
    readonly peer: Pick<MeshNodeDescriptor, 'nodeId' | 'endpoints'>
    readonly method: MeshHttpMethod
    readonly pathAndQuery: string
    readonly rawBody?: Uint8Array
    readonly contentType?: string
    readonly principalAssertion?: MeshPrincipalAssertion
    readonly authOverride?: MeshAuth
    readonly timeoutMs?: number
    readonly customHeaders?: Readonly<Record<string, string>>
  }): Promise<MeshRawHttpResponse> {
    const errorRaw = (error: string, message: string): MeshRawHttpResponse => ({
      ok: false,
      status: 503,
      contentType: 'application/json; charset=utf-8',
      headers: {},
      body: Buffer.from(JSON.stringify({ ok: false, error, message }), 'utf8'),
      errorMessage: message,
    })

    if (this.closed) return errorRaw('CLIENT_CLOSED', 'Mesh HTTP client is closed')
    const auth = input.authOverride ?? this.getAuth()
    if (!auth) return errorRaw('MESH_UNINITIALIZED', 'Mesh auth is not initialized')
    const candidates = selectOrderedEndpointCandidates(input.peer.endpoints)
    if (candidates.length === 0) {
      return errorRaw('NO_HTTP_ENDPOINT', `Peer ${input.peer.nodeId} has no HTTP/HTTPS endpoints`)
    }

    const nodeId = input.peer.nodeId
    const peerGen = this.getPeerGeneration(nodeId)
    const bodyBytes = input.rawBody ?? new Uint8Array(0)
    const timeoutMs = input.timeoutMs ?? 60_000
    const deadline = this.now() + timeoutMs

    const sendOnce = async (candidate: EndpointCandidate, signal: AbortSignal): Promise<Response> => {
      const signedHeaders = auth.signHttpRequest({
        method: input.method,
        pathAndQuery: input.pathAndQuery,
        ...(bodyBytes.byteLength > 0 ? { body: bodyBytes } : {}),
        ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
      })
      return await this.fetchImpl(`${candidate.url}${input.pathAndQuery}`, {
        method: input.method,
        headers: {
          ...(input.contentType ? { 'content-type': input.contentType } : {}),
          ...(input.customHeaders ?? {}),
          ...signedHeaders,
        },
        ...(bodyBytes.byteLength > 0 && input.method !== 'GET' && input.method !== 'HEAD'
          ? { body: Buffer.from(bodyBytes) }
          : {}),
        signal,
      })
    }

    const collectRaw = async (res: Response): Promise<MeshRawHttpResponse> => {
      const outHeaders: Record<string, string> = {}
      res.headers.forEach((v, k) => {
        outHeaders[k.toLowerCase()] = v
      })
      const respBody = new Uint8Array(await res.arrayBuffer())
      return {
        ok: res.ok,
        status: res.status,
        contentType: outHeaders['content-type'] ?? 'application/octet-stream',
        headers: outHeaders,
        body: respBody,
      }
    }

    if (!isIdempotentMeshRequest(input.method, input.pathAndQuery)) {
      const selected = await this.resolveSingleEndpointForMutation({
        nodeId,
        candidates,
        auth,
        ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
        remainingMs: Math.max(1, deadline - this.now()),
        peerGen,
      })
      if (!selected.ok) return errorRaw('PEER_UNREACHABLE', selected.errorMessage)
      if (this.closed || this.getPeerGeneration(nodeId) !== peerGen) {
        return errorRaw('PEER_UNREACHABLE', 'Request aborted')
      }
      const controller = new AbortController()
      const untrack = this.trackController(nodeId, controller)
      const unreg = this.registerCancel(nodeId, () => controller.abort())
      const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - this.now()))
      timer.unref?.()
      const startedAt = this.now()
      try {
        const res = await sendOnce(selected.candidate, controller.signal)
        const rttMs = Math.max(0, this.now() - startedAt)
        this.recordPreferredEndpoint(nodeId, peerGen, {
          url: selected.candidate.url,
          rttMs,
          priority: selected.candidate.priority,
        })
        const collected = await collectRaw(res)
        this.maybeSchedulePriorityUpgrade({
          peer: input.peer,
          candidates,
          auth,
          ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
          peerGen,
        })
        return collected
      } catch (error) {
        this.clearPreferredIfMatches(nodeId, selected.candidate.url)
        return errorRaw('PEER_UNREACHABLE', error instanceof Error ? error.message : String(error))
      } finally {
        clearTimeout(timer)
        unreg()
        untrack()
      }
    }

    const preferred = this.getPreferredEndpointSnapshot(nodeId)
    const dialed = await dialEndpointsHappyEyeballs<Response>({
      candidates,
      ...(preferred ? { preferred } : {}),
      staggerMs: this.staggerMs,
      totalTimeoutMs: timeoutMs,
      now: this.now,
      trackController: controller => this.trackController(nodeId, controller),
      registerCancel: cancel => this.registerCancel(nodeId, cancel),
      onPreferredInvalidated: url => this.clearPreferredIfMatches(nodeId, url),
      onDiscardValue: cancelResponseBody,
      isAborted: () => this.closed || this.getPeerGeneration(nodeId) !== peerGen,
      dial: sendOnce,
    })
    if (!dialed.ok) {
      return errorRaw('PEER_UNREACHABLE', dialed.error instanceof Error ? dialed.error.message : String(dialed.error))
    }

    this.recordPreferredEndpoint(nodeId, peerGen, {
      url: dialed.baseUrl,
      rttMs: dialed.rttMs,
      priority: dialed.priority,
    }, {
      seedUpgradeCooldown: !preferred && dialed.priority > candidates[0]!.priority,
    })
    const bodyTimer = setTimeout(() => dialed.controller.abort(), Math.max(1, deadline - this.now()))
    bodyTimer.unref?.()
    try {
      const collected = await collectRaw(dialed.value)
      this.maybeSchedulePriorityUpgrade({
        peer: input.peer,
        candidates,
        auth,
        ...(input.principalAssertion ? { principalAssertion: input.principalAssertion } : {}),
        peerGen,
      })
      return collected
    } catch (error) {
      this.clearPreferredIfMatches(nodeId, dialed.baseUrl)
      return errorRaw('PEER_UNREACHABLE', error instanceof Error ? error.message : String(error))
    } finally {
      clearTimeout(bodyTimer)
      dialed.release()
    }
  }

  async openPeerSseStream(input: {
    readonly peer: Pick<MeshNodeDescriptor, 'nodeId' | 'endpoints'>
    readonly pathAndQuery: string
    readonly principalAssertion: MeshPrincipalAssertion
    readonly authOverride?: MeshAuth
    readonly connectTimeoutMs?: number
    readonly onFrame: (frame: MeshSseFrame) => void
    readonly onError?: (error: Error) => void
  }): Promise<
    | { readonly ok: true; readonly subscription: MeshSseSubscription }
    | { readonly ok: false; readonly status: number; readonly errorCode: string; readonly errorMessage: string }
  > {
    if (this.closed) {
      return { ok: false, status: 503, errorCode: 'CLIENT_CLOSED', errorMessage: 'Mesh HTTP client is closed' }
    }
    const auth = input.authOverride ?? this.getAuth()
    if (!auth) {
      return { ok: false, status: 503, errorCode: 'MESH_UNINITIALIZED', errorMessage: 'Mesh auth is not initialized' }
    }
    const candidates = selectOrderedEndpointCandidates(input.peer.endpoints)
    if (candidates.length === 0) {
      return {
        ok: false,
        status: 503,
        errorCode: 'NO_HTTP_ENDPOINT',
        errorMessage: `Peer ${input.peer.nodeId} has no HTTP/HTTPS endpoints`,
      }
    }

    const nodeId = input.peer.nodeId
    const peerGen = this.getPeerGeneration(nodeId)
    const connectTimeoutMs = input.connectTimeoutMs ?? 5_000
    const preferred = this.getPreferredEndpointSnapshot(nodeId)
    const dialed = await dialEndpointsHappyEyeballs<Response>({
      candidates,
      ...(preferred ? { preferred } : {}),
      staggerMs: this.staggerMs,
      totalTimeoutMs: connectTimeoutMs,
      ...(candidates.length > 1
        ? { preferredTimeoutMs: Math.min(connectTimeoutMs, Math.max(1_500, Math.floor(connectTimeoutMs / 2))) }
        : {}),
      now: this.now,
      trackController: controller => this.trackController(nodeId, controller),
      registerCancel: cancel => this.registerCancel(nodeId, cancel),
      onPreferredInvalidated: url => this.clearPreferredIfMatches(nodeId, url),
      onDiscardValue: cancelResponseBody,
      isAborted: () => this.closed || this.getPeerGeneration(nodeId) !== peerGen,
      dial: async (candidate, signal) => {
        const signedHeaders = auth.signHttpRequest({
          method: 'GET',
          pathAndQuery: input.pathAndQuery,
          principalAssertion: input.principalAssertion,
        })
        return await this.fetchImpl(`${candidate.url}${input.pathAndQuery}`, {
          method: 'GET',
          headers: {
            accept: 'text/event-stream',
            'cache-control': 'no-cache',
            ...signedHeaders,
          },
          signal,
        })
      },
    })
    if (!dialed.ok) {
      const lastError = dialed.error instanceof Error ? dialed.error.message : String(dialed.error)
      return { ok: false, status: 503, errorCode: 'PEER_UNREACHABLE', errorMessage: lastError }
    }

    const res = dialed.value
    const controller = dialed.controller
    this.recordPreferredEndpoint(nodeId, peerGen, {
      url: dialed.baseUrl,
      rttMs: dialed.rttMs,
      priority: dialed.priority,
    }, {
      seedUpgradeCooldown: !preferred && dialed.priority > candidates[0]!.priority,
    })
    this.maybeSchedulePriorityUpgrade({
      peer: input.peer,
      candidates,
      auth,
      principalAssertion: input.principalAssertion,
      peerGen,
    })

    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '')
      dialed.release()
      let parsed: Record<string, unknown> | undefined
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined
      } catch {
        parsed = undefined
      }
      return {
        ok: false,
        status: res.status || 503,
        errorCode: typeof parsed?.error === 'string' ? parsed.error : 'SSE_REJECTED',
        errorMessage: typeof parsed?.message === 'string'
          ? parsed.message
          : typeof parsed?.reason === 'string'
          ? parsed.reason
          : `HTTP ${res.status}`,
      }
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let closedFlag = false
    const closed = (async () => {
      let buffer = ''
      let currentEvent = 'message'
      let currentId: string | undefined
      let dataLines: string[] = []
      const flushEvent = () => {
        if (dataLines.length > 0) {
          input.onFrame({
            event: currentEvent,
            ...(currentId !== undefined ? { id: currentId } : {}),
            data: dataLines.join('\n'),
          })
        }
        currentEvent = 'message'
        currentId = undefined
        dataLines = []
      }
      try {
        while (!closedFlag) {
          const chunk = await reader.read()
          if (chunk.done) break
          buffer += decoder.decode(chunk.value, { stream: true })
          let nl = buffer.indexOf('\n')
          while (nl !== -1) {
            const rawLine = buffer.slice(0, nl).replace(/\r$/u, '')
            buffer = buffer.slice(nl + 1)
            if (rawLine === '') {
              flushEvent()
            } else if (!rawLine.startsWith(':')) {
              const colon = rawLine.indexOf(':')
              const field = colon === -1 ? rawLine : rawLine.slice(0, colon)
              const value = colon === -1
                ? ''
                : rawLine.slice(colon + 1).replace(/^ /u, '')
              if (field === 'event') currentEvent = value || 'message'
              else if (field === 'id') currentId = value
              else if (field === 'data') dataLines.push(value)
            }
            nl = buffer.indexOf('\n')
          }
        }
        flushEvent()
      } catch (error) {
        if (!closedFlag && !controller.signal.aborted) {
          input.onError?.(error instanceof Error ? error : new Error(String(error)))
        }
      } finally {
        dialed.release()
        await reader.cancel().catch(() => undefined)
      }
    })()

    return {
      ok: true,
      subscription: {
        close() {
          if (closedFlag) return
          closedFlag = true
          controller.abort()
        },
        closed,
      },
    }
  }
}
